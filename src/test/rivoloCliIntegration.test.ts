// @vitest-environment node
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { connectRivoloClient } from '../../cli/client'
import type { CredentialStore } from '../../cli/credentials'
import { runCli } from '../../cli/index'
import { EXIT_CODE } from '../../cli/types'
import { McpConnectionRepository } from '../../functions/_lib/mcpConnections'
import { McpPersonalTokenRepository } from '../../functions/_lib/mcpPersonalTokens'
import { ProviderProfileRepository } from '../../functions/_lib/providerProfiles'
import { handleRemoteMcpRequest, type RemoteMcpEnv } from '../../mcp/remoteServer'
import { closeTestDatabases, SqliteD1 } from './helpers/d1'

// Owner: Rivolo CLI end-to-end against the real hosted MCP request handler,
// real SQLite D1 migrations, and real StreamableHTTPClientTransport over local
// loopback HTTP. Only external cloud provider HTTP calls are routed in memory.

const ENCRYPTION_SECRET = 'cli-integration-secret'
const MODIFIED_AT = '2026-10-05T10:00:00.000Z'

const createMemoryStore = (initial: Record<string, string> = {}): CredentialStore & { data: Map<string, string> } => {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    backendName: 'Memory Test Store',
    data,
    async get(endpoint) {
      return data.get(endpoint) ?? null
    },
    async set(endpoint, token) {
      data.set(endpoint, token)
    },
    async delete(endpoint) {
      return data.delete(endpoint)
    },
  }
}

const createProviderRouter = () => {
  const state = {
    personal: [
      '<!-- day:2026-10-05 -->',
      'Oct 5, 2026',
      '-----------',
      '',
      '- [ ] Buy milk #errands @self',
      '',
      '<!-- day:2026-10-04 -->',
      'Oct 4, 2026',
      '-----------',
      '',
      'Personal reflection #roadmap',
    ].join('\n'),
    work: [
      '<!-- day:2026-10-06 -->',
      'Oct 6, 2026',
      '-----------',
      '',
      '- [ ] Ship CLI release #roadmap @alice',
    ].join('\n'),
    dropboxRev: 1,
    dropboxUploads: 0,
    googleUploads: 0,
    simulateDropboxConflictOnce: false,
    simulateDropboxAmbiguousUploadOnce: false,
    workUnavailable: false,
  }

  const dropboxMeta = (content: string, rev: string) => ({
    '.tag': 'file',
    path_display: '/personal.md',
    rev,
    size: Buffer.byteLength(content, 'utf8'),
    server_modified: MODIFIED_AT,
  })

  const googleMeta = () => ({
    id: 'work-file',
    name: 'work.md',
    mimeType: 'text/markdown',
    modifiedTime: MODIFIED_AT,
    version: String(state.googleUploads + 1),
  })

  const providerFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('content.dropboxapi.com/2/files/download')) {
      return new Response(state.personal, {
        status: 200,
        headers: {
          'Dropbox-API-Result': JSON.stringify(dropboxMeta(state.personal, `rev-${state.dropboxRev}`)),
        },
      })
    }
    if (url.includes('content.dropboxapi.com/2/files/upload')) {
      if (state.simulateDropboxAmbiguousUploadOnce) {
        state.simulateDropboxAmbiguousUploadOnce = false
        throw new Error('socket hang up during upload')
      }
      const body = typeof init?.body === 'string' ? init.body : ''
      if (state.simulateDropboxConflictOnce) {
        state.simulateDropboxConflictOnce = false
        // Simulate a concurrent human edit landing before the CLI upload commits.
        state.personal = state.personal.replace(
          '- [ ] Buy milk #errands @self',
          '- [ ] Buy milk #errands @self\n- Concurrent human note',
        )
        state.dropboxRev += 1
        return new Response(
          JSON.stringify({
            error_summary: 'path/conflict/file/...',
            error: { '.tag': 'path', reason: { '.tag': 'conflict' } },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        )
      }
      state.personal = body
      state.dropboxRev += 1
      state.dropboxUploads += 1
      return new Response(JSON.stringify(dropboxMeta(body, `rev-${state.dropboxRev}`)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('googleapis.com/drive/v3/files/work-file') && url.includes('alt=media')) {
      if (state.workUnavailable) {
        return new Response(JSON.stringify({ error: { message: 'Temporary outage' } }), { status: 503 })
      }
      return new Response(state.work, { status: 200 })
    }
    if (url.includes('googleapis.com/drive/v3/files/work-file')) {
      if (state.workUnavailable) {
        return new Response(JSON.stringify({ error: { message: 'Temporary outage' } }), { status: 503 })
      }
      return new Response(JSON.stringify(googleMeta()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.includes('googleapis.com/upload/drive/v3/files/work-file')) {
      const body = typeof init?.body === 'string' ? init.body : ''
      state.work = body
      state.googleUploads += 1
      return new Response(JSON.stringify(googleMeta()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    throw new Error(`Unexpected provider request: ${url}`)
  }

  return { state, providerFetch }
}

const activeServers: Server[] = []

const startLocalWorker = async (
  env: RemoteMcpEnv,
  providerFetch: typeof fetch,
  options: {
    onBeforeResponse?: (reqBody: string) => 'drop-after-apply' | '503-before-apply' | '401-before-apply' | undefined
  } = {},
) => {
  const server = createServer(async (req, res) => {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${req.url ?? '/'}`
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')

    const hookAction = req.method === 'POST' ? options.onBeforeResponse?.(rawBody) : undefined
    if (hookAction === '503-before-apply') {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Unavailable' }))
      return
    }
    if (hookAction === '401-before-apply') {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }

    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value)
      else if (Array.isArray(value)) headers.set(key, value.join(', '))
    }
    const request = new Request(url, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
    })

    const response = await handleRemoteMcpRequest(request, env, {
      fetch: providerFetch,
      refreshDropbox: async () => ({ access_token: 'dbx-access', expires_in: 3600 }),
      refreshGoogle: async () => ({ access_token: 'g-access', expires_in: 3600 }),
    })

    if (hookAction === 'drop-after-apply') {
      // The Worker already committed the write; drop the HTTP response to simulate a lost reply.
      res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Connection lost' }))
      return
    }

    res.statusCode = response.status
    response.headers.forEach((value, key) => {
      res.setHeader(key, value)
    })
    const buf = Buffer.from(await response.arrayBuffer())
    res.end(buf)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  activeServers.push(server)
  const port = (server.address() as { port: number }).port
  return `http://127.0.0.1:${port}/mcp`
}

const invoke = async (
  argv: string[],
  options: {
    endpoint: string
    env?: NodeJS.ProcessEnv
    store?: CredentialStore
    stdinText?: string
    promptText?: string
    isInteractive?: boolean
    now?: () => Date
  },
) => {
  let stdout = ''
  let stderr = ''
  const exitCode = await runCli(argv, {
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
    context: {
      env: { RIVOLO_MCP_URL: options.endpoint, ...(options.env ?? {}) },
      store: options.store ?? createMemoryStore(),
      isInteractive: options.isInteractive ?? false,
      promptToken: async () => options.promptText ?? '',
      readStdin: async () => options.stdinText ?? '',
      now: options.now,
      retryDelayMs: 0,
      connect: (connectOpts) => connectRivoloClient(connectOpts),
    },
  })
  return { exitCode, stdout, stderr }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  closeTestDatabases()
})

describe('Rivolo CLI integration against hosted MCP Worker', () => {
  it('validates login before replacing credentials, runs reads across time zones, handles partial outages, and reconciles concurrent writes', async () => {
    const db = new SqliteD1()
    const env: RemoteMcpEnv = {
      MCP_DB: db as unknown as D1Database,
      MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: ENCRYPTION_SECRET,
      DROPBOX_CLIENT_ID: 'dropbox-client',
      GOOGLE_CLIENT_ID: 'google-client',
      GOOGLE_CLIENT_SECRET: 'google-secret',
    }
    const { state, providerFetch } = createProviderRouter()
    const profiles = new ProviderProfileRepository(env.MCP_DB, ENCRYPTION_SECRET)
    const connections = new McpConnectionRepository(env.MCP_DB)
    const tokens = new McpPersonalTokenRepository(env.MCP_DB)

    const workProfile = await profiles.createOrUpdate({
      provider: 'google-drive',
      providerAccountId: 'google:work',
      providerEmail: 'work@rivolo.test',
      target: { fileId: 'work-file', folderId: 'work-parent', fileName: 'work.md' },
      timeZone: 'Pacific/Kiritimati',
      refreshToken: 'g-refresh',
    })
    const personalProfile = await profiles.createOrUpdate({
      provider: 'dropbox',
      providerAccountId: 'dbid:personal',
      providerEmail: 'personal@rivolo.test',
      target: { path: '/personal.md' },
      timeZone: 'America/Los_Angeles',
      refreshToken: 'dbx-refresh',
    })
    const connection = await connections.createConnection([
      { workspaceKey: 'work', workspaceLabel: 'Work Notes', displayOrder: 0, profileId: workProfile.profileId },
      { workspaceKey: 'personal', workspaceLabel: 'Personal Journal', displayOrder: 1, profileId: personalProfile.profileId },
    ])
    const { token } = await tokens.createForConnection(connection.connectionId, 'CLI Combined')

    let dropNextWriteCount = 0
    const endpoint = await startLocalWorker(env, providerFetch, {
      onBeforeResponse: (rawBody) => {
        if (dropNextWriteCount > 0 && rawBody.includes('"add_to_day"')) {
          dropNextWriteCount -= 1
          return 'drop-after-apply'
        }
        return undefined
      },
    })

    const store = createMemoryStore({ [endpoint]: token })

    // 1. Login with an invalid token fails with exit 3 and keeps the existing working token intact.
    const badLogin = await invoke(['login', '--stdin', '--json'], {
      endpoint,
      store,
      stdinText: 'rvl_bad_token_1234567890\n',
    })
    expect(badLogin.exitCode).toBe(EXIT_CODE.AUTH)
    expect(store.data.get(endpoint)).toBe(token)
    expect(badLogin.stderr).not.toContain('rvl_bad_token_1234567890')

    // 2. auth status succeeds using stored token and never prints the token value.
    const status = await invoke(['auth', 'status', '--json'], { endpoint, store })
    expect(status.exitCode).toBe(EXIT_CODE.OK)
    const statusJson = JSON.parse(status.stdout)
    expect(statusJson.authenticated).toBe(true)
    expect(statusJson.tokenSource).toBe('store')
    expect(statusJson.workspaces.map((w: { workspace: string }) => w.workspace)).toEqual(['work', 'personal'])
    expect(status.stdout + status.stderr).not.toContain(token)

    // 3. `today` resolves different calendar dates at the same UTC instant across notebook time zones.
    // 2026-10-05T11:30:00Z is 2026-10-06 in Pacific/Kiritimati (UTC+14) and 2026-10-05 in America/Los_Angeles (UTC-7).
    const midnightInstant = () => new Date('2026-10-05T11:30:00Z')
    const workToday = await invoke(['today', '--workspace', 'work', '--json'], {
      endpoint,
      store,
      now: midnightInstant,
    })
    expect(workToday.exitCode).toBe(EXIT_CODE.OK)
    expect(JSON.parse(workToday.stdout)).toMatchObject({
      day_id: '2026-10-06',
      time_zone: 'Pacific/Kiritimati',
      workspace: 'work',
      found: true,
    })

    const personalToday = await invoke(['today', '--workspace', 'personal'], {
      endpoint,
      store,
      now: midnightInstant,
    })
    expect(personalToday.exitCode).toBe(EXIT_CODE.OK)
    expect(personalToday.stdout).toContain('- [ ] Buy milk #errands @self')

    // 4. Ambiguous single-day read fails with exit 2 and lists available keys.
    const ambiguousDay = await invoke(['day', '2026-10-05', '--json'], { endpoint, store })
    expect(ambiguousDay.exitCode).toBe(EXIT_CODE.USAGE)
    const ambiguousErr = JSON.parse(ambiguousDay.stderr)
    expect(ambiguousErr.error.details.available_workspaces).toEqual(['work', 'personal'])

    // 5. Combined search handles partial provider outage gracefully.
    state.workUnavailable = true
    const partialSearch = await invoke(['search', 'roadmap', '--workspace', 'all', '--json'], {
      endpoint,
      store,
    })
    expect(partialSearch.exitCode).toBe(EXIT_CODE.OK)
    const partialJson = JSON.parse(partialSearch.stdout)
    expect(partialJson.count).toBe(1)
    expect(partialJson.results[0].workspace).toBe('personal')
    expect(partialJson.unavailable_workspaces).toHaveLength(1)
    expect(partialJson.unavailable_workspaces[0].workspace).toBe('work')
    state.workUnavailable = false

    // 6. Simultaneous human edit conflict on Dropbox reconciles cleanly so both edits survive.
    state.simulateDropboxConflictOnce = true
    const concurrentAdd = await invoke(
      ['add', '- CLI concurrent note', '--workspace', 'personal', '--day', '2026-10-05', '--json'],
      { endpoint, store },
    )
    expect(concurrentAdd.exitCode).toBe(EXIT_CODE.OK)
    expect(state.personal).toContain('- Concurrent human note')
    expect(state.personal).toContain('- CLI concurrent note')
    expect(state.work).not.toContain('- CLI concurrent note')

    // 7. Lost response after Worker commit: auto-retry replays same operation_id so note appears ONCE.
    dropNextWriteCount = 1
    const autoRetryAdd = await invoke(
      ['add', '--stdin', '--workspace', 'work', '--json'],
      {
        endpoint,
        store,
        stdinText: '- Saved once across dropped response',
        now: midnightInstant,
      },
    )
    expect(autoRetryAdd.exitCode).toBe(EXIT_CODE.OK)
    expect(state.work.match(/Saved once across dropped response/g)?.length).toBe(1)

    // 8. Persistent transport drop after commit exits 6 (uncertain_write) with operation_id for safe manual replay.
    dropNextWriteCount = 2
    const uncertain = await invoke(
      ['add', '- Manual replay note', '--workspace', 'work', '--day', '2026-10-06', '--json'],
      { endpoint, store },
    )
    expect(uncertain.exitCode).toBe(EXIT_CODE.UNCERTAIN_WRITE)
    const uncertainErr = JSON.parse(uncertain.stderr)
    expect(uncertainErr.error.code).toBe('uncertain_write')
    const replayOpId = uncertainErr.error.details.operation_id as string
    expect(replayOpId).toBeTruthy()
    expect(uncertainErr.error.details.workspace).toBe('work')
    expect(uncertainErr.error.details.day_id).toBe('2026-10-06')
    expect(uncertainErr.error.details.endpoint).toBe(endpoint)
    expect(uncertainErr.error.hint).toContain(`--url ${endpoint}`)

    const replayed = await invoke(
      [
        'add',
        '- Manual replay note',
        '--workspace',
        'work',
        '--day',
        '2026-10-06',
        '--operation-id',
        replayOpId,
        '--json',
      ],
      { endpoint, store },
    )
    expect(replayed.exitCode).toBe(EXIT_CODE.OK)
    expect(state.work.match(/Manual replay note/g)?.length).toBe(1)

    // 9. Revoking the Rivolo token causes exit 3 (auth_invalid).
    const listedTokens = await tokens.listForConnection(connection.connectionId)
    await tokens.revokeForConnection(connection.connectionId, listedTokens[0].tokenId)
    const revoked = await invoke(['workspaces', '--json'], { endpoint, store })
    expect(revoked.exitCode).toBe(EXIT_CODE.AUTH)
    expect(JSON.parse(revoked.stderr).error.code).toBe('auth_invalid')
  })

  it('distinguishes provider reconnect errors (exit 5) from invalid Rivolo tokens (exit 3) on OneDrive', async () => {
    const db = new SqliteD1()
    const env: RemoteMcpEnv = {
      MCP_DB: db as unknown as D1Database,
      MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: ENCRYPTION_SECRET,
      DROPBOX_CLIENT_ID: 'dropbox-client',
      GOOGLE_CLIENT_ID: 'google-client',
      GOOGLE_CLIENT_SECRET: 'google-secret',
    }
    const { providerFetch } = createProviderRouter()
    const profiles = new ProviderProfileRepository(env.MCP_DB, ENCRYPTION_SECRET)
    const connections = new McpConnectionRepository(env.MCP_DB)
    const tokens = new McpPersonalTokenRepository(env.MCP_DB)

    const oneDriveProfile = await profiles.createOrUpdate({
      provider: 'onedrive',
      providerAccountId: 'od:work',
      providerEmail: 'od@rivolo.test',
      target: { folder: '/drives/b!d/items/folder', folderName: 'Rivolo' },
      timeZone: 'Europe/Rome',
      refreshToken: 'od-refresh',
    })
    const connection = await connections.createConnection([
      { workspaceKey: 'onedrive', workspaceLabel: 'OneDrive Notes', displayOrder: 0, profileId: oneDriveProfile.profileId },
    ])
    const { token } = await tokens.createForConnection(connection.connectionId, 'OneDrive CLI')
    const endpoint = await startLocalWorker(env, providerFetch)

    // Token is valid (workspaces succeeds), while OneDrive provider access is unavailable/needs reconnect.
    const wsRes = await invoke(['workspaces', '--json'], {
      endpoint,
      env: { RIVOLO_TOKEN: token },
    })
    expect(wsRes.exitCode).toBe(EXIT_CODE.OK)
    expect(JSON.parse(wsRes.stdout).workspaces[0]).toMatchObject({
      workspace: 'onedrive',
      provider: 'onedrive',
      time_zone: 'Europe/Rome',
    })

    const dayRes = await invoke(['day', '2026-10-05', '--workspace', 'onedrive', '--json'], {
      endpoint,
      env: { RIVOLO_TOKEN: token },
    })
    expect(dayRes.exitCode).toBe(EXIT_CODE.TOOL)
    expect(JSON.parse(dayRes.stderr).error.code).toBe('provider_reconnect')
  })

  it('supports legacy single-profile tokens, rejects explicit --workspace, and resolves today in the notebook time zone', async () => {
    const db = new SqliteD1()
    const env: RemoteMcpEnv = {
      MCP_DB: db as unknown as D1Database,
      MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: ENCRYPTION_SECRET,
      DROPBOX_CLIENT_ID: 'dropbox-client',
      GOOGLE_CLIENT_ID: 'google-client',
      GOOGLE_CLIENT_SECRET: 'google-secret',
    }
    const { state, providerFetch } = createProviderRouter()
    const profiles = new ProviderProfileRepository(env.MCP_DB, ENCRYPTION_SECRET)
    const tokens = new McpPersonalTokenRepository(env.MCP_DB)

    const legacyProfile = await profiles.createOrUpdate({
      provider: 'dropbox',
      providerAccountId: 'dbid:legacy',
      providerEmail: 'legacy@rivolo.test',
      target: { path: '/personal.md' },
      timeZone: 'Europe/Rome',
      refreshToken: 'dbx-refresh',
    })
    const { token } = await tokens.create(legacyProfile.profileId, 'Legacy CLI')
    const endpoint = await startLocalWorker(env, providerFetch)

    // 2026-10-04T22:30:00Z is still Oct 4 in UTC but already Oct 5 in Europe/Rome.
    const lateEvening = () => new Date('2026-10-04T22:30:00Z')
    const todayRes = await invoke(['today', '--json'], {
      endpoint,
      env: { RIVOLO_TOKEN: token },
      now: lateEvening,
    })
    expect(todayRes.exitCode).toBe(EXIT_CODE.OK)
    expect(JSON.parse(todayRes.stdout)).toMatchObject({
      day_id: '2026-10-05',
      time_zone: 'Europe/Rome',
      found: true,
    })
    expect(JSON.parse(todayRes.stdout).day.content_md).toContain('Buy milk')

    const explicitWsRes = await invoke(['day', '2026-10-05', '--workspace', 'personal', '--json'], {
      endpoint,
      env: { RIVOLO_TOKEN: token },
    })
    expect(explicitWsRes.exitCode).toBe(EXIT_CODE.USAGE)

    const dayRes = await invoke(['day', '2026-10-05'], {
      endpoint,
      env: { RIVOLO_TOKEN: token },
    })
    expect(dayRes.exitCode).toBe(EXIT_CODE.OK)
    expect(dayRes.stdout).toContain('Buy milk')

    const addRes = await invoke(['add', '- Legacy undated note', '--json'], {
      endpoint,
      env: { RIVOLO_TOKEN: token },
      now: lateEvening,
    })
    expect(addRes.exitCode).toBe(EXIT_CODE.OK)
    expect(JSON.parse(addRes.stdout).day_id).toBe('2026-10-05')
    expect(state.personal).toContain('- Legacy undated note')
  })

  it('reports offline transport errors with exit 4', async () => {
    const res = await invoke(['workspaces', '--json'], {
      endpoint: 'http://127.0.0.1:1/mcp',
      env: { RIVOLO_TOKEN: 'rvl_offline_token_1234567890' },
    })
    expect(res.exitCode).toBe(EXIT_CODE.TRANSPORT)
    expect(JSON.parse(res.stderr).error.code).toBe('transport')
    expect(res.stderr).not.toContain('rvl_offline_token_1234567890')
  })

  it('maps pending/ambiguous Worker writes and auth-failing retries to exit 6 with recovery details and overridden endpoint', async () => {
    const db = new SqliteD1()
    const env: RemoteMcpEnv = {
      MCP_DB: db as unknown as D1Database,
      MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: ENCRYPTION_SECRET,
      DROPBOX_CLIENT_ID: 'dropbox-client',
      GOOGLE_CLIENT_ID: 'google-client',
      GOOGLE_CLIENT_SECRET: 'google-secret',
    }
    const { state, providerFetch } = createProviderRouter()
    const profiles = new ProviderProfileRepository(env.MCP_DB, ENCRYPTION_SECRET)
    const connections = new McpConnectionRepository(env.MCP_DB)
    const tokens = new McpPersonalTokenRepository(env.MCP_DB)

    const personalProfile = await profiles.createOrUpdate({
      provider: 'dropbox',
      providerAccountId: 'dbid:pending',
      providerEmail: 'pending@rivolo.test',
      target: { path: '/personal.md' },
      timeZone: 'Europe/Rome',
      refreshToken: 'dbx-refresh',
    })
    const connection = await connections.createConnection([
      { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0, profileId: personalProfile.profileId },
    ])
    const { token } = await tokens.createForConnection(connection.connectionId, 'Pending CLI')

    let failRetryWith401 = false
    let dropFirstWriteFor401Test = false
    const endpoint = await startLocalWorker(env, providerFetch, {
      onBeforeResponse: (rawBody) => {
        if (dropFirstWriteFor401Test && rawBody.includes('"add_to_day"')) {
          dropFirstWriteFor401Test = false
          failRetryWith401 = true
          return 'drop-after-apply'
        }
        if (failRetryWith401 && rawBody.includes('"initialize"')) {
          failRetryWith401 = false
          return '401-before-apply'
        }
        return undefined
      },
    })

    // S1: Ambiguous provider upload leaves the operation pending on the Worker.
    state.simulateDropboxAmbiguousUploadOnce = true
    const pendingRes = await invoke(
      ['add', '- Ambiguous upload note', '--workspace', 'personal', '--day', '2026-10-05', '--json'],
      { endpoint, env: { RIVOLO_TOKEN: token } },
    )
    expect(pendingRes.exitCode).toBe(EXIT_CODE.UNCERTAIN_WRITE)
    const pendingErr = JSON.parse(pendingRes.stderr)
    expect(pendingErr.error.code).toBe('uncertain_write')
    const pendingOpId = pendingErr.error.details.operation_id as string
    expect(pendingOpId).toMatch(/^rvl-cli-/)
    expect(pendingErr.error.details.workspace).toBe('personal')
    expect(pendingErr.error.details.day_id).toBe('2026-10-05')
    expect(pendingErr.error.details.endpoint).toBe(endpoint)
    expect(pendingErr.error.hint).toContain(`--url ${endpoint}`)

    // Replaying while still pending also returns exit 6 and preserves the operation_id.
    const stillPendingRes = await invoke(
      [
        'add',
        '- Ambiguous upload note',
        '--workspace',
        'personal',
        '--day',
        '2026-10-05',
        '--operation-id',
        pendingOpId,
        '--json',
      ],
      { endpoint, env: { RIVOLO_TOKEN: token } },
    )
    expect(stillPendingRes.exitCode).toBe(EXIT_CODE.UNCERTAIN_WRITE)
    expect(JSON.parse(stillPendingRes.stderr).error.details.operation_id).toBe(pendingOpId)

    // S2 + S3: Lost first response followed by an auth (401) failure on retry still preserves exit 6 recovery details.
    dropFirstWriteFor401Test = true
    const retryAuthFail = await invoke(
      ['add', '- Retry auth fail note', '--workspace', 'personal', '--day', '2026-10-05', '--json'],
      { endpoint, env: { RIVOLO_TOKEN: token } },
    )
    expect(retryAuthFail.exitCode).toBe(EXIT_CODE.UNCERTAIN_WRITE)
    const retryAuthErr = JSON.parse(retryAuthFail.stderr)
    expect(retryAuthErr.error.code).toBe('uncertain_write')
    expect(retryAuthErr.error.details.operation_id).toMatch(/^rvl-cli-/)
    expect(retryAuthErr.error.details.endpoint).toBe(endpoint)
    expect(retryAuthErr.error.hint).toContain(`--url ${endpoint}`)
  })
})
