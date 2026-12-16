// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMcpProfileSessionCookie, createMcpSetupCookie, mcpConnectionRepository, mcpProfileRepository, mcpSetupTransactionRepository } from '../../functions/_lib/mcpAgentAccess'
import { McpOAuthRepository } from '../../functions/_lib/mcpOAuth'
import { McpPersonalTokenRepository } from '../../functions/_lib/mcpPersonalTokens'
import type { ProviderProfileInput } from '../../functions/_lib/providerProfiles'
import { oneDriveCookieConfig } from '../../functions/_lib/oneDriveOAuth'
import { createTokenCookieHeader, readStoredToken } from '../../functions/_lib/tokenCookie'
import { onRequestPost as enable } from '../../functions/api/onedrive/mcp-enable'
import { onRequestPost as commitSetup } from '../../functions/api/mcp/setup/commit'
import { onRequestPost as moveToDaily } from '../../functions/api/mcp/daily-target'
import { handleRemoteMcpRequest, type RemoteMcpEnv } from '../../mcp/remoteServer'
import { decodeNotebookDay, encodeNotebookDay } from '../lib/notebookDays'
import { readNotebookAttribution, writeNotebookAttribution } from '../lib/oneDriveBlame'
import { closeTestDatabases, SqliteD1 } from './helpers/d1'
import { createGraphServer } from './helpers/graphServer'

// Owner: Agent access to a OneDrive notebook on the server. Failures here give
// an agent a folder nobody chose, lose or repeat text someone wrote, or leave
// an agent writing after its access ended. Only HTTP is simulated; profiles,
// tokens and write records use the real D1 schema.
const RESOURCE = 'https://mcp.rivolo.app/mcp'
const DAY = '2026-07-16'
const ITEM = `/drives/drive/items/file-${DAY}`
const doc = (contentMd: string) => encodeNotebookDay({ dayId: DAY, humanTitle: 'Jul 16, 2026', contentMd })

const createEnv = (db: SqliteD1) => ({
  MCP_DB: db as unknown as D1Database,
  MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: 'profile-secret',
  MCP_PROFILE_SESSION_ENCRYPTION_KEY: 'session-secret',
  MCP_ALLOWED_ORIGINS: 'https://rivolo.app',
  MCP_RESOURCE_URL: RESOURCE,
  DROPBOX_CLIENT_ID: 'dropbox-client', DROPBOX_TOKEN_ENCRYPTION_KEY: 'dropbox-cookie',
  GOOGLE_CLIENT_ID: 'google-client', GOOGLE_CLIENT_SECRET: 'google-secret', GOOGLE_TOKEN_ENCRYPTION_KEY: 'google-cookie',
  ONEDRIVE_CLIENT_ID: 'onedrive-client', ONEDRIVE_CLIENT_SECRET: 'onedrive-secret', ONEDRIVE_TOKEN_ENCRYPTION_KEY: 'onedrive-cookie',
  ONEDRIVE_ALLOWED_ORIGINS: 'https://rivolo.app', ONEDRIVE_AGENT_ACCESS: 'true',
})

let db: SqliteD1
let env: ReturnType<typeof createEnv>
let graph: ReturnType<typeof createGraphServer>
// The Worker remembers checked drives per account, so each test is another one.
let account = 0
beforeEach(() => {
  db = new SqliteD1()
  env = createEnv(db)
  graph = createGraphServer()
  account += 1
})
afterEach(() => {
  closeTestDatabases()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const profiles = () => mcpProfileRepository(env)
const oneDriveInput = (change: Partial<ProviderProfileInput> = {}) => ({
  provider: 'onedrive', providerAccountId: `ms-${account}`, providerName: 'Ari',
  target: { folder: graph.folder, folderName: 'Rivolo' }, timeZone: 'UTC', refreshToken: 'stored-refresh', ...change,
}) as ProviderProfileInput
const dropboxInput = { provider: 'dropbox', providerAccountId: 'dbid:1', target: { path: '/Home.md' }, timeZone: 'UTC', refreshToken: 'dbx' } as const

describe('enabling', () => {
  // Microsoft's token endpoint in front of the simulated Graph.
  const microsoft = (signedIn = 'alice') => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
      String(url) === 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
        ? Response.json({ access_token: `token-${signedIn}`, expires_in: 3600, refresh_token: 'rotated-refresh' })
        : graph.fetch(url as string, init))
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }
  const request = async (body: object, cookies: string[] = []) => {
    const url = 'https://rivolo.app/api/onedrive/mcp-enable'
    const signIn = await createTokenCookieHeader(new Request(url), oneDriveCookieConfig(env), 'browser-refresh')
    return enable({ env, request: new Request(url, {
      method: 'POST', body: JSON.stringify({ timeZone: 'Europe/Rome', accountId: 'alice', target: { folder: graph.folder }, ...body }),
      headers: { Origin: 'https://rivolo.app', 'X-Requested-With': 'XmlHttpRequest', Cookie: [signIn, ...cookies].map((cookie) => cookie.split(';')[0]).join('; ') },
    }) } as never) as Promise<Response>
  }
  // What the browser holds after the response: losing a rotated token here
  // would sign the notebook's own sync out.
  const browserToken = (response: Response) => readStoredToken(new Request('https://rivolo.app/api/onedrive/token', {
    headers: { Cookie: response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ') },
  }), oneDriveCookieConfig(env))
  const count = (table: string) => db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)!.count
  const profileCount = () => count('mcp_provider_profiles')
  const begin = async (...keys: string[]) => {
    const started = await mcpSetupTransactionRepository(env).start(keys.map((workspaceKey) => ({ workspaceKey, workspaceLabel: workspaceKey })))
    const cookie = await createMcpSetupCookie(new Request('https://rivolo.app/api'), env, started.transactionId, started.browserToken)
    return { ...started,
      stage: (workspaceKey: string, body: object = {}) => request({ setupTransactionId: started.transactionId, workspaceKey, ...body }, [cookie]),
      commit: () => commitSetup({ env, request: new Request('https://rivolo.app/api/mcp/setup/commit', {
        method: 'POST', body: JSON.stringify({ transactionId: started.transactionId }),
        headers: { Origin: 'https://rivolo.app', 'X-Requested-With': 'XmlHttpRequest', Cookie: cookie.split(';')[0] },
      }) } as never) as Promise<Response>,
    }
  }

  it('binds one profile to the folder Microsoft names, with its own copy of the sign-in', async () => {
    microsoft()
    // Graph spells the drive its own way.
    graph.items.set('/drives/DRIVE/items/notebook', graph.items.get(graph.folder)!)
    const response = await request({ target: { folder: '/drives/DRIVE/items/notebook' } })
    const { profile } = await response.json() as { profile: { profileId: string } }
    expect(profile).toMatchObject({ provider: 'onedrive', providerAccountId: 'alice', providerName: 'Alice', providerEmail: 'alice@example.com',
      timeZone: 'Europe/Rome', dailyFolderId: graph.folder, target: { folder: graph.folder, folderName: 'Rivolo' } })
    expect(JSON.stringify(profile)).not.toContain('refresh')
    expect(await profiles().decryptCredential(profile.profileId)).toBe('rotated-refresh')
    expect(await browserToken(response)).toBe('rotated-refresh')
    // The same notebook again keeps its agents.
    const again = await (await request({})).json() as { profile: { profileId: string } }
    expect(again.profile.profileId).toBe(profile.profileId)
    expect(profileCount()).toBe(1)
  })

  it('refuses a folder it cannot verify and still keeps the browser signed in', async () => {
    microsoft()
    graph.addDay(DAY, doc('A file'))
    graph.items.set('/drives/drive/items/alias', { ...graph.items.get(graph.folder)! })
    graph.addFolder('private', 'Private', 'root')
    graph.deny('alice', '/drives/drive/items/private')
    for (const folder of ['/drives/drive/items/alias', '/drives/drive/items/gone', '/drives/drive/items/private', ITEM]) {
      const response = await request({ target: { folder } })
      expect([folder, response.status]).toEqual([folder, 409])
      expect(await browserToken(response)).toBe('rotated-refresh')
    }
    expect(profileCount()).toBe(0)
  })

  it('contacts nobody for a path or link, or while the deployment keeps OneDrive access off', async () => {
    const fetchMock = microsoft()
    expect((await request({ target: { folder: '/Rivolo' } })).status).toBe(400)
    expect((await request({ target: { folder: 'https://1drv.ms/f/link' } })).status).toBe(400)
    env.ONEDRIVE_AGENT_ACCESS = ''
    expect((await request({})).status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(profileCount()).toBe(0)
  })

  // Both accounts can open the shared folder, so only the account check tells
  // them apart: the agent would otherwise write as the wrong person.
  it.each(['alone', 'with other workspaces'])('refuses a sign-in of another account than the workspace uses, %s', async (how) => {
    graph.signIn('other', 'bob', 'Bob')
    microsoft('bob')
    const setup = await begin('team')
    const send = (body: object) => how === 'alone' ? request(body) : setup.stage('team', body)
    const refused = await send({})
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: 'AUTH_RECONNECT', message: expect.stringContaining('different account') })
    expect(await browserToken(refused)).toBe('rotated-refresh')
    expect(refused.headers.getSetCookie()).toHaveLength(1)
    const fetchMock = microsoft('bob')
    for (const accountId of [undefined, null, '', ' ', 7]) expect((await send({ accountId })).status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
    expect([profileCount(), count('mcp_setup_targets')]).toEqual([0, 0])

    // Bob's own workspace gets the same folder, as Bob.
    const accepted = await (await send({ accountId: 'bob' })).json() as { profile?: object; target?: object }
    expect(accepted.profile ?? accepted.target).toMatchObject({ providerAccountId: 'bob', providerName: 'Bob', target: { folder: graph.folder } })
  })

  it('finishes no new OneDrive setup once the deployment turns access off, and keeps what was granted', async () => {
    microsoft()
    const repository = mcpSetupTransactionRepository(env)
    const finished = await begin('team')
    await finished.stage('team')
    const granted = await (await finished.commit()).json() as { connectionId: string }
    const waiting = await begin('home', 'studio')
    await repository.stageTarget({ ...waiting, workspaceKey: 'home', input: dropboxInput })
    await waiting.stage('studio')
    const before = [count('mcp_connections'), profileCount()]

    env.ONEDRIVE_AGENT_ACCESS = ''
    const refused = await waiting.commit()
    expect([refused.status, await refused.json()]).toEqual([503, expect.objectContaining({ code: 'NOT_CONFIGURED' })])
    expect([count('mcp_connections'), profileCount()]).toEqual(before)
    // A repeated request for the finished setup gets its answer again.
    const replay = await finished.commit()
    expect([replay.status, await replay.json()]).toEqual([200, expect.objectContaining({ connectionId: granted.connectionId })])
    expect((await mcpConnectionRepository(env).getActive(granted.connectionId))?.members).toHaveLength(1)
    const other = await begin('home')
    await repository.stageTarget({ ...other, workspaceKey: 'home', input: dropboxInput })
    expect((await other.commit()).status).toBe(200)

    env.ONEDRIVE_AGENT_ACCESS = 'true'
    expect((await waiting.commit()).status).toBe(200)
  })

  it('joins a second workspace only when it was selected, and never twice for one shared folder', async () => {
    microsoft()
    const setup = mcpSetupTransactionRepository(env)
    const first = await begin('home', 'team')
    await setup.stageTarget({ ...first, workspaceKey: 'home', input: dropboxInput })
    expect((await first.stage('other')).status).toBe(400)
    expect((await first.stage('team')).status).toBe(200)
    const { connection } = await setup.commit({ ...first, allowOneDrive: true })
    expect(connection.members.map(({ workspaceKey, profile }) => [workspaceKey, profile.provider])).toEqual([['home', 'dropbox'], ['team', 'onedrive']])

    // A colleague's account opens the same shared folder.
    const second = await begin('mine', 'theirs')
    await setup.stageTarget({ ...second, workspaceKey: 'mine', input: oneDriveInput({ providerAccountId: 'bob' }) })
    const duplicate = await second.stage('theirs')
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ code: 'DUPLICATE_TARGET' })
  })

  it('moves a workspace to another account without leaving the old one connected', async () => {
    const setup = mcpSetupTransactionRepository(env)
    const join = async (providerAccountId: string, existingConnectionId?: string) => {
      const started = await setup.start([{ workspaceKey: 'team', workspaceLabel: 'Team' }])
      await setup.stageTarget({ ...started, workspaceKey: 'team', input: oneDriveInput({ providerAccountId }) })
      return (await setup.commit({ ...started, existingConnectionId, allowOneDrive: true })).connection
    }
    const before = await join('alice')
    const after = await join('bob', before.connectionId)
    expect(after.members[0].profile.providerAccountId).toBe('bob')
    expect((await profiles().getMetadata(before.members[0].profile.profileId))?.revokedAt).not.toBeNull()
    expect(await mcpConnectionRepository(env).getActive(before.connectionId)).toBeNull()
  })

  it('does not let the daily upgrade move a OneDrive profile', async () => {
    const profile = await profiles().createOrUpdate(oneDriveInput())
    const cookie = await createMcpProfileSessionCookie(new Request('https://rivolo.app/api/mcp'), env, profile.profileId)
    const response = await moveToDaily({ env, request: new Request('https://rivolo.app/api/mcp/daily-target', {
      method: 'POST', body: JSON.stringify({ provider: 'onedrive', folder: 'other-folder' }),
      headers: { Origin: 'https://rivolo.app', 'X-Requested-With': 'XmlHttpRequest', Cookie: cookie.split(';')[0] },
    }) } as never) as Response
    expect(response.status).toBe(403)
    expect((await profiles().getMetadata(profile.profileId))?.dailyFolderId).toBe(graph.folder)
  })
})

describe('agent tools', () => {
  const events: { room: string; event: Record<string, unknown> }[] = []
  let relayDown = false
  const relay = {
    idFromName: (name: string) => name,
    get: (room: string) => ({ fetch: async (_url: string, init: RequestInit) => {
      if (relayDown) throw new Error('relay down')
      events.push({ room, event: JSON.parse(String(init.body)) as Record<string, unknown> })
      return new Response(null, { status: 204 })
    } }),
  } as unknown as DurableObjectNamespace
  const refreshOneDrive = vi.fn()
  const providerFetch = vi.fn<typeof fetch>()
  beforeEach(() => {
    events.length = 0
    relayDown = false
    let rotations = 0
    refreshOneDrive.mockReset().mockImplementation(async () => ({ access_token: 'token-alice', expires_in: 3600, refresh_token: `rotated-${++rotations}` }))
    providerFetch.mockReset().mockImplementation((url, init) => graph.fetch(url as string, init))
  })

  const call = async (token: string, name: string, args: Record<string, unknown>, change: Partial<RemoteMcpEnv> = {}) => {
    const response = await handleRemoteMcpRequest(new Request(RESOURCE, {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), { ...env, DAILY_EVENTS: relay, ...change }, {
      fetch: providerFetch, refreshOneDrive,
      refreshDropbox: async () => ({ access_token: 'dropbox', expires_in: 3600 }),
    })
    const { result } = await response.json() as { result?: { isError?: boolean; content: { text: string }[] } }
    const text = result?.content[0].text ?? ''
    return { status: response.status, failed: Boolean(result?.isError), text, data: text.startsWith('{') ? JSON.parse(text) as Record<string, unknown> : null }
  }
  const append = (token: string, content_md: string, operation_id: string, more: object = {}, change: Partial<RemoteMcpEnv> = {}) =>
    call(token, 'add_to_day', { day_id: DAY, content_md, operation_id, ...more }, change)
  const signIn = async (change: Partial<ProviderProfileInput> = {}) => {
    const profile = await profiles().createOrUpdate(oneDriveInput(change))
    const personal = await new McpPersonalTokenRepository(env.MCP_DB).create(profile.profileId, 'Agent')
    return { profile, token: personal.token, tokenId: personal.tokenId }
  }
  const saved = () => graph.texts.get(`file-${DAY}`)
  const savedText = () => decodeNotebookDay(saved()!, DAY).contentMd
  const operations = () => db.all('SELECT operation_id, state FROM mcp_write_operations')
  const deleteDay = () => { graph.items.delete(ITEM); graph.texts.delete(`file-${DAY}`) }

  it('adds one entry to what a person wrote meanwhile, names its author and tells other devices once', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-16T23:30:00Z') })
    const { profile, token } = await signIn({ timeZone: 'Pacific/Auckland' })
    const person = { author: 'Casey', date: '2026-07-15' }
    const written = (text: string) => writeNotebookAttribution(doc(text), new Map([[DAY, text.split('\n').map(() => person)]]))
    graph.addDay(DAY, await written('Original'))
    graph.addDay('2026-07-17', 'Another day')
    expect((await call(token, 'get_day', { day_id: DAY })).data).toMatchObject({ found: true, day: { content_md: 'Original' }, source: { provider: 'onedrive', format: 'daily' } })
    expect(graph.counters.downloads).toEqual([`file-${DAY}`])

    // Someone saves between the agent's read and its commit.
    const edited = await written('Original\nAdded by Casey')
    graph.afterBytes(async () => { graph.addDay(DAY, edited, 'v2') })
    const first = await append(token, 'From the agent', 'operation-1')
    expect(first.text).toContain('"conflictRetries": 1')
    expect(savedText()).toBe('Original\nAdded by Casey\n\nFrom the agent')
    // The person's lines keep their author; the agent's carry the day it is in
    // the notebook's time zone.
    const agent = { author: 'Agent · Ari', date: '2026-07-17' }
    expect((await readNotebookAttribution(saved()!)).get(DAY)).toEqual([person, person, agent, agent])

    // Repeating the request returns the stored answer and writes nothing.
    expect((await append(token, 'From the agent', 'operation-1')).text).toBe(first.text)
    expect((await append(token, 'Something else', 'operation-1')).failed).toBe(true)
    expect(graph.counters.commits).toEqual([DAY])
    expect(graph.texts.get('file-2026-07-17')).toBe('Another day')
    expect(events.map(({ event }) => event)).toEqual([{ type: 'day-changed', dayId: DAY, item: ITEM, revision: 'v3', sender: '' }])

    // Microsoft replaced the refresh token; the next requests still reuse the
    // access token, and a background refresh is not a Settings change.
    expect(refreshOneDrive).toHaveBeenCalledTimes(1)
    expect(await profiles().decryptCredential(profile.profileId)).toBe('rotated-1')
    expect((await profiles().getMetadata(profile.profileId))?.updatedAt).toBe(profile.updatedAt)
  })

  it('checks a drive once, not for every entry, and leaves no test files behind', async () => {
    const { token } = await signIn()
    await append(token, 'First', 'operation-1')
    providerFetch.mockClear()
    await append(token, 'Second', 'operation-2', { position: 'prepend' })
    expect(savedText()).toBe('Second\n\nFirst')
    expect(providerFetch.mock.calls.filter(([url]) => String(url).includes('rivolo-condition'))).toEqual([])
    expect([...graph.items.values()].filter(({ name }) => name.startsWith('.rivolo-condition'))).toEqual([])
  })

  it('writes to a business drive only with a revision condition', async () => {
    graph.setDriveType('business')
    graph.addDay(DAY, doc('Original'))
    const { token } = await signIn()
    graph.afterBytes(async () => { graph.addDay(DAY, doc('Original\nEdited'), 'v2') })
    expect((await append(token, 'Added', 'operation-1')).failed).toBe(false)
    expect(savedText()).toBe('Original\nEdited\n\nAdded')
    const uploads = providerFetch.mock.calls.filter(([url, init]) => init?.method === 'PUT' && String(url).includes(`file-${DAY}/content`))
    expect(uploads.map(([, init]) => new Headers(init?.headers).get('If-Match'))).toEqual(['v1', 'v2'])
  })

  it('lets an OAuth client read but not write with a read-only grant, in its own workspace only', async () => {
    graph.addDay(DAY, doc('Team note'))
    const home = await profiles().createOrUpdate(dropboxInput)
    const team = await profiles().createOrUpdate(oneDriveInput())
    const connections = mcpConnectionRepository(env)
    const both = await connections.createConnection([
      { workspaceKey: 'home', workspaceLabel: 'Home', profileId: home.profileId },
      { workspaceKey: 'team', workspaceLabel: 'Team', profileId: team.profileId },
    ])
    const onlyHome = await connections.createConnection([{ workspaceKey: 'home', workspaceLabel: 'Home', profileId: home.profileId }])
    const oauth = new McpOAuthRepository(env.MCP_DB)
    const redirectUri = 'http://127.0.0.1:1234/callback'
    const client = await oauth.registerClient({ redirectUris: [redirectUri], tokenEndpointAuthMethod: 'none' })
    const verifier = 'v'.repeat(64)
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url')
    const grant = async (connection: typeof both, scopes: ('notes:read' | 'notes:write')[]) => {
      const code = await oauth.issueAuthorizationCodeForConnection(connection.connectionId,
        connection.members.map(({ workspaceKey, profile }) => ({ workspaceKey, profileId: profile.profileId })),
        { client, redirectUri, codeChallenge: digest, scopes, resource: RESOURCE } as never)
      return (await oauth.exchangeAuthorizationCode({ clientId: client.clientId, code, codeVerifier: verifier, redirectUri, resource: RESOURCE })).access_token
    }
    const reader = await grant(both, ['notes:read'])
    expect((await call(reader, 'get_day', { workspace: 'team', day_id: DAY })).data).toMatchObject({ day: { content_md: 'Team note' } })
    expect((await append(reader, 'No', 'operation-1', { workspace: 'team' })).text).toMatch(/not found/i)
    const writer = await grant(both, ['notes:read', 'notes:write'])
    expect((await append(writer, 'Yes', 'operation-2', { workspace: 'team' })).data).toMatchObject({ workspace: 'team', created: false })
    providerFetch.mockClear()
    // Neither an unnamed destination nor a workspace outside the grant reaches OneDrive.
    expect((await append(writer, 'Where?', 'operation-3')).failed).toBe(true)
    const outsider = await grant(onlyHome, ['notes:read', 'notes:write'])
    expect((await append(outsider, 'Not yours', 'operation-4', { workspace: 'team' })).text).toContain('not enabled')
    expect((await call(outsider, 'get_day', { workspace: 'team', day_id: DAY })).failed).toBe(true)
    expect(providerFetch).not.toHaveBeenCalled()
    expect(savedText()).toBe('Team note\n\nYes')
  })

  it.each(['token', 'profile', 'connection'] as const)('stops a write whose %s was revoked while it was uploading', async (what) => {
    graph.addDay(DAY, doc('Original'))
    const { profile, token: ownToken, tokenId } = await signIn()
    const connection = await mcpConnectionRepository(env).createConnection([{ workspaceKey: 'team', workspaceLabel: 'Team', profileId: profile.profileId }])
    const tokens = new McpPersonalTokenRepository(env.MCP_DB)
    const token = what === 'connection' ? (await tokens.createForConnection(connection.connectionId, 'Agent')).token : ownToken
    graph.afterBytes(async () => {
      if (what === 'token') await tokens.revoke(profile.profileId, tokenId)
      else if (what === 'profile') await profiles().revoke(profile.profileId)
      else db.database.exec(`UPDATE mcp_connections SET revoked_at = 'now' WHERE connection_id = '${connection.connectionId}'`)
    })
    const refused = await append(token, 'Too late', 'operation-1')
    expect(refused.text).toContain('turned off')
    expect(savedText()).toBe('Original')
    expect(graph.counters.commits).toEqual([])
    expect(operations()).toEqual([])
    expect(events).toEqual([])
    expect((await append(token, 'Again', 'operation-2')).status).toBe(401)
  })

  it('never reads a missing folder as an empty notebook, and writes again once it is back', async () => {
    const { token } = await signIn()
    const notebook = graph.items.get(graph.folder)!
    graph.items.delete(graph.folder)
    for (const [tool, args] of [['get_day', { day_id: DAY }], ['list_days', {}]] as const) {
      expect((await call(token, tool, args)).text).toContain('folder is missing')
    }
    expect((await append(token, 'Waiting', 'operation-1')).text).toContain('folder is missing')
    expect(graph.counters.commits).toEqual([])
    graph.items.set(graph.folder, notebook)
    expect((await call(token, 'get_day', { day_id: DAY })).data).toMatchObject({ found: false })
    expect((await append(token, 'Waiting', 'operation-1')).failed).toBe(false)
    expect(savedText()).toBe('Waiting')
  })

  it('does not bring back a day deleted while it was writing', async () => {
    graph.addDay(DAY, doc('To be deleted'))
    const { token } = await signIn()
    graph.afterBytes(async () => deleteDay())
    expect((await append(token, 'Late', 'operation-1')).failed).toBe(true)
    expect((await append(token, 'Late', 'operation-1')).failed).toBe(true)
    expect(saved()).toBeUndefined()
    expect(operations()).toEqual([{ operation_id: 'operation-1', state: 'pending' }])
  })

  it('keeps an unanswered commit reserved, and frees an operation the drive refused', async () => {
    graph.addDay(DAY, doc('Original'))
    const { token } = await signIn()
    // The drive saves the day, then the answer is lost.
    let answer: () => Response = () => { throw new Error('connection reset') }
    providerFetch.mockImplementation(async (url, init) => {
      const response = await graph.fetch(url as string, init)
      return init?.method === 'PUT' && String(url).endsWith(ITEM) ? answer() : response
    })
    expect((await append(token, 'Once', 'operation-1')).text).toContain('outcome is unknown')
    expect((await append(token, 'Once', 'operation-1')).text).toContain('pending')
    expect(savedText()).toBe('Original\n\nOnce')
    answer = () => new Response(null, { status: 403 })
    expect((await append(token, 'Refused', 'operation-2')).text).toContain('access denied')
    expect(operations()).toEqual([{ operation_id: 'operation-1', state: 'pending' }])
  })

  it('keeps a saved entry when the relay fails or is not set up', async () => {
    const { token } = await signIn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    relayDown = true
    expect((await append(token, 'First', 'operation-1')).failed).toBe(false)
    expect(warn).toHaveBeenCalledWith('[mcp-live-updates] could not announce a day', { provider: 'onedrive' })
    relayDown = false
    providerFetch.mockClear()
    expect((await append(token, 'Second', 'operation-2', {}, { DAILY_EVENTS: undefined })).failed).toBe(false)
    // Nothing is looked up for a notice nobody will receive.
    expect(String(providerFetch.mock.calls.at(-1)![0])).toMatch(/^https:\/\/upload\.test\//)
    expect(savedText()).toBe('First\n\nSecond')
    expect(operations()).toEqual(['operation-1', 'operation-2'].map((operation_id) => ({ operation_id, state: 'completed' })))
    expect(events).toEqual([])
    warn.mockRestore()
  })

  it('asks for a new sign-in only when Microsoft ended it, and says nothing private', async () => {
    const { token } = await signIn()
    refreshOneDrive.mockRejectedValueOnce(Object.assign(new Error('private detail'), { code: 'invalid_grant' }))
    const expired = await append(token, 'Retry me', 'operation-1')
    expect(expired.text).toContain('Reconnect OneDrive')
    refreshOneDrive.mockRejectedValueOnce(new Error('private detail'))
    const busy = await append(token, 'Retry me', 'operation-1')
    expect(busy.text).toContain('temporarily unavailable')
    expect(expired.text + busy.text).not.toContain('private detail')
    expect((await append(token, 'Retry me', 'operation-1')).failed).toBe(false)
    expect(savedText()).toBe('Retry me')
  })

  it('pauses only OneDrive when the Worker has no Microsoft app', async () => {
    const home = await profiles().createOrUpdate({ ...dropboxInput, dailyFolderId: 'id:daily' })
    const team = await profiles().createOrUpdate(oneDriveInput())
    const connection = await mcpConnectionRepository(env).createConnection([
      { workspaceKey: 'home', workspaceLabel: 'Home', profileId: home.profileId },
      { workspaceKey: 'team', workspaceLabel: 'Team', profileId: team.profileId },
    ])
    const { token } = await new McpPersonalTokenRepository(env.MCP_DB).createForConnection(connection.connectionId, 'Agent')
    let homeText: string | null = null
    const file = { '.tag': 'file', id: 'id:day', rev: 'r1', path_lower: `/home.rivolo-daily/2026/07/${DAY}.md`, path_display: `/Home.rivolo-daily/2026/07/${DAY}.md` }
    providerFetch.mockImplementation(async (url, init) => {
      expect(new URL(String(url)).hostname).toMatch(/dropboxapi\.com$/)
      if (String(url).endsWith('/upload')) { homeText = String(init?.body); return Response.json(file) }
      const { path } = JSON.parse(String(init?.body)) as { path: string }
      if (path === 'id:daily') return Response.json({ '.tag': 'folder', id: path, path_display: '/Home.rivolo-daily', path_lower: '/home.rivolo-daily' })
      if (!path.endsWith('.md')) return Response.json({ '.tag': 'folder', id: 'id:sub', path_display: path, path_lower: path.toLowerCase() })
      return homeText === null ? Response.json({ error_summary: 'path/not_found/' }, { status: 409 }) : Response.json(file)
    })
    const without = { ONEDRIVE_CLIENT_SECRET: undefined }
    expect((await append(token, 'Team', 'operation-1', { workspace: 'team' }, without)).text).toBe('OneDrive Agent access is temporarily unavailable.')
    expect((await append(token, 'Home', 'operation-2', { workspace: 'home' }, without)).failed).toBe(false)
    // Other providers announce their agent writes too, and keep no author names.
    expect(homeText).toBe(doc('Home'))
    expect(events.map(({ event }) => event)).toEqual([{ type: 'day-changed', dayId: DAY, item: 'id:day', revision: 'r1', sender: '' }])
  })
})

it('keeps existing agents working through the 0007 upgrade', async () => {
  // Built with today's code, then moved into a database that stops at 0006.
  const profile = await profiles().createOrUpdate({ ...dropboxInput, target: { path: '/inbox.md' } })
  const work = await profiles().createOrUpdate({ ...dropboxInput, target: { path: '/work.md' } })
  const connection = await mcpConnectionRepository(env).createConnection([{ workspaceKey: 'work', workspaceLabel: 'Work', profileId: work.profileId }])
  const tokens = new McpPersonalTokenRepository(env.MCP_DB)
  const bearers = [(await tokens.create(profile.profileId, 'Single')).token, (await tokens.createForConnection(connection.connectionId, 'Connected')).token]
  const old = new SqliteD1((name) => name < '0007')
  for (const table of ['mcp_provider_profiles', 'mcp_connections', 'mcp_connection_members', 'mcp_personal_tokens']) {
    for (const row of db.all(`SELECT * FROM ${table}`)) {
      delete row.onedrive_folder_name
      old.database.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row))
    }
  }
  old.migrate((name) => name >= '0007')
  for (const [index, path] of ['/inbox.md', '/work.md'].entries()) {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Dropbox-API-Arg')).toContain(path)
      const note = doc(`Note in ${path}`)
      return new Response(note, { headers: { 'Dropbox-API-Result': JSON.stringify({ path_display: path, rev: 'r1', size: note.length, server_modified: '2026-07-16T10:00:00Z' }) } })
    })
    const response = await handleRemoteMcpRequest(new Request(RESOURCE, {
      method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', Authorization: `Bearer ${bearers[index]}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_day', arguments: { day_id: DAY } } }),
    }), { ...env, MCP_DB: old as unknown as D1Database }, { fetch: fetchMock as typeof fetch, refreshDropbox: async () => ({ access_token: 'a', expires_in: 3600 }) })
    expect(await response.text()).toContain(`Note in ${path}`)
  }
})
