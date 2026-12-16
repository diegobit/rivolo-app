import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { Miniflare, Response } from 'miniflare'

// Runs the compiled Pages Functions, the events Worker and the browser client
// together in Cloudflare's local runtime. Only provider HTTP is simulated; no
// Cloudflare account, deployment or cloud notebook is involved.
const cwd = fileURLToPath(new URL('../', import.meta.url))
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'rivolo-events-runtime-'))
const compatibilityDate = '2026-06-21'
const key = 'isolated-runtime-fixture-secret'
const origin = 'https://rivolo.example'

// --- Cloud notebooks. `grants` lists the folders each token can open.
const grants = new Map([['alice', new Set(['one', 'two'])], ['bob', new Set(['one'])], ['mallory', new Set()]])
const days = new Map()
const setDay = (folder, dayId, revision) => revision ? days.set(`${folder}/${dayId}`, revision) : days.delete(`${folder}/${dayId}`)
const item = (provider, folder, dayId) => provider === 'onedrive' ? `/drives/b!D/items/${folder}-${dayId}`
  : provider === 'dropbox' ? `id:${folder}-${dayId}` : `${folder}-${dayId}`
const folderRef = (provider, folder) => provider === 'onedrive' ? `/drives/b!D/items/${folder}` : provider === 'dropbox' ? `id:${folder}` : folder
let providerRequests = []
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const provider = async (request) => {
  const url = new URL(request.url)
  const allowed = grants.get(request.headers.get('Authorization')?.replace('Bearer ', ''))
  providerRequests.push(`${url.hostname}${url.pathname}`)
  if (!allowed) return json({}, 401)
  const split = (name) => name.match(/^(one|two)(?:-(\d{4}-\d{2}-\d{2}))?$/)?.slice(1) ?? []
  if (url.hostname === 'graph.microsoft.com') {
    // Graph spells a drive in either case, depending on how it was reached.
    const [, id, path] = decodeURIComponent(url.pathname).match(/^\/v1\.0\/drives\/b!d\/items\/([^/:]+)(?::\/(.+))?$/i) ?? []
    if (!allowed.has(id)) return json({}, 404)
    if (!path) return json({ id, name: id, folder: {}, parentReference: { driveId: allowed.size > 1 ? 'b!D' : 'b!d' } })
    const dayId = path.split('/').at(-1).slice(0, -3)
    const revision = days.get(`${id}/${dayId}`)
    return revision ? json({ id: `${id}-${dayId}`, name: `${dayId}.md`, eTag: revision, file: {}, parentReference: { driveId: 'b!D' } }) : json({}, 404)
  }
  if (url.hostname === 'api.dropboxapi.com') {
    const { path } = await request.json()
    const [folder, byPath] = path.startsWith('id:') ? [path.slice(3)] : path.slice(1).split('/')
    const missing = () => json({ error_summary: 'path/not_found/' }, 409)
    if (!allowed.has(folder)) return missing()
    if (!byPath) return json({ '.tag': 'folder', id: `id:${folder}`, path_lower: `/${folder}` })
    const dayId = path.split('/').at(-1).slice(0, -3)
    const revision = days.get(`${folder}/${dayId}`)
    return revision ? json({ '.tag': 'file', id: `id:${folder}-${dayId}`, rev: revision, path_lower: path }) : missing()
  }
  if (url.hostname === 'www.googleapis.com') {
    const id = decodeURIComponent(url.pathname.split('/').at(-1))
    const [folder, dayId] = split(id)
    if (!allowed.has(folder)) return json({}, 404)
    if (!dayId) return json({ id, mimeType: 'application/vnd.google-apps.folder', appProperties: { rivoloDailySource: 'source' } })
    const revision = days.get(`${folder}/${dayId}`)
    return json({ id, name: `${dayId}.md`, parents: [folder], headRevisionId: revision ?? 'old', trashed: !revision, appProperties: { rivoloNotebook: folder, rivoloDay: dayId } })
  }
  throw new Error(`Unexpected external request: ${request.url}`)
}

const bundle = async (entry) => (await build({ entryPoints: [join(cwd, entry)], bundle: true, write: false, format: 'esm', platform: 'browser' })).outputFiles[0].text
const load = async (entry) => import(`data:text/javascript;base64,${Buffer.from(await bundle(entry)).toString('base64')}`)
const until = async (check, message) => {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail(`Timed out: ${message}`)
}
const quiet = () => new Promise((resolve) => setTimeout(resolve, 200))

let runtime, plain
const clients = []
try {
  const built = spawnSync(process.execPath, [wrangler, 'pages', 'functions', 'build', 'functions', '--outdir', directory, '--compatibility-date', compatibilityDate], { cwd, encoding: 'utf8' })
  assert.equal(built.status, 0, built.stderr || built.stdout)
  const pages = await readFile(join(directory, 'index.js'), 'utf8')
  const secrets = Object.fromEntries(['DROPBOX', 'GOOGLE', 'ONEDRIVE'].flatMap((name) => [[`${name}_TOKEN_ENCRYPTION_KEY`, key], [`${name}_ALLOWED_ORIGINS`, origin]]))
  const pagesWorker = { modules: true, script: pages, compatibilityDate, bindings: secrets, outboundService: provider, serviceBindings: { ASSETS: () => new Response('app shell') } }
  runtime = new Miniflare({ port: 0, workers: [
    { name: 'pages', ...pagesWorker, durableObjects: { DAILY_EVENTS: { className: 'DailyEvents', scriptName: 'rivolo-daily-events' } } },
    { name: 'rivolo-daily-events', modules: true, script: await bundle('workers/daily-events/index.ts'), compatibilityDate,
      durableObjects: { DAILY_EVENTS: { className: 'DailyEvents', useSQLite: true } } },
  ] })
  const base = await runtime.ready
  const api = new URL('/api/sync/daily-events', base)

  // --- The browser client, with this process standing in for the page.
  const page = Object.assign(new EventTarget(), { location: { origin: base.origin } })
  let online = true
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { get onLine() { return online } } })
  Object.assign(globalThis, { window: page, document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) })
  const NodeWebSocket = globalThis.WebSocket
  // Everything the rooms sent, as it arrived.
  const frames = []
  globalThis.WebSocket = class extends NodeWebSocket { constructor(url) {
    super(url, { headers: { Origin: origin } })
    this.addEventListener('message', ({ data }) => { if (data !== 'pong') frames.push(JSON.parse(data)) })
  } }
  const { startLiveUpdates } = await load('src/lib/liveUpdates.ts')
  const { encryptToken } = await load('functions/_lib/tokenCookie.ts')
  const post = (token, body, headers = {}) => fetch(api, { method: 'POST', body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${token}`, Origin: origin, 'X-Requested-With': 'XmlHttpRequest', ...headers } })
  const device = (sender, token, name, folder, outbox = new Map()) => {
    const seen = [], state = { ready: 0, posts: [], beforePost: null }
    const updates = startLiveUpdates({
      target: { provider: name, folder: folderRef(name, folder), account: token, generation: 1 },
      authorizedFetch: async (_path, init) => {
        // Each browser has its own sender; these clients share one process.
        const body = { ...JSON.parse(init.body), sender }
        if (body.action !== 'subscribe') { state.posts.push(body); await state.beforePost?.(body) }
        return post(token, body)
      },
      assertCurrent: async () => {},
      readOutbox: async () => [...outbox].map(([entry, value]) => ({ item: entry, value, event: JSON.parse(value) })),
      acknowledge: async (entry) => { if (outbox.get(entry.item) === entry.value) outbox.delete(entry.item) },
      onChanged: (dayId) => seen.push(dayId ?? '*'),
      onReady: () => { state.ready++ },
    })
    clients.push(updates)
    const upload = (dayId, revision) => {
      setDay(folder, dayId, revision)
      const ref = item(name, folder, dayId)
      outbox.set(ref, JSON.stringify({ type: 'day-changed', dayId, item: ref, revision: revision ?? crypto.randomUUID(), ...(revision ? {} : { deleted: true }) }))
      return updates.flush()
    }
    return Object.assign(state, { seen, outbox, upload, updates })
  }
  for (const name of ['onedrive', 'dropbox', 'google-drive']) {
    const day = '2026-10-01'
    const writer = device('writer', 'alice', name, 'one')
    const reader = device('reader', 'bob', name, 'one')
    const elsewhere = device('elsewhere', 'alice', name, 'two')
    await until(() => writer.ready && reader.ready && elsewhere.ready, `${name} devices connect`)

    providerRequests = []
    await writer.upload(day, 'r1')
    await until(() => reader.seen.length === 1, `${name} notice arrives`)
    console.log(`${name}: ${providerRequests.length} provider requests to verify and announce one day`)
    assert.deepEqual(reader.seen, [day])
    assert.equal(providerRequests.length, 2)
    assert.equal(writer.outbox.size, 0)

    // A retry of the same revision reaches nobody twice.
    await writer.upload(day, 'r1')
    await quiet()
    assert.deepEqual(reader.seen, [day])
    assert.deepEqual(writer.seen, [], 'a device does not hear its own change')
    assert.deepEqual(elsewhere.seen, [], 'another notebook is a separate room')

    // Changed again while its first notice is being sent.
    writer.beforePost = async (body) => {
      if (body.revision !== 'r2') return
      writer.beforePost = null
      void writer.upload(day, 'r3')
    }
    await writer.upload(day, 'r2')
    await until(() => writer.outbox.size === 0, `${name} second change is announced too`)
    assert.ok(writer.posts.some(({ revision }) => revision === 'r3'))

    // Offline, then restarted with the outbox its database kept.
    const before = reader.seen.length
    online = false
    await writer.upload('2026-10-02', 'r1')
    assert.equal(writer.outbox.size, 1)
    writer.updates.stop()
    online = true
    const restarted = device('restarted', 'alice', name, 'one', writer.outbox)
    await until(() => reader.seen.length > before, `${name} kept notice is sent after a restart`)
    assert.equal(reader.seen.at(-1), '2026-10-02')
    await until(() => restarted.outbox.size === 0 && restarted.ready, `${name} restarted device is ready`)

    // Deleted, restored at the revision it had, and deleted again.
    for (const revision of [null, 'r3', null]) {
      const heard = reader.seen.length
      await restarted.upload(day, revision)
      await until(() => reader.seen.length > heard, `${name} ${revision ? 'restored day' : 'deletion'} arrives`)
      assert.equal(reader.seen.at(-1), day)
    }

    // Nothing a caller claims about a missing day is passed on as it is.
    const heard = reader.seen.length
    const claim = { provider: name, folder: folderRef(name, 'one'), sender: 'probe', action: 'publish', item: item(name, 'unrelated', 'file'), revision: 'Claimed by the caller', deleted: true }
    frames.length = 0
    for (const dayId of [day, day, '2026-10-03']) assert.equal((await post('alice', { ...claim, dayId })).status, 204)
    await until(() => reader.seen.length >= heard + 2, `${name} missing days arrive`)
    await quiet()
    assert.deepEqual(reader.seen.slice(heard), [day, '2026-10-03'], 'a repeated claim is dropped, another day is not')
    for (const frame of frames) {
      assert.deepEqual(Object.keys(frame).sort(), ['dayId', 'revision', 'sender', 'type'])
      assert.match(frame.revision, /^missing:[0-9a-f]{64}$/)
    }
    assert.ok(frames.length >= 2)

    // Access is checked for every ticket and every notice.
    const folder = folderRef(name, 'one')
    const request = (token, body) => post(token, { provider: name, folder, sender: 'probe', ...body })
    assert.ok([403, 404].includes((await request('mallory', { action: 'subscribe' })).status))
    assert.ok([403, 404].includes((await request('mallory', { action: 'invalidate', revision: 'x' })).status))
    assert.equal((await request('alice', { action: 'publish', dayId: '2026-02-30', item: item(name, 'one', day), revision: 'x' })).status, 400)
    assert.equal((await post('alice', { provider: name, folder, sender: 'probe', action: 'subscribe' }, { Origin: 'https://other.example' })).status, 403)
    grants.get('bob').delete('one')
    assert.equal((await request('bob', { action: 'subscribe' })).status, 404, 'a revoked reader cannot renew')
    grants.get('bob').add('one')

    const upgrade = (ticket) => runtime.dispatchFetch(`${api}?provider=${name}&ticket=${ticket}`, { headers: { Upgrade: 'websocket', Origin: origin } })
    const expired = await encryptToken(JSON.stringify({ room: 'a'.repeat(64), sender: 'late', expires: Date.now() - 1 }), `rivolo-daily-events-v1:${name}:${key}`)
    assert.equal((await upgrade(expired)).status, 401)
    assert.equal((await upgrade('forged.ticket')).status, 401)
    for (const client of clients.splice(0)) client.stop()
  }

  // The same Functions without the optional binding.
  plain = new Miniflare({ port: 0, ...pagesWorker })
  const answer = await fetch(new URL(api.pathname, await plain.ready), { method: 'POST', headers: { Authorization: 'Bearer alice', Origin: origin, 'X-Requested-With': 'XmlHttpRequest' },
    body: JSON.stringify({ provider: 'dropbox', folder: 'id:one', sender: 'probe', action: 'subscribe' }) })
  assert.equal(answer.status, 503)
  assert.deepEqual(await answer.json(), { code: 'relay_unavailable' })
  console.log('Local Cloudflare runtime: live updates passed for OneDrive, Dropbox and Google Drive.')
} finally {
  for (const client of clients) client.stop()
  await runtime?.dispose()
  await plain?.dispose()
  await rm(directory, { recursive: true, force: true })
}
