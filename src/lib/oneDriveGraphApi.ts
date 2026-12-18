// Microsoft Graph access for daily OneDrive notebooks, without browser
// dependencies.
import { dayPath } from './notebookDays'
import { isValidDayId } from './dates'

export const GRAPH = 'https://graph.microsoft.com/v1.0'
export const DEFAULT_ONEDRIVE_PATH = '/Rivolo'
export type DriveItem = {
  id: string; name: string; eTag: string; file?: object; folder?: object; root?: object
  parentReference?: { driveId: string; id?: string }
  remoteItem?: DriveItem; webUrl?: string
  lastModifiedDateTime?: string
  '@microsoft.graph.downloadUrl'?: string
}
export const itemAddress = (item: DriveItem) => {
  if (!item.id || !item.parentReference?.driveId) throw new Error('OneDrive returned an invalid item reference.')
  return `/drives/${encodeURIComponent(item.parentReference.driveId)}/items/${encodeURIComponent(item.id)}`
}
export const validItemAddress = (value: unknown): boolean => typeof value === 'string' &&
  /^\/drives\/[A-Za-z0-9!_%.-]+\/items\/[A-Za-z0-9!_%.-]+$/.test(value) && value.length < 1024
export const validateOneDriveTarget = (value: string) => {
  const target = value.trim().replace(/(?<=[^/])\/+$/, '') || DEFAULT_ONEDRIVE_PATH
  if (validItemAddress(target)) return target
  if (/^https:\/\//i.test(target)) {
    let url: URL
    try { url = new URL(target) } catch { throw new Error('Enter a complete OneDrive sharing link.') }
    if (url.username || url.password) throw new Error('Use a OneDrive sharing link without credentials.')
    return url.href
  }
  if (!target.startsWith('/') || target === '/' || target.split('/').slice(1).some((part) =>
    !part || part === '.' || part === '..' || /["*:<>?\\|]/.test(part))) {
    throw new Error('Enter a OneDrive folder sharing link or an absolute folder path, such as /Rivolo.')
  }
  if (/\.(md|markdown|txt)$/i.test(target)) {
    throw new Error('OneDrive notebooks use a folder with one file per day, not a single file. Enter a folder, such as /Rivolo.')
  }
  return target
}
const shareId = (url: string) => {
  let binary = ''
  for (const byte of new TextEncoder().encode(url)) binary += String.fromCharCode(byte)
  return `u!${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
}
const encodedPath = (path: string) => path.split('/').map(encodeURIComponent).join('/')
export class GraphConflict extends Error {
  readonly status: number
  constructor(message = 'OneDrive changed while syncing. Retry to merge the newer copy.', status = 412) { super(message); this.status = status }
}
export class GraphError extends Error {
  readonly status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}
class SessionRejected extends GraphError {}
// The drive did not hold an upload back until the commit. It may have created
// the file already, under the ID its reply names.
export class UndeferredUpload extends Error {
  readonly created: boolean
  readonly itemId: string | undefined
  constructor(created: boolean, itemId?: string) {
    super('OneDrive did not defer the upload commit. Conditional uploads must be verified for this account before syncing.')
    this.created = created
    this.itemId = itemId
  }
}
export const requireFolder = (item: DriveItem) => {
  if (!item.folder) throw new Error('Choose a OneDrive notebook folder shared with permission to edit.')
  itemAddress(item)
  return item
}
export const childAtPath = (folder: string, path: string) => `${folder}:/${encodedPath(path)}`
// Month folders are listed a few at a time: one request each, so a notebook
// spanning years would otherwise wait on dozens of sequential round trips.
const INVENTORY_CONCURRENCY = 4
const mapLimited = async <T, R>(values: T[], task: (value: T) => Promise<R>) => {
  const results = new Array<R>(values.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(INVENTORY_CONCURRENCY, values.length) }, async () => {
    while (next < values.length) { const index = next++; results[index] = await task(values[index]) }
  }))
  return results
}
const contentPath = (parent: string, name: string) => `${childAtPath(parent, name)}:/content?@microsoft.graph.conflictBehavior=fail`

// Workers supports no-store, though its RequestInit declaration omits cache.
type GraphRequestInit = Omit<RequestInit, 'cache'> & { cache?: 'no-store' }
type Fetch = (input: string, init?: GraphRequestInit) => Promise<Response>
export type OneDriveGraphOptions = {
  // Adds the Microsoft bearer token. Used only for Graph URLs.
  authorizedFetch: Fetch
  // Identifies the signed-in account for cached per-drive checks.
  accountKey: () => Promise<string | null>
  // Plain fetch for preauthenticated download and upload-session URLs, which
  // must never receive Graph credentials. Defaults to the global fetch.
  fetch?: Fetch
  // Drives already checked, by account. A Worker shares them between requests,
  // so each agent write does not repeat the disposable upload checks.
  verifiedDrives?: VerifiedDrives
}
export type VerifiedDrives = { types: Map<string, string>; contentConditions: Set<string> }
export const createVerifiedDrives = (): VerifiedDrives => ({ types: new Map(), contentConditions: new Set() })

// Throttling state belongs to one instance, so each account or Worker request
// keeps its own.
export const createOneDriveGraph = (options: OneDriveGraphOptions) => {
  const plainFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init))
  let retryAfterAt = 0
  const { types: driveTypes, contentConditions: verifiedContentConditions } = options.verifiedDrives ?? createVerifiedDrives()

  const graphRequest = async (address: string, init: GraphRequestInit = {}, missing = false) => {
    if (Date.now() < retryAfterAt) throw new GraphError('OneDrive is busy. Sync will retry automatically shortly.', 429)
    const url = address.startsWith(GRAPH + '/') ? address : GRAPH + address
    if (!url.startsWith(GRAPH + '/')) throw new Error('Invalid OneDrive Graph URL.')
    const response = await options.authorizedFetch(url, { cache: 'no-store', ...init })
    if (missing && response.status === 404) return null
    if (response.status === 409 || response.status === 412) throw new GraphConflict(undefined, response.status)
    if (!response.ok) {
      if (response.status === 429 || response.status === 503) {
        const retry = response.headers.get('Retry-After')
        retryAfterAt = Date.now() + (retry && Number.isFinite(Number(retry)) ? Math.max(1, Number(retry)) * 1000 : Math.max(60_000, Date.parse(retry ?? '') - Date.now() || 0))
      }
      if (response.status === 400) {
        // Graph messages and URLs can contain private paths or upload credentials.
        const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null
        const code = body?.error?.code
        const detail = typeof code === 'string' && /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(code) ? `, ${code}` : ''
        const path = url.split('?')[0]
        const operation = path.endsWith('/createUploadSession') ? 'start an upload'
          : path.endsWith('/content') ? 'write file contents'
          : init.method === 'PUT' ? 'commit an upload'
          : init.method === 'DELETE' ? 'delete a file'
          : init.method === 'POST' ? 'create a folder'
          : path.endsWith('/children') ? 'list a folder'
          : url.includes('$select=driveType') ? 'check the drive type' : 'read item details'
        const Failure = path.endsWith('/createUploadSession') ? SessionRejected : GraphError
        throw new Failure(`OneDrive could not ${operation} (400${detail}).`, 400)
      }
      throw new GraphError(response.status === 403 ? 'OneDrive access denied. Ask the owner for edit access to the notebook folder.' :
        response.status === 429 ? 'OneDrive is busy. Sync will retry later.' : `OneDrive request failed (${response.status}). Retry or check folder access.`, response.status)
    }
    return response
  }
  const getItem = async (address: string, missing = false) => {
    const response = await graphRequest(address, {}, missing)
    return response ? await response.json() as DriveItem : null
  }
  const resolveTarget = async (value: string): Promise<DriveItem | null> => {
    const target = validateOneDriveTarget(value)
    const shared = target.startsWith('https://')
    const address = shared ? `/shares/${shareId(target)}/driveItem` : validItemAddress(target) ? target : `/me/drive/root:${encodedPath(target)}`
    const response = await graphRequest(address, shared ? { headers: { Prefer: 'redeemSharingLink' } } : {}, !shared)
    if (!response) return null
    let item = await response.json() as DriveItem
    if (item.remoteItem) item = (await getItem(itemAddress(item.remoteItem)))!
    itemAddress(item)
    return item
  }
  const downloadItem = async (item: DriveItem) => {
    const url = item['@microsoft.graph.downloadUrl']
    if (!url?.startsWith('https://')) throw new Error('OneDrive did not provide a download URL.')
    const response = await plainFetch(url, { cache: 'no-store' })
    if (!response.ok) throw new GraphError(`OneDrive download failed (${response.status}). Retry.`, response.status)
    return response.text()
  }
  const ensureFolder = async (parent: string, name: string) => {
    const existing = await getItem(childAtPath(parent, name), true)
    if (existing) return requireFolder(existing)
    try {
      const response = await graphRequest(`${parent}/children`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }) })
      return requireFolder(await response!.json() as DriveItem)
    } catch (error) {
      if (!(error instanceof GraphConflict)) throw error
      return requireFolder((await getItem(childAtPath(parent, name)))!)
    }
  }
  const listChildren = async (folder: string) => {
    const items: DriveItem[] = []
    let next: string | undefined = `${folder}/children?$top=200`
    const seen = new Set<string>()
    while (next) {
      if (seen.has(next)) throw new Error('OneDrive returned a repeated inventory page. Retry.')
      seen.add(next)
      if (next.startsWith('https://') && !next.startsWith(GRAPH + '/')) throw new Error('Invalid OneDrive inventory page.')
      const response = await graphRequest(next)
      const page = await response!.json() as { value: DriveItem[]; '@odata.nextLink'?: string }
      if (!Array.isArray(page.value)) throw new Error('OneDrive inventory is incomplete. Retry.')
      items.push(...page.value)
      next = page['@odata.nextLink']
    }
    return items
  }
  // A missing notebook folder must never read as a notebook with no days, nor
  // be created again elsewhere.
  const assertNotebookFolder = async (folder: string) => {
    const item = await getItem(folder, true)
    if (!item?.folder) throw new Error('The OneDrive notebook folder is missing. It may be in the recycle bin, or sharing was removed. Restore it, or choose another folder in OneDrive settings. Local notes remain available.')
  }
  const inventoryDays = async (folder: string) => {
    const result = new Map<string, DriveItem>()
    await assertNotebookFolder(folder)
    const years = (await listChildren(folder)).filter((year) => year.folder && /^\d{4}$/.test(year.name))
    const months = (await mapLimited(years, async (year) => (await listChildren(itemAddress(year)))
      .filter((month) => month.folder && /^(0[1-9]|1[0-2])$/.test(month.name)).map((month) => ({ year, month })))).flat()
    const listings = await mapLimited(months, async ({ year, month }) => ({ year, month, files: await listChildren(itemAddress(month)) }))
    for (const { year, month, files } of listings) {
      for (const file of files) {
        if (!file.file || !/^\d{4}-\d{2}-\d{2}\.md$/.test(file.name)) continue
        const id = file.name.slice(0, -3)
        // A file with an impossible date, or in another month's folder, is not a
        // notebook day. Like any other foreign file it is left alone, so it
        // cannot stop every other day from downloading.
        if (!isValidDayId(id) || dayPath(id) !== `${year.name}/${month.name}/${file.name}`) {
          console.warn('[OneDrive] inventory:ignored-file', { name: file.name, folder: `${year.name}/${month.name}` })
          continue
        }
        result.set(id, file)
      }
    }
    return result
  }
  const ensureDayParent = async (folder: string, dayId: string) => {
    dayPath(dayId)
    await assertNotebookFolder(folder)
    const year = await ensureFolder(folder, dayId.slice(0, 4))
    return itemAddress(await ensureFolder(itemAddress(year), dayId.slice(5, 7)))
  }

  const putContent = async (address: string, content: string, condition: Record<string, string>) => {
    const response = await graphRequest(address, { method: 'PUT', headers: { 'Content-Type': 'text/markdown; charset=utf-8', ...condition }, body: content })
    return await response!.json() as DriveItem
  }
  class UnsupportedConditions extends Error {}
  const unsupported = () => new UnsupportedConditions('This OneDrive/SharePoint drive did not verify conditional file writes. Notes were not uploaded. Retry or check the account’s Graph support.')
  const probeName = () => `.rivolo-condition-${crypto.randomUUID()}.txt`
  const verifyContentConditions = async (parent: string, key: string, guard: () => Promise<void>) => {
    if (verifiedContentConditions.has(key)) return
    const name = probeName()
    const path = contentPath(parent, name)
    let probe: DriveItem | null = null
    const expectCondition = async (operation: () => Promise<DriveItem>, statuses = [412]) => {
      try { probe = await operation() } catch (error) {
        if (error instanceof GraphConflict && statuses.includes(error.status)) return
        throw error
      }
      throw unsupported()
    }
    try {
      await guard()
      probe = await putContent(path, 'Rivolo conditional upload check', { 'If-None-Match': '*' })
      if (!probe.file || probe.name !== name || !probe.eTag) throw unsupported()
      const original = probe.eTag
      await expectCondition(() => putContent(`${itemAddress(probe!)}/content`, 'Rejected revision check', { 'If-Match': `"${crypto.randomUUID()}"` }))
      await guard()
      probe = await putContent(`${itemAddress(probe)}/content`, 'Rivolo verified update', { 'If-Match': original })
      if (!probe.eTag || probe.eTag === original) throw unsupported()
      await expectCondition(() => putContent(`${itemAddress(probe!)}/content`, 'Rejected stale revision', { 'If-Match': original }))
      await expectCondition(() => putContent(path, 'Rejected duplicate creation', { 'If-None-Match': '*' }), [409, 412])
      await guard()
    } finally {
      // This is an app-created probe containing no notes, never a user's file.
      // Re-read its revision before cleanup in case a failed check changed it.
      if (probe) {
        await guard()
        const latest = await getItem(itemAddress(probe), true)
        if (latest?.name === name) await deleteItem(latest, guard)
      }
    }
    verifiedContentConditions.add(key)
  }

  const uploadContentDay = async (parent: string, id: string, current: DriveItem | null, content: string, guard: () => Promise<void>, probeGuard: () => Promise<void>, key: string) => {
    // Verify the content endpoint independently of deferred commits.
    await verifyContentConditions(parent, key, probeGuard)
    if (new TextEncoder().encode(content).byteLength > 250 * 1024 * 1024) throw new Error('This daily file exceeds Microsoft Graph’s 250 MB conditional content upload limit for this drive.')
    await guard()
    const uploaded = await putContent(current ? `${itemAddress(current)}/content` : contentPath(parent, `${id}.md`), content,
      current ? { 'If-Match': current.eTag } : { 'If-None-Match': '*' })
    if (!uploaded.file || !uploaded.eTag || uploaded.name !== `${id}.md`) throw new Error('OneDrive returned an invalid daily upload result.')
    itemAddress(uploaded)
    return uploaded
  }

  // The final commit carries the precondition. A precondition on session creation
  // alone does not protect against another writer finishing while bytes upload.
  // Unsupported commit APIs fail closed; never retry with an unconditional PUT.
  const deferredUpload = async (parent: string, name: string, current: DriveItem | null, content: string, beforeCommit: () => Promise<void>) => {
    const address = current ? itemAddress(current) : `${childAtPath(parent, name)}:`
    const session = await graphRequest(`${address}/createUploadSession`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(current ? { 'If-Match': current.eTag } : {}) },
      body: JSON.stringify({ deferCommit: true, item: { name, '@microsoft.graph.conflictBehavior': current ? 'replace' : 'fail' } }) })
    const { uploadUrl } = await session!.json() as { uploadUrl: string }
    if (!uploadUrl?.startsWith('https://')) throw new Error('OneDrive returned an invalid upload URL.')
    const bytes = new TextEncoder().encode(content)
    const chunkSize = 10 * 320 * 1024
    try {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const end = Math.min(bytes.length, offset + chunkSize)
        const response = await plainFetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${offset}-${end - 1}/${bytes.length}` }, body: bytes.slice(offset, end) })
        if (response.status === 409 || response.status === 412) throw new GraphConflict()
        if (response.status === 200 || response.status === 201) {
          throw new UndeferredUpload(true, (await response.json().catch(() => null) as Partial<DriveItem> | null)?.id)
        }
        if (response.status !== 202) throw new UndeferredUpload(false)
      }
      await beforeCommit()
      const commit = await graphRequest(current ? itemAddress(current) : childAtPath(parent, name), { method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...(current ? { 'If-Match': current.eTag } : { 'If-None-Match': '*' }) },
        body: JSON.stringify({ name, '@microsoft.graph.conflictBehavior': current ? 'replace' : 'fail', '@microsoft.graph.sourceUrl': uploadUrl }) })
      return await commit!.json() as DriveItem
    } finally {
      // Never send Graph credentials to the preauthorized session URL.
      await plainFetch(uploadUrl, { method: 'DELETE' }).catch(() => undefined)
    }
  }
  // A deferred upload answers 202 before any precondition is tested. Run the
  // note's own commit path on a disposable file that changes after its bytes
  // are uploaded, so only the final commit can notice.
  const verifyDeferredConditions = async (parent: string, key: string, guard: () => Promise<void>) => {
    if (verifiedContentConditions.has(key)) return
    const name = probeName()
    const owned = new Set<string>()
    const own = (item: DriveItem) => {
      owned.add(itemAddress(item))
      if (!item.file || item.name !== name || !item.eTag) throw unsupported()
      return item
    }
    const expectRejectedCommit = async (current: DriveItem | null, statuses: number[], change: () => Promise<DriveItem>) => {
      let changed: DriveItem | null = null
      try {
        own(await deferredUpload(parent, name, current, 'Rejected deferred commit', async () => {
          await guard()
          const item = own(await change())
          await guard()
          changed = item
        }))
      } catch (error) {
        if (error instanceof UndeferredUpload && error.created) {
          // The reply may leave out the folder and revision. Read the file back
          // by its random name in this folder, and own it only if it is the one
          // the reply named.
          const item = await getItem(childAtPath(parent, name), true)
          if (item?.file && (!error.itemId || item.id.toLowerCase() === error.itemId.toLowerCase())) own(item)
          throw unsupported()
        }
        if (!(error instanceof GraphConflict)) throw error
        // An earlier refusal says nothing about the final commit.
        if (changed && statuses.includes(error.status)) return changed as DriveItem
      }
      throw unsupported()
    }
    try {
      await guard()
      const created = await expectRejectedCommit(null, [409, 412], () =>
        putContent(contentPath(parent, name), 'Rivolo conditional upload check', { 'If-None-Match': '*' }))
      await expectRejectedCommit(created, [412], async () => {
        const updated = await putContent(`${itemAddress(created)}/content`, 'Rivolo verified update', { 'If-Match': created.eTag })
        if (updated.eTag === created.eTag) throw unsupported()
        return updated
      })
    } finally {
      // Only files returned for this random name are removed, at their latest
      // revision. A drive that ignored a condition may have renamed a copy.
      for (const address of owned) {
        await guard()
        const latest = await getItem(address, true)
        if (latest?.name.startsWith(name.slice(0, -'.txt'.length))) await deleteItem(latest, guard)
      }
    }
    verifiedContentConditions.add(key)
  }

  // A single sync may try hundreds of days on the same drive.
  const failedChecks = new Map<string, { until: number; error: Error }>()
  const uploadDay = async (parent: string, dayId: string, current: DriveItem | null, content: string, beforeCommit: () => Promise<void>, beforeProbe = beforeCommit) => {
    const drive = parent.match(/^\/drives\/([^/]+)\/items\//)?.[1]
    if (!drive) throw new Error('Invalid OneDrive upload parent.')
    const key = JSON.stringify([await options.accountKey(), drive])
    let type = driveTypes.get(key)
    if (!type) {
      const response = await graphRequest(`/drives/${drive}?$select=driveType`)
      type = (await response!.json() as { driveType: string }).driveType
      if (!['personal', 'business', 'documentLibrary'].includes(type)) throw new Error('OneDrive drive type could not be verified before upload.')
      driveTypes.set(key, type)
    }
    const failed = failedChecks.get(key)
    if (failed && failed.until > Date.now()) throw failed.error
    failedChecks.delete(key)
    const contentKey = 'content:' + key
    const uploadContent = () => uploadContentDay(parent, dayId, current, content, beforeCommit, beforeProbe, contentKey)
    if (type !== 'personal' || verifiedContentConditions.has(contentKey)) return uploadContent()
    try {
      await verifyDeferredConditions(parent, key, beforeProbe)
    } catch (error) {
      // Only a rejected disposable session can select the alternate endpoint.
      // Never replay a note upload or bypass a failed precondition check.
      if (!(error instanceof SessionRejected)) throw error
      try {
        return await uploadContent()
      } catch (failure) {
        if (!verifiedContentConditions.has(contentKey) && (failure instanceof UnsupportedConditions ||
            (failure instanceof GraphError && failure.status === 400))) {
          failedChecks.set(key, { until: Date.now() + 60_000, error: failure })
        }
        throw failure
      }
    }
    const uploaded = await deferredUpload(parent, `${dayId}.md`, current, content, beforeCommit)
    if (!uploaded.file || !uploaded.eTag || uploaded.name !== `${dayId}.md`) throw new Error('OneDrive returned an invalid daily upload result.')
    itemAddress(uploaded)
    return uploaded
  }
  const deleteItem = async (item: DriveItem, beforeCommit: () => Promise<void>) => {
    await beforeCommit()
    await graphRequest(itemAddress(item), { method: 'DELETE', headers: { 'If-Match': item.eTag } })
  }

  return {
    graphRequest, getItem, resolveTarget, downloadItem, ensureFolder, listChildren,
    assertNotebookFolder, inventoryDays, ensureDayParent, uploadDay, deleteItem,
  }
}
export type OneDriveGraph = ReturnType<typeof createOneDriveGraph>
