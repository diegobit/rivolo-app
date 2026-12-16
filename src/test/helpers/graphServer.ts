import type { DriveItem } from '../../lib/oneDriveGraph'

// Microsoft Graph, its upload and download hosts, and Rivolo's own OneDrive
// sign-in endpoints, in memory. Only HTTP is simulated. Every Graph request
// must carry a signed-in account's token, and the preauthorized hosts must
// never receive one.
export const createGraphServer = () => {
  const items = new Map<string, DriveItem>()
  const texts = new Map<string, string>()
  const sessions = new Map<string, { address: string; name: string; text: string }>()
  // Never reused, so concurrent uploads cannot share a file or session.
  let created = 0
  const counters = { bytes: 0, downloads: [] as string[], commits: [] as string[] }
  const folder = '/drives/drive/items/notebook'
  const addFolder = (id: string, name: string, parent: string) => {
    const item = { id, name, eTag: 'v1', folder: {}, parentReference: { driveId: 'drive', id: parent } }
    items.set(`/drives/drive/items/${id}`, item)
    return item
  }
  Object.assign(addFolder('root', 'root', ''), { root: {} })
  addFolder('notebook', 'Rivolo', 'root')
  const addDay = (dayId: string, content: string, eTag = 'v1', uploadParent?: string) => {
    const yearId = [...items.values()].find((item) => item.folder && item.name === dayId.slice(0, 4) && item.parentReference?.id === 'notebook')?.id ?? `year-${dayId.slice(0, 4)}`
    const monthId = [...items.values()].find((item) => item.folder && item.name === dayId.slice(5, 7) && item.parentReference?.id === yearId)?.id ?? `month-${dayId.slice(0, 7)}`
    if (!uploadParent) {
      addFolder(yearId, dayId.slice(0, 4), 'notebook')
      addFolder(monthId, dayId.slice(5, 7), yearId)
    }
    const parent = uploadParent ?? monthId
    const elsewhere = items.get(`/drives/drive/items/file-${dayId}`)
    const id = elsewhere && elsewhere.parentReference?.id !== parent ? `file-${dayId}-${parent}` : `file-${dayId}`
    const item = { id, name: `${dayId}.md`, eTag, file: {}, parentReference: { driveId: 'drive', id: parent }, '@microsoft.graph.downloadUrl': `https://download.test/${id}` }
    items.set(`/drives/drive/items/${id}`, item)
    texts.set(id, content)
    return item
  }
  const storeFile = (name: string, content: string, current: DriveItem | undefined, parent: string) => {
    const eTag = `v${Number(current?.eTag.slice(1) ?? 0) + 1}`
    if (name.endsWith('.md')) {
      counters.commits.push(name.slice(0, -3))
      return addDay(name.slice(0, -3), content, eTag, parent)
    }
    const id = current?.id ?? `probe-${++created}`
    const item = { id, name, eTag, file: {}, parentReference: { driveId: 'drive', id: parent }, '@microsoft.graph.downloadUrl': `https://download.test/${id}` }
    items.set(`/drives/drive/items/${id}`, item)
    texts.set(id, content)
    return item
  }
  const lookupPath = (address: string) => {
    const [base, rawPath] = address.split(':/')
    let item = items.get(base.replace('/me/drive/root', '/drives/drive/items/root'))
    if (!rawPath) return item
    for (const name of rawPath.replace(/:$/, '').split('/').map(decodeURIComponent)) {
      item = [...items.values()].find((candidate) => candidate.parentReference?.id === item?.id && candidate.name === name)
      if (!item) return undefined
    }
    return item
  }
  // Signed-in accounts by workspace connection slot; '' is the first notebook.
  const accounts = new Map([['', { id: 'alice', displayName: 'Alice' }]])
  // Folders an account may not read, as `account:/drives/...`.
  const denied = new Set<string>()
  const shares = new Map<string, string>()
  let nextAccount = { id: 'alice', displayName: 'Alice' }
  let pageSize = Infinity
  let failDay: string | null = null
  let driveType = 'personal'
  let ignoreConditions = false
  // A precondition the final commit of a deferred upload does not honour.
  let ignoredCommitCondition: 'If-Match' | 'If-None-Match' | null = null
  // Finishes a file with its last bytes, although the commit was deferred.
  let commitsEarly: ((item: DriveItem) => object | null) | null = null
  let afterBytes: (() => Promise<void>) | null = null
  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    if (url.startsWith('/api/onedrive/')) {
      const slot = headers.get('X-Rivolo-Connection') ?? ''
      const token = (account?: { id: string }) => account
        ? Response.json({ accessToken: `token-${account.id}`, expiresAt: Date.now() + 3_600_000 })
        : Response.json({ message: 'Reconnect OneDrive', code: 'AUTH_RECONNECT' }, { status: 401 })
      const route = url.slice('/api/onedrive/'.length)
      if (route === 'config') return Response.json({ clientId: 'client' })
      if (route === 'exchange') { accounts.set(slot, nextAccount); return token(nextAccount) }
      if (route === 'token') return token(accounts.get(slot))
      if (route === 'disconnect') { accounts.delete(slot); return Response.json({ ok: true }) }
    }
    if (!url.startsWith('https://graph.microsoft.com/v1.0/') && headers.has('Authorization')) {
      throw new Error(`A Microsoft token was sent to ${url}`)
    }
    if (url.startsWith('https://download.test/')) {
      const id = url.split('/').pop()!
      counters.downloads.push(id)
      const text = texts.get(id)
      if (text === undefined) return new Response(null, { status: 404 })
      counters.bytes += new TextEncoder().encode(text).length
      return new Response(text)
    }
    if (url.startsWith('https://upload.test/')) {
      const session = sessions.get(url)!
      if (method === 'DELETE') { sessions.delete(url); return new Response(null, { status: 204 }) }
      session.text += new TextDecoder().decode(init?.body as Uint8Array)
      counters.bytes += (init?.body as Uint8Array).byteLength
      if (session.name.endsWith('.md')) { await afterBytes?.(); afterBytes = null }
      if (commitsEarly) {
        const current = lookupPath(session.address)
        const item = storeFile(session.name, session.text, current, current?.parentReference?.id ?? lookupPath(session.address.split(':/')[0])!.id)
        const reply = commitsEarly(item)
        return reply ? Response.json(reply, { status: current ? 200 : 201 }) : new Response(null, { status: 201 })
      }
      return Response.json({ nextExpectedRanges: [] }, { status: 202 })
    }
    const address = url.replace('https://graph.microsoft.com/v1.0', '').split('?')[0]
    const account = [...accounts.values()].find(({ id }) => headers.get('Authorization') === `Bearer token-${id}`)
    if (!account) return new Response(null, { status: 401 })
    if (address === '/me') return Response.json({ ...account, mail: null, userPrincipalName: `${account.id}@example.com` })
    if (denied.has(`${account.id}:${address}`)) return new Response(null, { status: 403 })
    if (address.startsWith('/shares/')) {
      const link = atob(address.split('/')[2].slice(2).replaceAll('-', '+').replaceAll('_', '/'))
      const item = items.get(shares.get(link) ?? '')
      return item ? Response.json(item) : new Response(null, { status: 404 })
    }
    if (address === '/drives/drive') return Response.json({ driveType })
    if (method === 'PUT' && address.endsWith('/content')) {
      const target = address.slice(0, -'/content'.length).replace(/:$/, '')
      const before = lookupPath(target)
      const name = before?.name ?? decodeURIComponent(target.split(':/')[1])
      if (/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) { await afterBytes?.(); afterBytes = null }
      const current = lookupPath(target)
      if (!ignoreConditions && current && headers.get('If-None-Match') === '*') return new Response(null, { status: 409 })
      if (!ignoreConditions && current && headers.get('If-Match') && headers.get('If-Match') !== current.eTag) return new Response(null, { status: 412 })
      if (!current && headers.has('If-Match')) return new Response(null, { status: 404 })
      return Response.json(storeFile(name, init!.body as string, current, current?.parentReference?.id ?? lookupPath(target.split(':/')[0])!.id))
    }
    if (address.endsWith('/createUploadSession')) {
      const body = JSON.parse(init?.body as string)
      const target = address.replace('/createUploadSession', '')
      const current = lookupPath(target)
      if (current && headers.get('If-Match') && current.eTag !== headers.get('If-Match')) return new Response(null, { status: 412 })
      const sessionUrl = `https://upload.test/${++created}`
      sessions.set(sessionUrl, { address: target, name: body.item.name, text: '' })
      return Response.json({ uploadUrl: sessionUrl })
    }
    if (method === 'PUT') {
      const body = JSON.parse(init?.body as string)
      const session = sessions.get(body['@microsoft.graph.sourceUrl'])!
      if (session.name.includes(failDay ?? 'no-failure')) return new Response(null, { status: 500 })
      const current = lookupPath(address)
      const condition = headers.has('If-None-Match') ? 'If-None-Match' : 'If-Match'
      if (current && condition !== ignoredCommitCondition && current.eTag !== headers.get('If-Match')) return new Response(null, { status: 412 })
      if (!current && headers.has('If-Match')) return new Response(null, { status: 404 })
      return Response.json(storeFile(session.name, session.text, current, current?.parentReference?.id ?? lookupPath(address.split(':/')[0])!.id))
    }
    if (method === 'DELETE') {
      const item = items.get(address)
      if (!item) return new Response(null, { status: 404 })
      if (headers.get('If-Match') !== item.eTag) return new Response(null, { status: 412 })
      items.delete(address)
      texts.delete(item.id)
      return new Response(null, { status: 204 })
    }
    if (address.endsWith('/children')) {
      const parent = lookupPath(address.replace('/children', ''))!
      if (method === 'POST') {
        const { name } = JSON.parse(init?.body as string)
        if ([...items.values()].some((item) => item.parentReference?.id === parent.id && item.name === name)) return new Response(null, { status: 409 })
        return Response.json(addFolder(`folder-${++created}`, name, parent.id), { status: 201 })
      }
      const children = [...items.values()].filter((item) => item.parentReference?.id === parent.id)
      const start = Number(new URL(url).searchParams.get('$skiptoken') ?? 0)
      const end = start + pageSize
      return Response.json({ value: children.slice(start, end),
        ...(end < children.length ? { '@odata.nextLink': `https://graph.microsoft.com/v1.0${address}?$skiptoken=${end}` } : {}) })
    }
    const item = lookupPath(address)
    return item ? Response.json(item) : new Response(null, { status: 404 })
  }
  return { folder, addDay, addFolder, items, texts, counters, fetch: handle,
    // The account a workspace slot uses, and the one its next sign-in returns.
    signIn: (slot: string, id: string, displayName = id) => { accounts.set(slot, { id, displayName }) },
    chooseAccount: (id: string, displayName = id) => { nextAccount = { id, displayName } },
    expireSignIn: (slot: string) => { accounts.delete(slot) },
    deny: (account: string, address: string) => { denied.add(`${account}:${address}`) },
    share: (link: string, address: string) => { shares.set(link, address) },
    setPageSize: (size: number) => { pageSize = size },
    setDriveType: (type: string) => { driveType = type }, ignoreConditions: () => { ignoreConditions = true },
    ignoreCommitCondition: (header: 'If-Match' | 'If-None-Match') => { ignoredCommitCondition = header },
    commitEarly: (reply: (item: DriveItem) => object | null) => { commitsEarly = reply },
    setFailure: (dayId: string | null) => { failDay = dayId },
    afterBytes: (callback: () => Promise<void>) => { afterBytes = callback } }
}
