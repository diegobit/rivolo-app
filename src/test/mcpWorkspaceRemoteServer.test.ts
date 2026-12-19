// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpConnectionRepository } from '../../functions/_lib/mcpConnections'
import { McpPersonalTokenRepository } from '../../functions/_lib/mcpPersonalTokens'
import { ProviderProfileRepository } from '../../functions/_lib/providerProfiles'
import { handleRemoteMcpRequest, type RemoteMcpEnv } from '../../mcp/remoteServer'
import { closeTestDatabases, SqliteD1 } from './helpers/d1'

// Owner: generalized multi-workspace hosted MCP server. These tests cover
// dynamic list_workspaces across custom workspace keys/labels/order, dynamic
// workspace parameter validation for single-day reads/writes, idempotent
// writes per workspace, and preserving the legacy single-profile tool contract.

const ENCRYPTION_SECRET = 'remote-workspace-secret'
const RESOURCE = 'https://mcp.rivolo.app/mcp'
const MODIFIED_AT = '2026-10-05T10:00:00.000Z'

const createEnv = (db: SqliteD1): RemoteMcpEnv => ({
  MCP_DB: db as unknown as D1Database,
  MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: ENCRYPTION_SECRET,
  DROPBOX_CLIENT_ID: 'dropbox-client',
  GOOGLE_CLIENT_ID: 'google-client',
  GOOGLE_CLIENT_SECRET: 'google-secret',
  MCP_RESOURCE_URL: RESOURCE,
})

const mcpCall = async (
  env: RemoteMcpEnv,
  token: string,
  method: string,
  params: Record<string, unknown> | undefined,
  providerFetch: typeof fetch,
) => {
  const response = await handleRemoteMcpRequest(
    new Request(RESOURCE, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-06-18',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        ...(params ? { params } : {}),
      }),
    }),
    env,
    {
      fetch: providerFetch,
      refreshDropbox: async () => ({ access_token: 'dbx-access', expires_in: 3600 }),
      refreshGoogle: async () => ({ access_token: 'g-access', expires_in: 3600 }),
    },
  )
  const body = (await response.json()) as {
    result?: {
      isError?: boolean
      content?: Array<{ type: string; text: string }>
      tools?: Array<{
        name: string
        inputSchema?: { required?: string[]; properties?: Record<string, unknown> }
      }>
      instructions?: string
      serverInfo?: { name: string; title: string; version: string; description: string }
    }
    error?: { code: number; message: string }
  }
  return { status: response.status, body }
}

const parseToolJson = (result: Awaited<ReturnType<typeof mcpCall>>['body']['result']) => {
  const text = result?.content?.[0]?.text
  if (!text) throw new Error('Expected tool text content')
  return JSON.parse(text) as Record<string, unknown>
}

const personalMarkdown = [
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
  'Personal journal #roadmap',
].join('\n')

const workMarkdown = [
  '<!-- day:2026-10-05 -->',
  'Oct 5, 2026',
  '-----------',
  '',
  '- [ ] Ship release #roadmap @alice',
].join('\n')

const createProviderRouter = () => {
  const state = {
    personal: personalMarkdown,
    work: workMarkdown,
    dropboxUploads: 0,
    googleUploads: 0,
    googleVersion: 1,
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
    size: String(Buffer.byteLength(state.work, 'utf8')),
    version: String(state.googleVersion),
    headRevisionId: `rev-${state.googleVersion}`,
    modifiedTime: MODIFIED_AT,
    capabilities: { canDownload: true, canEdit: true, canModifyContent: true },
  })
  const providerFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname === 'content.dropboxapi.com' && url.pathname === '/2/files/download') {
      return new Response(state.personal, {
        status: 200,
        headers: {
          'Dropbox-API-Result': JSON.stringify(
            dropboxMeta(state.personal, `rev-${state.dropboxUploads}`),
          ),
        },
      })
    }
    if (url.hostname === 'content.dropboxapi.com' && url.pathname === '/2/files/upload') {
      state.dropboxUploads += 1
      state.personal = await new Request(input, init).text()
      return Response.json(dropboxMeta(state.personal, `rev-${state.dropboxUploads}`))
    }
    if (state.workUnavailable && url.hostname === 'www.googleapis.com') {
      return new Response('Service Unavailable', { status: 503 })
    }
    if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/files/work-file') {
      if (url.searchParams.get('alt') === 'media') {
        return new Response(state.work)
      }
      return Response.json(googleMeta())
    }
    if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/files/work-file/revisions') {
      return Response.json({ revisions: [] })
    }
    if (url.hostname === 'www.googleapis.com' && url.pathname === '/upload/drive/v3/files/work-file') {
      state.googleUploads += 1
      state.work = await new Request(input, init).text()
      state.googleVersion += 1
      return Response.json(googleMeta())
    }
    throw new Error(`Unexpected provider fetch: ${url.href}`)
  })
  return { providerFetch, state }
}

const createConnectionFixture = async (
  db: SqliteD1,
  env: RemoteMcpEnv,
  workspaces: Array<{ workspaceKey: string; workspaceLabel: string; displayOrder?: number }>,
) => {
  const profiles = new ProviderProfileRepository(env.MCP_DB, ENCRYPTION_SECRET)
  const connections = new McpConnectionRepository(env.MCP_DB, ENCRYPTION_SECRET)
  const tokens = new McpPersonalTokenRepository(env.MCP_DB)
  const profileByKey = new Map<string, { profileId: string; provider: string }>()
  for (const workspace of workspaces) {
    const profile = workspace.workspaceKey === 'personal' || workspace.workspaceKey === 'journal'
      ? await profiles.createOrUpdate({
          provider: 'dropbox',
          providerAccountId: `dbid:${workspace.workspaceKey}`,
          providerEmail: `${workspace.workspaceKey}@personal.test`,
          target: { path: `/${workspace.workspaceKey}.md` },
          timeZone: 'America/Los_Angeles',
          refreshToken: `dbx-refresh-${workspace.workspaceKey}`,
        })
      : await profiles.createOrUpdate({
          provider: 'google-drive',
          providerAccountId: `google:${workspace.workspaceKey}`,
          providerEmail: `${workspace.workspaceKey}@work.test`,
          target: { fileId: 'work-file', folderId: 'work-parent', fileName: 'work.md' },
          timeZone: 'Pacific/Kiritimati',
          refreshToken: `google-refresh-${workspace.workspaceKey}`,
        })
    profileByKey.set(workspace.workspaceKey, profile)
  }
  const connection = await connections.createConnection(
    workspaces.map((workspace) => ({
      ...workspace,
      profileId: profileByKey.get(workspace.workspaceKey)!.profileId,
    })),
  )
  const { token } = await tokens.createForConnection(connection.connectionId, 'Combined')
  return { profiles, connections, tokens, connection, token }
}

afterEach(() => {
  vi.useRealTimers()
  closeTestDatabases()
})

describe('Remote MCP multi-workspace routing', () => {
  it('lists workspaces in display order, validates custom workspace keys, isolates writes, and reports partial outages', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const { providerFetch, state } = createProviderRouter()
    const { connections, connection, token } = await createConnectionFixture(db, env, [
      { workspaceKey: 'work', workspaceLabel: 'Work Notes', displayOrder: 0 },
      { workspaceKey: 'personal', workspaceLabel: 'Personal Journal', displayOrder: 1 },
    ])
    expect(connection.members.map((member) => member.workspaceKey)).toEqual(['work', 'personal'])

    // 1. Dynamic handshake instructions describe both labels and keys without AIT copy.
    const init = await mcpCall(
      env,
      token,
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      providerFetch,
    )
    expect(init.status).toBe(200)
    expect(init.body.result?.instructions).toContain('Work Notes')
    expect(init.body.result?.instructions).toContain('work')
    expect(init.body.result?.instructions).toContain('Personal Journal')
    expect(init.body.result?.instructions).toContain('personal')
    expect(init.body.result?.instructions).toContain('list_workspaces')
    expect(init.body.result?.instructions).not.toContain('AI Technologies')
    expect(init.body.result?.serverInfo).toMatchObject({ name: 'rivolo', title: 'Rivolo' })

    // 2. list_workspaces uses the exact ordered descriptor shape and leaks no provider credentials.
    const listedWorkspaces = await mcpCall(
      env,
      token,
      'tools/call',
      { name: 'list_workspaces', arguments: {} },
      providerFetch,
    )
    const wsPayload = parseToolJson(listedWorkspaces.body.result)
    expect(wsPayload).toEqual({
      workspaces: [
        {
          workspace: 'work',
          label: 'Work Notes',
          provider: 'google-drive',
          daily: false,
          time_zone: 'Pacific/Kiritimati',
        },
        {
          workspace: 'personal',
          label: 'Personal Journal',
          provider: 'dropbox',
          daily: false,
          time_zone: 'America/Los_Angeles',
        },
      ],
    })
    expect(JSON.stringify(wsPayload)).not.toContain('refresh')

    // 3. list_days keeps same-date entries and paginates deterministically in display order.
    const page1 = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'list_days', arguments: { limit: 1 } }, providerFetch))
        .body.result,
    ) as {
      days: Array<{ workspace: string; workspace_label: string; day_id: string }>
      has_more: boolean
      next_cursor: { before_day_id: string; before_workspace: string }
    }
    expect(page1.days).toMatchObject([
      { workspace: 'work', workspace_label: 'Work Notes', day_id: '2026-10-05' },
    ])
    expect(page1.has_more).toBe(true)
    expect(page1.next_cursor).toEqual({ before_day_id: '2026-10-05', before_workspace: 'work' })

    const page2 = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'list_days', arguments: { limit: 1, ...page1.next_cursor } }, providerFetch))
        .body.result,
    ) as { days: Array<{ workspace: string; day_id: string }>; next_cursor: { before_day_id: string; before_workspace: string } }
    expect(page2.days).toMatchObject([{ workspace: 'personal', day_id: '2026-10-05' }])

    const page3 = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'list_days', arguments: { limit: 1, ...page2.next_cursor } }, providerFetch))
        .body.result,
    ) as { days: Array<{ workspace: string; day_id: string }>; has_more: boolean }
    expect(page3.days).toMatchObject([{ workspace: 'personal', day_id: '2026-10-04' }])
    expect(page3.has_more).toBe(false)

    // 4. search_notes, list_open_todos and list_tags label both custom workspaces.
    const todos = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'list_open_todos', arguments: { workspace: 'all' } }, providerFetch))
        .body.result,
    ) as { todos: Array<{ workspace: string; workspace_label: string; day_id: string }> }
    expect(todos.todos.map((todo) => [todo.workspace, todo.workspace_label, todo.day_id])).toEqual([
      ['work', 'Work Notes', '2026-10-05'],
      ['personal', 'Personal Journal', '2026-10-05'],
    ])

    const tags = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'list_tags', arguments: { workspace: 'all' } }, providerFetch))
        .body.result,
    ) as { tags: Array<{ token: string; count: number; workspaces: string[] }> }
    expect(tags.tags.find((tag) => tag.token === '#roadmap')).toMatchObject({
      count: 2,
      workspaces: ['work', 'personal'],
    })

    // 5. Partial provider outage during a combined read returns Personal and names Work unavailable.
    state.workUnavailable = true
    const partial = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'search_notes', arguments: { workspace: 'all', query: 'milk' } }, providerFetch))
        .body.result,
    ) as {
      count: number
      results: Array<{ workspace: string }>
      unavailable_workspaces: Array<{ workspace: string; label: string }>
    }
    expect(partial.count).toBe(1)
    expect(partial.results[0].workspace).toBe('personal')
    expect(partial.unavailable_workspaces).toMatchObject([
      { workspace: 'work', label: 'Work Notes' },
    ])
    state.workUnavailable = false

    // 6. Omitted or unknown workspace on single-notebook tools is rejected before contacting a provider.
    providerFetch.mockClear()
    for (const call of [
      { name: 'get_day', arguments: { day_id: '2026-10-05' } },
      { name: 'get_day', arguments: { day_id: '2026-10-05', workspace: 'unknown' } },
      { name: 'add_to_day', arguments: { day_id: '2026-10-05', content_md: 'Oops', operation_id: 'op-missing-1' } },
      { name: 'add_to_today', arguments: { content_md: 'Oops', operation_id: 'op-missing-2' } },
    ]) {
      const result = await mcpCall(env, token, 'tools/call', call, providerFetch)
      expect(result.body.result?.isError).toBe(true)
    }
    expect(providerFetch).not.toHaveBeenCalled()

    // 7. add_to_today uses each workspace's own time zone and idempotency is per workspace.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T12:30:00.000Z'))
    const personalToday = parseToolJson(
      (await mcpCall(
        env,
        token,
        'tools/call',
        {
          name: 'add_to_today',
          arguments: { workspace: 'personal', content_md: 'LA note', operation_id: 'shared-op-id-1' },
        },
        providerFetch,
      )).body.result,
    )
    expect(personalToday).toMatchObject({
      workspace: 'personal',
      workspace_label: 'Personal Journal',
      day_id: '2026-01-01',
      time_zone: 'America/Los_Angeles',
    })
    expect(state.dropboxUploads).toBe(1)

    const personalReplay = parseToolJson(
      (await mcpCall(
        env,
        token,
        'tools/call',
        {
          name: 'add_to_today',
          arguments: { workspace: 'personal', content_md: 'LA note', operation_id: 'shared-op-id-1' },
        },
        providerFetch,
      )).body.result,
    )
    expect(personalReplay).toMatchObject({
      workspace: 'personal',
      operation_id: 'shared-op-id-1',
    })
    expect(state.dropboxUploads).toBe(1)

    const workToday = parseToolJson(
      (await mcpCall(
        env,
        token,
        'tools/call',
        {
          name: 'add_to_today',
          arguments: { workspace: 'work', content_md: 'Kiritimati note', operation_id: 'shared-op-id-1' },
        },
        providerFetch,
      )).body.result,
    )
    expect(workToday).toMatchObject({
      workspace: 'work',
      workspace_label: 'Work Notes',
      day_id: '2026-01-02',
      time_zone: 'Pacific/Kiritimati',
    })
    expect(state.googleUploads).toBe(1)

    // 8. Removing a workspace immediately rejects it while keeping the other usable.
    await connections.revokeMember(connection.connectionId, 'work')
    const workBlocked = await mcpCall(
      env,
      token,
      'tools/call',
      { name: 'get_day', arguments: { workspace: 'work', day_id: '2026-10-05' } },
      providerFetch,
    )
    expect(workBlocked.body.result?.isError).toBe(true)
    expect(workBlocked.body.result?.content?.[0]?.text).toContain('not enabled')
    const personalOk = await mcpCall(
      env,
      token,
      'tools/call',
      { name: 'get_day', arguments: { workspace: 'personal', day_id: '2026-10-05' } },
      providerFetch,
    )
    expect(personalOk.body.result?.isError).toBeUndefined()
    expect(parseToolJson(personalOk.body.result)).toMatchObject({
      workspace: 'personal',
      workspace_label: 'Personal Journal',
      found: true,
    })
  })

  it('defaults workspace to the sole member for single-workspace connections', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const { providerFetch } = createProviderRouter()
    const { token } = await createConnectionFixture(db, env, [
      { workspaceKey: 'journal', workspaceLabel: 'Journal', displayOrder: 0 },
    ])

    const init = await mcpCall(
      env,
      token,
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      providerFetch,
    )
    expect(init.status).toBe(200)
    expect(init.body.result?.instructions).toContain('Journal')
    expect(init.body.result?.instructions).toContain('journal')
    expect(init.body.result?.instructions).not.toContain('two Rivolo notebooks')

    const listed = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'list_workspaces', arguments: {} }, providerFetch))
        .body.result,
    )
    expect(listed).toEqual({
      workspaces: [
        {
          workspace: 'journal',
          label: 'Journal',
          provider: 'dropbox',
          daily: false,
          time_zone: 'America/Los_Angeles',
        },
      ],
    })

    const day = parseToolJson(
      (await mcpCall(env, token, 'tools/call', { name: 'get_day', arguments: { day_id: '2026-10-05' } }, providerFetch))
        .body.result,
    )
    expect(day).toMatchObject({
      workspace: 'journal',
      workspace_label: 'Journal',
      found: true,
    })

    const today = parseToolJson(
      (await mcpCall(
        env,
        token,
        'tools/call',
        { name: 'add_to_today', arguments: { content_md: 'Journal note', operation_id: 'single-op-1' } },
        providerFetch,
      )).body.result,
    )
    expect(today).toMatchObject({ workspace: 'journal', workspace_label: 'Journal' })

    const wrong = await mcpCall(
      env,
      token,
      'tools/call',
      { name: 'get_day', arguments: { workspace: 'other', day_id: '2026-10-05' } },
      providerFetch,
    )
    expect(wrong.body.result?.isError).toBe(true)
    expect(wrong.body.result?.content?.[0]?.text).toContain('not enabled')
  })

  it('preserves legacy single-profile handshake and tool contracts', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const profiles = new ProviderProfileRepository(env.MCP_DB, ENCRYPTION_SECRET)
    const tokens = new McpPersonalTokenRepository(env.MCP_DB)
    const profile = await profiles.createOrUpdate({
      provider: 'dropbox',
      providerAccountId: 'dbid:legacy',
      target: { path: '/inbox.md' },
      timeZone: 'Europe/Rome',
      refreshToken: 'legacy-refresh',
    })
    const { token } = await tokens.create(profile.profileId, 'Legacy')
    const { providerFetch } = createProviderRouter()

    const init = await mcpCall(
      env,
      token,
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      providerFetch,
    )
    expect(init.status).toBe(200)
    expect(init.body.result?.instructions).toBe(
      'Use Rivolo to find notes, ideas, and open todos in the connected daily notebook. When the user asks to save something, append it to the relevant day.',
    )
    expect(init.body.result?.serverInfo).toMatchObject({
      name: 'rivolo',
      title: 'Rivolo',
      version: '0.2.1',
      description: 'Rivolo is the no-notes notes app, a daily stream for thoughts, ideas, notes, and todos.',
    })

    const tools = await mcpCall(env, token, 'tools/list', undefined, providerFetch)
    const toolList = tools.body.result?.tools ?? []
    expect(toolList.map((tool) => tool.name)).not.toContain('list_workspaces')
    expect(toolList.map((tool) => tool.name)).toContain('get_notebook')
    const notebook = await mcpCall(
      env,
      token,
      'tools/call',
      { name: 'get_notebook', arguments: {} },
      providerFetch,
    )
    expect(JSON.parse(notebook.body.result?.content?.[0]?.text ?? '{}')).toEqual({
      provider: 'dropbox',
      daily: false,
      time_zone: 'Europe/Rome',
    })
    const getDay = toolList.find((tool) => tool.name === 'get_day')
    expect(getDay?.inputSchema?.properties).not.toHaveProperty('workspace')
    expect(getDay?.inputSchema?.required).toEqual(['day_id'])
  })
})
