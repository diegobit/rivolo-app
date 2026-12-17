import { preview, createServer } from 'vite'
import { createServer as createHttpServer } from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { connect as connectSocket } from 'node:net'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'

// Built UI + actual Pages handlers. Only external provider HTTP is simulated.
const port = Number(process.env.E2E_PORT ?? 4175)
const origin = `https://127.0.0.1:${port}`
const certificateDir = mkdtempSync(join(tmpdir(), 'rivolo-browser-tls-'))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', join(certificateDir, 'key.pem'), '-out', join(certificateDir, 'cert.pem')], { stdio: 'ignore' })
const fixtures = new Map()
const ssr = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' })
const { SqliteD1, closeTestDatabases } = await ssr.ssrLoadModule('/src/test/helpers/d1.ts')
const key = randomBytes(32).toString('base64')
const envFor = (db, withOneDrive, withAgents) => ({
  MCP_DB: db,
  DROPBOX_CLIENT_ID: 'browser-fixture-client',
  DROPBOX_TOKEN_ENCRYPTION_KEY: key,
  GOOGLE_CLIENT_ID: 'browser-google-client',
  GOOGLE_CLIENT_SECRET: 'browser-google-secret',
  GOOGLE_TOKEN_ENCRYPTION_KEY: key,
  GOOGLE_ALLOWED_ORIGINS: origin,
  MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: key,
  MCP_PROFILE_SESSION_ENCRYPTION_KEY: key,
  MCP_ALLOWED_ORIGINS: origin,
  DROPBOX_ALLOWED_ORIGINS: origin,
  MCP_OAUTH_ISSUER_URL: `${origin}/api/mcp/oauth`,
  MCP_RESOURCE_URL: `${origin}/mcp`,
  // Off unless a journey asks for it, like a deployment without a Microsoft app.
  ...(withOneDrive ? {
    ONEDRIVE_CLIENT_ID: 'browser-onedrive-client',
    ONEDRIVE_CLIENT_SECRET: 'browser-onedrive-secret',
    ONEDRIVE_TOKEN_ENCRYPTION_KEY: key,
    ONEDRIVE_ALLOWED_ORIGINS: origin,
    ...(withAgents ? { ONEDRIVE_AGENT_ACCESS: 'true' } : {}),
  } : {}),
})
const oneDriveFixtures = new Set()
const agentFixtures = new Set()
// The journey's cloud, while one of its requests is handled.
const journeyCloud = new AsyncLocalStorage()
// Live updates are optional, so only a journey that names its cloud gets them:
// the real endpoint and events Worker in Cloudflare's local runtime, one per
// cloud. Their provider requests go to the journey that owns the cloud.
const liveClouds = new Map()
const startLiveUpdates = async (cloud) => {
  const compile = async (contents) => (await build({ stdin: { contents, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'esm' })).outputFiles[0].text
  const [endpoint, rooms] = await Promise.all([
    compile(`import { onRequestGet, onRequestPost } from './functions/api/sync/daily-events'
      export default { fetch: (request, env) => (request.method === 'GET' ? onRequestGet : onRequestPost)({ request, env }) }`),
    compile(`export { DailyEvents, default } from './workers/daily-events'`),
  ])
  const { MCP_DB: _database, ...bindings } = envFor(null, true)
  const runtime = new Miniflare({ port: 0, workers: [
    { name: 'endpoint', modules: true, script: endpoint, compatibilityDate: '2026-06-21', bindings,
      durableObjects: { DAILY_EVENTS: { className: 'DailyEvents', scriptName: 'events' } },
      outboundService: (request) => forwardToCloud(cloud, request) },
    { name: 'events', modules: true, script: rooms, compatibilityDate: '2026-06-21', durableObjects: { DAILY_EVENTS: { className: 'DailyEvents', useSQLite: true } } },
  ] })
  return { runtime, address: await runtime.ready, cloud, rooms: await runtime.getDurableObjectNamespace('DAILY_EVENTS', 'endpoint'), down: false, sockets: new Set() }
}
const fetchCloud = globalThis.fetch
const forwardToCloud = async (cloud, request) => fetchCloud(cloud, { method: 'POST', headers: { ...Object.fromEntries(request.headers), 'x-cloud-url': request.url, 'x-cloud-method': request.method }, body: await request.arrayBuffer() })
const account = { account_id: 'browser-fixture-account', email: 'fixture@example.test', name: { display_name: 'Browser Fixture' } }
const metadata = { '.tag': 'file', name: 'inbox.md', id: 'fixture-file', path_display: '/rivolo/inbox.md', path_lower: '/rivolo/inbox.md', rev: 'fixture-rev', size: 32 }
const googleAccount = {
  permissionId: 'browser-google-account',
  displayName: 'Google Fixture',
  emailAddress: 'google@example.test',
}
const googleMetadata = {
  id: 'gdrive-fixture-file',
  name: 'inbox.md',
  mimeType: 'text/markdown',
  trashed: false,
  parents: ['gdrive-fixture-folder'],
  capabilities: { canDownload: true, canEdit: true, canModifyContent: true },
}
const providerFetch = async (input, init) => {
  const request = new Request(input, init)
  const url = new URL(request.url)
  if (url.href === 'https://oauth2.googleapis.com/token') {
    const params = new URLSearchParams(await request.text())
    if (
      params.get('client_id') !== 'browser-google-client' ||
      params.get('client_secret') !== 'browser-google-secret'
    ) {
      throw new Error('Unexpected Google client')
    }
    if (params.get('grant_type') === 'authorization_code') {
      if (params.get('code') !== 'fixture-google-code') throw new Error('Unexpected Google code exchange')
    } else if (params.get('refresh_token') !== 'fixture-google-refresh') {
      throw new Error('Unexpected Google provider refresh')
    }
    return Response.json({
      access_token: 'fixture-google-access',
      refresh_token: 'fixture-google-refresh',
      expires_in: 3600,
    })
  }
  if (url.href === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
    const params = new URLSearchParams(await request.text())
    if (params.get('client_secret') !== 'browser-onedrive-secret') throw new Error('Unexpected Microsoft client')
    const exchanging = params.get('grant_type') === 'authorization_code'
    if (exchanging && !params.get('code_verifier')) throw new Error('Unexpected Microsoft code exchange')
    const account = (exchanging ? params.get('code') : params.get('refresh_token'))?.match(/^fixture-onedrive-(\w+)$/)?.[1]
    if (!account) throw new Error('Unexpected Microsoft credential')
    return Response.json({ access_token: `token-${account}`, refresh_token: `fixture-onedrive-${account}`, expires_in: 3600 })
  }
  if (['graph.microsoft.com', 'upload.test', 'download.test'].includes(url.hostname)) {
    const cloud = journeyCloud.getStore()
    if (!cloud) throw new Error('Microsoft Graph was reached by a journey without a cloud')
    return forwardToCloud(cloud, request)
  }
  if (url.href.startsWith('https://oauth2.googleapis.com/revoke')) return Response.json({})
  if (url.origin === 'https://www.googleapis.com') {
    if (request.headers.get('Authorization') !== 'Bearer fixture-google-access') {
      throw new Error('Unexpected Google bearer')
    }
    if (url.pathname === '/drive/v3/about') {
      return Response.json({ user: googleAccount })
    }
    if (url.pathname.startsWith('/drive/v3/files/')) {
      const id = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length))
      return Response.json({ ...googleMetadata, id })
    }
    throw new Error(`Unexpected Google route: ${url.pathname}`)
  }
  if (url.hostname !== 'api.dropboxapi.com' && url.hostname !== 'content.dropboxapi.com') {
    throw new Error(`Unexpected external HTTP: ${url.origin}${url.pathname}`)
  }
  if (url.pathname === '/oauth2/token') {
    const params = new URLSearchParams(await request.text())
    if (params.get('client_id') !== 'browser-fixture-client') throw new Error('Unexpected provider client')
    if (params.get('grant_type') === 'authorization_code') {
      if (params.get('code') !== 'fixture-code' || !params.get('code_verifier')) throw new Error('Unexpected code exchange')
    } else if (params.get('refresh_token') !== 'fixture-provider-refresh') throw new Error('Unexpected provider refresh')
    return Response.json({
      account_id: params.get('grant_type') === 'authorization_code' ? account.account_id : undefined,
      access_token: 'fixture-provider-access', refresh_token: 'fixture-provider-refresh', expires_in: 3600,
    })
  }
  if (request.headers.get('Authorization') !== 'Bearer fixture-provider-access') throw new Error('Unexpected provider bearer')
  if (url.pathname === '/2/users/get_current_account') return Response.json(account)
  if (url.pathname === '/2/files/get_metadata') return Response.json(metadata)
  if (url.pathname === '/2/auth/token/revoke') return Response.json(null)
  if (url.pathname === '/2/files/download') return new Response('<!-- day:2024-01-03 -->\nJanuary 3\n---\n\nCloud fixture\n', { headers: { 'Dropbox-API-Result': JSON.stringify(metadata) } })
  if (url.pathname === '/2/files/upload') return Response.json(metadata)
  throw new Error(`Unexpected provider route: ${url.pathname}`)
}
globalThis.fetch = providerFetch

const routes = new Map([
  ['/api/dropbox/config', '/functions/api/dropbox/config.ts'],
  ['/api/dropbox/exchange', '/functions/api/dropbox/exchange.ts'],
  ['/api/dropbox/token', '/functions/api/dropbox/token.ts'],
  ['/api/dropbox/disconnect', '/functions/api/dropbox/disconnect.ts'],
  ['/api/dropbox/mcp-enable', '/functions/api/dropbox/mcp-enable.ts'],
  ['/api/google-drive/config', '/functions/api/google-drive/config.ts'],
  ['/api/google-drive/exchange', '/functions/api/google-drive/exchange.ts'],
  ['/api/google-drive/token', '/functions/api/google-drive/token.ts'],
  ['/api/google-drive/disconnect', '/functions/api/google-drive/disconnect.ts'],
  ['/api/google-drive/mcp-enable', '/functions/api/google-drive/mcp-enable.ts'],
  ['/api/onedrive/config', '/functions/api/onedrive/config.ts'],
  ['/api/onedrive/exchange', '/functions/api/onedrive/exchange.ts'],
  ['/api/onedrive/token', '/functions/api/onedrive/token.ts'],
  ['/api/onedrive/disconnect', '/functions/api/onedrive/disconnect.ts'],
  ['/api/onedrive/mcp-enable', '/functions/api/onedrive/mcp-enable.ts'],
  ['/api/sync/daily-events', '/functions/api/sync/daily-events.ts'],
  ['/api/mcp/status', '/functions/api/mcp/status.ts'],
  ['/api/mcp/disable', '/functions/api/mcp/disable.ts'],
  ['/api/mcp/daily-target', '/functions/api/mcp/daily-target.ts'],
  ['/api/mcp/setup/start', '/functions/api/mcp/setup/start.ts'],
  ['/api/mcp/setup/commit', '/functions/api/mcp/setup/commit.ts'],
  ['/api/mcp/tokens', '/functions/api/mcp/tokens/index.ts'],
  ['/api/mcp/oauth/authorize', '/functions/api/mcp/oauth/authorize.ts'],
  ['/api/mcp/oauth/pending', '/functions/api/mcp/oauth/pending.ts'],
  ['/api/mcp/oauth/register', '/functions/api/mcp/oauth/register.ts'],
  ['/api/mcp/oauth/token', '/functions/api/mcp/oauth/token.ts'],
  ['/api/mcp/oauth/revoke', '/functions/api/mcp/oauth/revoke.ts'],
])
const send = async (response, res) => {
  res.statusCode = response.status
  for (const [name, value] of response.headers) if (name !== 'set-cookie') res.setHeader(name, value)
  const cookies = response.headers.getSetCookie()
  const existing = res.getHeader('Set-Cookie')
  if (cookies.length || existing) res.setHeader('Set-Cookie', [...(Array.isArray(existing) ? existing : existing ? [existing] : []), ...cookies])
  res.end(Buffer.from(await response.arrayBuffer()))
}
const handle = async (req, res, next) => {
  const url = new URL(req.url, origin)
  if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/__fixtures/') && url.pathname !== '/mcp') return next()
  // Playwright's API client can reuse an idle socket just as the server closes
  // it during a long UI step. Tell HTTP/1 clients to reconnect on the next call.
  if (req.httpVersionMajor === 1) res.shouldKeepAlive = false
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const request = new Request(url, { method: req.method, headers: Object.entries(req.headers).filter(([name]) => !name.startsWith(':')).flatMap(([name, value]) => Array.isArray(value) ? value.map(item => [name, item]) : value === undefined ? [] : [[name, value]]), ...(chunks.length ? { body: Buffer.concat(chunks), duplex: 'half' } : {}) })
    if (url.pathname === '/__fixtures/new' && req.method === 'POST') {
      const id = randomUUID()
      fixtures.set(id, new SqliteD1())
      if (url.searchParams.has('onedrive')) oneDriveFixtures.add(id)
      if (url.searchParams.has('agents')) agentFixtures.add(id)
      const cloud = url.searchParams.get('cloud')
      if (cloud) {
        if (!liveClouds.has(cloud)) liveClouds.set(cloud, startLiveUpdates(cloud))
        liveClouds.set(id, await liveClouds.get(cloud))
      }
      return send(Response.json({ ok: true }, { headers: { 'Set-Cookie': `e2e_fixture=${id}; Path=/; HttpOnly; SameSite=Lax` } }), res)
    }
    const id = request.headers.get('Cookie')?.match(/(?:^|;\s*)e2e_fixture=([^;]+)/)?.[1]
    let db = fixtures.get(id)
    if (!db) {
      const newId = randomUUID()
      db = new SqliteD1()
      fixtures.set(newId, db)
      res.setHeader('Set-Cookie', `e2e_fixture=${newId}; Path=/; HttpOnly; SameSite=Lax`)
    }
    if (url.pathname === '/__fixtures/snapshot') return send(Response.json({
      profiles: db.all('SELECT profile_id, provider, revoked_at, encrypted_refresh_token FROM mcp_provider_profiles'),
      connections: db.all('SELECT connection_id, revoked_at FROM mcp_connections'),
      connectionMembers: db.all('SELECT connection_id, workspace_key, workspace_label, display_order, profile_id, revoked_at FROM mcp_connection_members'),
      setupTransactions: db.all('SELECT transaction_id, consumed_at, committed_connection_id FROM mcp_setup_transactions'),
      setupTargets: db.all('SELECT transaction_id, workspace_key, workspace_label, display_order, encrypted_refresh_token FROM mcp_setup_targets'),
      tokens: db.all('SELECT token_id, token_hash, revoked_at FROM mcp_personal_tokens'),
      codes: db.all('SELECT used_at FROM mcp_oauth_authorization_codes'),
      grants: db.all('SELECT scopes, access_revoked_at, refresh_used_at FROM mcp_oauth_token_grants'),
    }), res)
    const live = liveClouds.get(id)
    if (url.pathname === '/__fixtures/live' && live) {
      live.down = url.searchParams.has('down')
      if (live.down) for (const socket of live.sockets) socket.destroy()
      return send(Response.json({ ok: true }), res)
    }
    if (url.pathname === '/api/sync/daily-events' && live) {
      if (live.down) return send(Response.json({ code: 'relay_unreachable' }, { status: 503 }), res)
      const answer = await fetchCloud(new URL(url.pathname, live.address), { method: request.method, headers: request.headers, body: Buffer.concat(chunks) })
      // Headers of that local HTTP/1 connection do not belong on this one.
      const headers = new Headers(['Content-Type', 'Retry-After'].flatMap((name) => answer.headers.has(name) ? [[name, answer.headers.get(name)]] : []))
      return send(new Response(answer.status === 204 ? null : await answer.arrayBuffer(), { status: answer.status, headers }), res)
    }
    const env = envFor(db, oneDriveFixtures.has(id), agentFixtures.has(id))
    const inJourney = (work) => journeyCloud.run(live?.cloud, work)
    if (url.pathname === '/mcp') {
      const { default: worker } = await ssr.ssrLoadModule('/mcp/worker.ts')
      return send(await inJourney(() => worker.fetch(request, { ...env, ...(live && !live.down ? { DAILY_EVENTS: live.rooms } : {}) })), res)
    }
    const tokenId = url.pathname.match(/^\/api\/mcp\/tokens\/([^/]+)$/)?.[1]
    const modulePath = tokenId ? '/functions/api/mcp/tokens/[id].ts' : routes.get(url.pathname)
    if (!modulePath) return send(new Response('Unknown fixture API route', { status: 404 }), res)
    const module = await ssr.ssrLoadModule(modulePath)
    const handler = module[`onRequest${req.method[0]}${req.method.slice(1).toLowerCase()}`]
    if (!handler) return send(new Response('Method not allowed', { status: 405 }), res)
    return send(await inJourney(() => handler({ request, env, params: tokenId ? { id: tokenId } : {} })), res)
  } catch (error) {
    console.error(error)
    return send(Response.json({ error: 'Browser fixture handler failed' }, { status: 500 }), res)
  }
}
const callback = createHttpServer((req, res) => {
  res.setHeader('Content-Type', 'text/html')
  res.setHeader('Cache-Control', 'no-store')
  res.end('<!doctype html><html><body><h1>Agent callback received</h1></body></html>')
})
await new Promise(resolve => callback.listen(port + 1, '127.0.0.1', resolve))
const built = await preview({ preview: { host: '127.0.0.1', port, strictPort: true, https: { key: readFileSync(join(certificateDir, 'key.pem')), cert: readFileSync(join(certificateDir, 'cert.pem')) } }, plugins: [{ name: 'actual-pages-fixture', configurePreviewServer(server) { server.middlewares.use(handle) } }] })
built.httpServer.on('upgrade', (req, socket, head) => {
  const live = liveClouds.get(req.headers.cookie?.match(/(?:^|;\s*)e2e_fixture=([^;]+)/)?.[1])
  socket.on('error', () => {})
  if (!live || live.down || !req.url.startsWith('/api/sync/daily-events?')) return socket.destroy()
  const upstream = connectSocket(Number(live.address.port), live.address.hostname, () => {
    const headers = req.rawHeaders.reduce((lines, value, index) => index % 2 ? `${lines}${value}\r\n` : `${lines}${value}: `, '')
    upstream.write(`GET ${req.url} HTTP/1.1\r\n${headers}\r\n`)
    upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  live.sockets.add(socket)
  upstream.on('error', () => socket.destroy()).on('close', () => socket.destroy())
  socket.on('close', () => { live.sockets.delete(socket); upstream.destroy() })
})
// Service workers reject untrusted TLS certificates even when page navigation accepts
// them. Secure loopback HTTP exercises the generated worker without bypassing TLS.
const offline = await preview({ preview: { host: '127.0.0.1', port: port + 2, strictPort: true } })
console.log(`Built browser fixture ready at ${origin}; callback at ${port + 1}; offline at ${port + 2}`)
const stop = async () => {
  callback.close()
  await Promise.all([...new Set(liveClouds.values())].map(async (live) => (await live).runtime.dispose().catch(() => undefined)))
  await Promise.all([built, offline].map(server => new Promise(resolve => server.httpServer.close(resolve))))
  await ssr.close()
  closeTestDatabases()
  rmSync(certificateDir, { recursive: true, force: true })
  process.exit(0)
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
