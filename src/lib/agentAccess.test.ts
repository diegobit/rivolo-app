import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  commitAgentAccessSetup,
  disableAgentAccess,
  enableAgentAccess,
  moveAgentAccessToDailyNotebook,
  stageAgentAccessWorkspace,
  startAgentAccessSetup,
  type AgentAccessProfile,
} from './agentAccess'

const profile: AgentAccessProfile = {
  profileId: '00000000-0000-4000-8000-000000000001',
  provider: 'dropbox',
  providerAccountId: 'dbid:one',
  providerEmail: 'person@example.com',
  providerName: 'Person',
  target: { path: '/inbox.md' },
  timeZone: 'Europe/Rome',
  createdAt: '2026-07-16T10:00:00.000Z',
  updatedAt: '2026-07-16T10:00:00.000Z',
  revokedAt: null,
}

describe('Agent access API', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('enables Google Drive with the authoritative file ID and timezone', async () => {
    const googleProfile: AgentAccessProfile = {
      ...profile,
      provider: 'google-drive',
      target: {
        fileId: 'drive-file-1',
        folderId: 'drive-folder-1',
        fileName: 'inbox.md',
      },
    }
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ enabled: true, profile: googleProfile }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await enableAgentAccess(
      { provider: 'google-drive', fileId: 'drive-file-1' },
      'America/New_York',
    )

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/google-drive/mcp-enable', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XmlHttpRequest',
      },
      body: JSON.stringify({
        timeZone: 'America/New_York',
        target: { fileId: 'drive-file-1' },
      }),
    })
  })

  // The server refuses a OneDrive request that does not name the account.
  it('names the workspace account when enabling OneDrive, alone or in a setup', async () => {
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json({}))
    vi.stubGlobal('fetch', fetchMock)
    const target = { provider: 'onedrive', folder: '/drives/a/items/b', accountId: 'ms-1' } as const
    await enableAgentAccess(target, 'UTC')
    await stageAgentAccessWorkspace({
      transactionId: 'tx', workspaceId: 'studio-id', target, timeZone: 'UTC',
      workspace: { workspaceKey: 'studio', workspaceLabel: 'Studio', displayOrder: 1 },
    })
    expect(fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse(String(init.body))])).toEqual([
      ['/api/onedrive/mcp-enable', { timeZone: 'UTC', accountId: 'ms-1', target: { folder: '/drives/a/items/b' } }],
      ['/api/onedrive/mcp-enable', expect.objectContaining({ accountId: 'ms-1', setupTransactionId: 'tx', workspaceKey: 'studio' })],
    ])
  })

  it('surfaces the server error message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ message: 'Connect Dropbox to sync.' }), { status: 401 }),
      ),
    )

    await expect(
      enableAgentAccess({ provider: 'dropbox', path: '/inbox.md' }, 'Europe/Rome'),
    ).rejects.toThrow('Connect Dropbox to sync.')
  })

  it('starts a generalized multi-workspace setup transaction', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          transactionId: '00000000-0000-4000-8000-000000000010',
          workspaces: [
            { workspaceKey: 'studio', workspaceLabel: 'Studio', displayOrder: 0 },
          ],
          expiresAt: '2026-12-15T12:10:00.000Z',
        }),
        { status: 200 },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    await startAgentAccessSetup([
      { workspaceKey: 'studio', workspaceLabel: 'Studio', displayOrder: 0 },
    ])

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/mcp/setup/start', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XmlHttpRequest',
      },
      body: JSON.stringify({
        workspaces: [
          { workspaceKey: 'studio', workspaceLabel: 'Studio', displayOrder: 0 },
        ],
      }),
    })
  })

  it('stages a workspace against its own connection slot inside the setup transaction', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ staged: true }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await stageAgentAccessWorkspace({
      transactionId: '00000000-0000-4000-8000-000000000010',
      workspace: {
        workspaceKey: 'studio',
        workspaceLabel: 'Studio',
        displayOrder: 1,
      },
      workspaceId: 'workspace-studio-id',
      target: { provider: 'dropbox', path: '/Studio/inbox.md' },
      timeZone: 'Europe/Rome',
    })

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/dropbox/mcp-enable', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XmlHttpRequest',
        'X-Rivolo-Connection': 'workspace-studio-id',
      },
      body: JSON.stringify({
        timeZone: 'Europe/Rome',
        dailyFolderId: undefined,
        target: { path: '/Studio/inbox.md' },
        setupTransactionId: '00000000-0000-4000-8000-000000000010',
        workspaceKey: 'studio',
        workspaceLabel: 'Studio',
        displayOrder: 1,
      }),
    })
  })

  it('commits a setup transaction into a connection session', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          enabled: true,
          mode: 'connection',
          connectionId: '00000000-0000-4000-8000-000000000020',
          members: [],
        }),
        { status: 200 },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    await commitAgentAccessSetup('00000000-0000-4000-8000-000000000010')

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/mcp/setup/commit', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XmlHttpRequest',
      },
      body: JSON.stringify({ transactionId: '00000000-0000-4000-8000-000000000010' }),
    })
  })

  it('disables one workspace member or the whole connection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ enabled: false }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await disableAgentAccess({ workspaceKey: 'studio' })
    expect(fetchMock).toHaveBeenLastCalledWith('/api/mcp/disable', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XmlHttpRequest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceKey: 'studio' }),
    })

    await disableAgentAccess()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/mcp/disable', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XmlHttpRequest' },
    })
  })

  it('moves the selected workspace member to its daily folder', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          enabled: true,
          mode: 'connection',
          connectionId: '00000000-0000-4000-8000-000000000020',
          members: [],
        }),
        { status: 200 },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    await moveAgentAccessToDailyNotebook({
      provider: 'google-drive',
      dailyFolderId: 'gdrive-daily-folder',
      workspaceKey: 'studio',
    })

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/mcp/daily-target', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XmlHttpRequest',
      },
      body: JSON.stringify({
        provider: 'google-drive',
        folder: 'gdrive-daily-folder',
        workspaceKey: 'studio',
      }),
    })
  })
})
