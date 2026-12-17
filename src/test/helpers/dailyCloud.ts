export const today = '2026-11-18'
export const yesterday = '2026-11-17'
export const day = (id: string, body: string) => `<!-- day:${id} -->\nNotebook\n---\n\n${body}`
const legacy = `${day(today, 'First')}\n\n${day(yesterday, 'History')}`
const json = (body: unknown, status = 200) => Response.json(body, { status })

type RecordFile = {
  id: string
  name: string
  parent?: string
  path?: string
  properties?: Record<string, string>
  revisions: { id: string; text: string; modifiedTime: string }[]
  trashed?: boolean
}

// Dropbox or Google Drive in memory, holding one single-file notebook that has
// not been upgraded to daily files yet. Only HTTP is simulated.
export const createDailyCloud = (provider: 'dropbox' | 'google-drive') => {
  let tick = 0
  let race = false
  let loseReply = false
  let hideAfterLostReply = false
  let rejectWrite = false
  let hideSearch = false
  let hideDirect = false
  let raceDelete = false
  let loseTrash = false
  let advanceHead = false
  let rejectRetention = false
  let folderReplyLost = false
  let nextReservation = 0
  let incomplete = false
  const files: RecordFile[] = []
  const updates: string[] = []
  const create = (name: string, parent?: string, path?: string, properties?: Record<string, string>, id = `id:${files.length}`) => {
    const file = { id, name, parent, path, properties, revisions: [] }
    files.push(file)
    return file
  }
  const revise = (file: RecordFile, text: string) => {
    const revision = { id: `rev-${++tick}`, text, modifiedTime: new Date(tick * 1000).toISOString() }
    file.revisions.push(revision)
    return revision
  }
  const root = create('rivolo')
  const original = create('inbox.md', root.id, '/inbox.md', { rivoloSync: 'primary' })
  revise(original, legacy)
  const version = (file: RecordFile) => file.revisions.at(-1)?.id
  const dropboxMeta = (file: RecordFile) => ({
    '.tag': file.revisions.length ? 'file' : 'folder', id: file.id,
    path_display: file.path, path_lower: file.path?.toLowerCase(), rev: version(file), server_modified: file.revisions.at(-1)?.modifiedTime,
  })
  const driveMeta = (file: RecordFile) => ({
    id: file.id, name: file.name, parents: file.parent ? [file.parent] : [],
    mimeType: file.revisions.length ? 'text/markdown' : 'application/vnd.google-apps.folder',
    version: version(file), headRevisionId: version(file), modifiedTime: file.revisions.at(-1)?.modifiedTime, trashed: file.trashed,
    appProperties: file.properties,
  })
  const find = (ref: string) => {
    const parent = files.find((file) => ref.startsWith(file.id + '/'))
    const path = parent ? parent.path + ref.slice(parent.id.length) : ref
    return files.find((file) => !file.trashed && (file.id === ref || file.path === path))
  }
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    if (provider === 'dropbox') {
      const action = url.pathname.split('/').at(-1)
      const body = (action === 'upload' || action === 'download')
        ? JSON.parse(new Headers(init.headers).get('Dropbox-API-Arg')!)
        : JSON.parse(String(init.body))
      const file = find(body.path)
      const missing = () => json({ error_summary: 'path/not_found/' }, 409)
      if (action === 'get_metadata') return file ? json(dropboxMeta(file)) : missing()
      if (action === 'create_folder_v2') return json({ metadata: dropboxMeta(create(body.path.split('/').at(-1), undefined, body.path)) })
      if (action === 'list_folder') return json({
        entries: files.filter((candidate) => !candidate.trashed && candidate.path?.startsWith(file!.path + '/')).map(dropboxMeta),
        has_more: false, cursor: 'done',
      })
      if (action === 'download') {
        const revision = files.flatMap((item) => item.revisions).find((item) => `rev:${item.id}` === body.path)
        return revision ? new Response(revision.text) : missing()
      }
      if (action === 'upload') {
        if (race && file) {
          race = false
          revise(file, day(today, 'Other device\n\nFirst'))
        }
        if (file && version(file) !== body.mode.update) return json({ error_summary: 'path/conflict/file/' }, 409)
        const written = file ?? create(body.path.split('/').at(-1), undefined, body.path)
        revise(written, String(init.body))
        updates.push(written.name)
        if (loseReply) { loseReply = false; throw new TypeError('Lost upload reply') }
        return json(dropboxMeta(written))
      }
      if (action === 'delete_v2' && file && version(file) === body.parent_rev) {
        file.trashed = true
        return json({ metadata: dropboxMeta(file) })
      }
      throw new Error(`Unhandled Dropbox operation ${action}`)
    }

    const [, , , , ref, revisions, revisionId] = url.pathname.replace('/upload', '').split('/')
    if (ref === 'generateIds') return json({ ids: [`reserved-${++nextReservation}`] })
    const decoded = ref ? decodeURIComponent(ref) : undefined
    const file = decoded ? files.find((item) => item.id === decoded) : undefined
    if (revisions === 'revisions' && file) {
      if (!revisionId) {
        const listed = json({ revisions: file.revisions })
        if (advanceHead && file.revisions.length >= 3) {
          advanceHead = false
          const content = file.revisions.at(-1)!.text.trimEnd()
          revise(file, `${content}\n\nFollow-up`)
        }
        return listed
      }
      const revision = file.revisions.find((item) => item.id === revisionId)
      if (method === 'PATCH') {
        if (rejectRetention) {
          rejectRetention = false
          return json({}, 503)
        }
        if (JSON.parse(String(init.body)).keepForever !== true) throw new Error('A merged revision must be kept forever.')
        return json(revision)
      }
      return new Response(revision?.text)
    }
    if (method === 'GET' && hideDirect && decoded?.startsWith('reserved-')) return json({}, 404)
    if (method === 'GET' && file) return url.searchParams.get('alt') === 'media'
      ? new Response(file.revisions.at(-1)?.text) : json(driveMeta(file))
    if (method === 'GET' && ref) return json({}, 404)
    if (method === 'GET') {
      const q = url.searchParams.get('q') ?? ''
      const parent = q.match(/'([^']+)' in parents/)?.[1]
      const dayId = q.match(/key='rivoloDay' and value='([^']+)'/)?.[1]
      if (hideSearch && (q.includes('rivoloDailySource') || q.includes('rivoloNotebook'))) return json({ files: [] })
      if (incomplete && q.includes('rivoloNotebook')) return json({ files: [], incompleteSearch: true })
      return json({ files: files.filter((item) => !item.trashed && item.parent === parent &&
        (q.includes('rivoloDailySource') ? item.properties?.rivoloDailySource
          : q.includes('rivoloNotebook') ? item.properties?.rivoloNotebook && (!dayId || item.properties.rivoloDay === dayId)
            : item.properties?.rivoloSync === 'primary')).map(driveMeta) })
    }
    if (method === 'PATCH' && file && url.searchParams.has('uploadType')) {
      if (rejectWrite) { rejectWrite = false; throw new TypeError('Request never reached Drive') }
      if (race) {
        race = false
        revise(file, day(today, 'Other device\n\nFirst'))
      }
      revise(file, String(init.body))
      updates.push(file.name)
      if (loseReply) {
      loseReply = false
      if (hideAfterLostReply) hideDirect = true
      throw new TypeError('Lost upload reply')
    }
      return json(driveMeta(file))
    }
    if (method === 'PATCH' && file) {
      const update = JSON.parse(String(init.body))
      if (update.appProperties) file.properties = { ...file.properties, ...update.appProperties }
      if (update.trashed && raceDelete) {
        raceDelete = false
        revise(file, day(today, 'Arrived during trash'))
      }
      if (typeof update.trashed === 'boolean') file.trashed = update.trashed
      if (update.trashed && loseTrash) { loseTrash = false; throw new TypeError('Lost trash reply') }
      return json(driveMeta(file))
    }
    if (method === 'POST' && url.searchParams.has('uploadType')) {
      const lines = String(init.body).split('\r\n')
      const meta = JSON.parse(lines[3])
      if (files.some((file) => file.id === meta.id)) return json({}, 409)
      const file = create(meta.name, meta.parents[0], undefined, meta.appProperties, meta.id)
      revise(file, lines.slice(7, -2).join('\r\n'))
      updates.push(file.name)
      if (loseReply) {
      loseReply = false
      if (hideAfterLostReply) hideDirect = true
      throw new TypeError('Lost upload reply')
    }
      return json(driveMeta(file))
    }
    if (method === 'POST') {
      const { id, name, parents, appProperties } = JSON.parse(String(init.body))
      if (files.some((file) => file.id === id)) return json({}, 409)
      const folder = create(name, parents[0], undefined, appProperties, id)
      if (folderReplyLost) {
        folderReplyLost = false
        hideDirect = true
        throw new TypeError('Lost folder reply')
      }
      return json(driveMeta(folder))
    }
    throw new Error(`Unhandled Drive operation ${method} ${url}`)
  }
  return {
    fetch, root, original, updates,
    changeOriginal: (content: string) => revise(original, content),
    race: () => { race = true },
    loseReply: (hideResult = false) => { loseReply = true; hideAfterLostReply = hideResult },
    rejectWrite: () => { rejectWrite = true },
    lag: (search: boolean, direct = false) => { hideSearch = search; hideDirect = direct },
    loseFolder: () => { folderReplyLost = true },
    folders: () => files.filter((file) => file.properties?.rivoloDailySource).length,
    raceDelete: () => { raceDelete = true },
    loseTrash: () => { loseTrash = true },
    advanceHead: () => { advanceHead = true },
    rejectRetention: () => { rejectRetention = true },
    trashDay: (id: string) => { files.find((file) => file.name === `${id}.md`)!.trashed = true },
    trashFolders: () => { for (const file of files) if (file.properties?.rivoloDailySource) file.trashed = true },
    reviseDay: (id: string, text: string) => revise(files.find((file) => file.name === `${id}.md`)!, text),
    incomplete: () => { incomplete = true },
    duplicate: (dayId: string, text: string) => {
      const existing = files.find((file) => file.name === `${dayId}.md`)!
      revise(create(existing.name, existing.parent, existing.path, existing.properties), text)
    },
    copies: (dayId: string) => files.filter((file) => !file.trashed && file.name === `${dayId}.md`).map((file) => file.revisions.at(-1)?.text),
    modifiedAt: (id: string) => Date.parse(files.find((file) => file.name === `${id}.md`)!.revisions.at(-1)!.modifiedTime),
    current: (id: string) => files.find((file) => !file.trashed && file.name === `${id}.md`)?.revisions.at(-1)?.text,
  }
}
