import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccessProfile } from '../../lib/agentAccess'
import {
  agentAccessDisableWarning,
  agentAccessRemoveNotebookWarning,
  runConfirmedAgentAccessDisable,
  runWithAgentAccessSafety,
  useAgentAccess,
} from './useAgentAccess'

const dropboxProfile: AgentAccessProfile = {
  profileId: '00000000-0000-4000-8000-000000000001',
  provider: 'dropbox',
  providerAccountId: 'dbid:p',
  providerEmail: 'personal@example.test',
  providerName: 'Person',
  target: { path: '/personal.md' },
  timeZone: 'Europe/Rome',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  revokedAt: null,
}

const driveProfile: AgentAccessProfile = {
  ...dropboxProfile,
  profileId: '00000000-0000-4000-8000-000000000002',
  provider: 'google-drive',
  providerAccountId: 'google:team',
  providerEmail: 'studio@example.test',
  target: { fileId: 'drive-file', folderId: 'drive-folder', fileName: 'inbox.md' },
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useAgentAccess', () => {
  it('loads Agent access status on mount', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ enabled: false }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useAgentAccess(true))

    await waitFor(() => expect(result.current.view.state).toBe('disabled'))
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/mcp/status', {
      cache: 'no-store',
      credentials: 'include',
    })
  })

  it('loads a generalized connection with member workspace keys', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          enabled: true,
          mode: 'connection',
          connectionId: '00000000-0000-4000-8000-000000000020',
          members: [
            {
              workspaceKey: 'personal',
              workspaceLabel: 'Personal',
              displayOrder: 0,
              profile: dropboxProfile,
            },
            {
              workspaceKey: 'studio',
              workspaceLabel: 'Studio',
              displayOrder: 1,
              profile: driveProfile,
            },
          ],
        }),
        { status: 200 },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => useAgentAccess(true))

    await waitFor(() => expect(result.current.view.state).toBe('enabled'))
    expect(result.current.view).toMatchObject({
      state: 'enabled',
      mode: 'connection',
      connectionId: '00000000-0000-4000-8000-000000000020',
      profile: dropboxProfile,
    })
    expect(result.current.view.members?.map((member) => member.workspaceKey)).toEqual([
      'personal',
      'studio',
    ])
  })

  it('enables the selected workspaces in one start, stage and commit transaction', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: false }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            transactionId: '00000000-0000-4000-8000-000000000010',
            workspaces: [
              { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
              { workspaceKey: 'studio', workspaceLabel: 'Studio', displayOrder: 1 },
            ],
            expiresAt: '2026-12-15T12:10:00.000Z',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ staged: true }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ staged: true }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            mode: 'connection',
            connectionId: '00000000-0000-4000-8000-000000000020',
            members: [
              {
                workspaceKey: 'personal',
                workspaceLabel: 'Personal',
                displayOrder: 0,
                profile: dropboxProfile,
              },
              {
                workspaceKey: 'studio',
                workspaceLabel: 'Studio',
                displayOrder: 1,
                profile: driveProfile,
              },
            ],
          }),
          { status: 200 },
        ),
      )
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useAgentAccess(true))
    await waitFor(() => expect(result.current.view.state).toBe('disabled'))

    let enabled = false
    await act(async () => {
      enabled = await result.current.enableWorkspaces([
        {
          workspaceKey: 'personal',
          workspaceLabel: 'Personal',
          displayOrder: 0,
          workspaceId: 'legacy',
          provider: 'dropbox',
          target: { provider: 'dropbox', path: '/personal.md' },
        },
        {
          workspaceKey: 'studio',
          workspaceLabel: 'Studio',
          displayOrder: 1,
          workspaceId: 'studio-id',
          provider: 'google-drive',
          target: { provider: 'google-drive', fileId: 'drive-file' },
        },
      ])
    })

    expect(enabled).toBe(true)
    expect(result.current.view).toMatchObject({
      state: 'enabled',
      mode: 'connection',
      message: 'Agent access enabled for Personal and Studio.',
    })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/mcp/status',
      '/api/mcp/setup/start',
      '/api/dropbox/mcp-enable',
      '/api/google-drive/mcp-enable',
      '/api/mcp/setup/commit',
    ])
    expect(fetchMock.mock.calls[2][1]).toMatchObject({
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XmlHttpRequest',
      },
    })
    expect(fetchMock.mock.calls[2][1].headers).not.toHaveProperty('X-Rivolo-Connection')
    expect(fetchMock.mock.calls[3][1]).toMatchObject({
      headers: { 'X-Rivolo-Connection': 'studio-id' },
    })
    expect(result.current.setupFailure).toBeNull()
  })

  it('names the failed workspace and keeps existing access when staging fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            mode: 'connection',
            connectionId: '00000000-0000-4000-8000-000000000020',
            members: [
              {
                workspaceKey: 'personal',
                workspaceLabel: 'Personal',
                displayOrder: 0,
                profile: dropboxProfile,
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            transactionId: '00000000-0000-4000-8000-000000000010',
            workspaces: [
              { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
              { workspaceKey: 'studio', workspaceLabel: 'Studio', displayOrder: 1 },
            ],
            expiresAt: '2026-12-15T12:10:00.000Z',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ staged: true }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 'TARGET_UNAVAILABLE',
            message: 'The configured Google Drive file was not found.',
          }),
          { status: 409 },
        ),
      )
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useAgentAccess(true))
    await waitFor(() => expect(result.current.view.state).toBe('enabled'))

    let enabled = true
    await act(async () => {
      enabled = await result.current.enableWorkspaces([
        {
          workspaceKey: 'personal',
          workspaceLabel: 'Personal',
          displayOrder: 0,
          workspaceId: 'legacy',
          provider: 'dropbox',
          target: { provider: 'dropbox', path: '/personal.md' },
        },
        {
          workspaceKey: 'studio',
          workspaceLabel: 'Studio',
          displayOrder: 1,
          workspaceId: 'studio-id',
          provider: 'google-drive',
          target: { provider: 'google-drive', fileId: 'missing-file' },
        },
      ])
    })

    expect(enabled).toBe(false)
    expect(result.current.view).toMatchObject({
      state: 'enabled',
      mode: 'connection',
    })
    expect(result.current.setupFailure).toEqual({
      requestedWorkspaceKeys: ['personal', 'studio'],
      workspaceKey: 'studio',
      workspaceLabel: 'Studio',
      provider: 'google-drive',
      message: 'The configured Google Drive file was not found.',
      needsReconnect: false,
    })
  })

  it('removes one workspace member without disabling the remaining notebook', async () => {
    const remaining = {
      enabled: true as const,
      mode: 'connection' as const,
      connectionId: '00000000-0000-4000-8000-000000000020',
      members: [
        {
          workspaceKey: 'personal',
          workspaceLabel: 'Personal',
          displayOrder: 0,
          profile: dropboxProfile,
        },
      ],
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            mode: 'connection',
            connectionId: '00000000-0000-4000-8000-000000000020',
            members: [
              ...remaining.members,
              {
                workspaceKey: 'studio',
                workspaceLabel: 'Studio',
                displayOrder: 1,
                profile: driveProfile,
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify(remaining), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useAgentAccess(true))
    await waitFor(() => expect(result.current.view.state).toBe('enabled'))

    let removed = false
    await act(async () => {
      removed = await result.current.disableWorkspace('studio', 'Studio')
    })

    expect(removed).toBe(true)
    expect(fetchMock).toHaveBeenLastCalledWith('/api/mcp/disable', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XmlHttpRequest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ workspaceKey: 'studio' }),
    })
    expect(result.current.view).toMatchObject({
      state: 'enabled',
      mode: 'connection',
      message: 'Studio removed from Agent access.',
    })
    expect(result.current.view.members?.map((member) => member.workspaceKey)).toEqual([
      'personal',
    ])
  })
})

describe('useAgentAccess deletion serialization', () => {
  it('waits for an in-flight setup before running a workspace deletion check', async () => {
    let releaseStart!: () => void
    let markStart!: () => void
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve })
    const startRequested = new Promise<void>((resolve) => { markStart = resolve })
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/mcp/status') return Response.json({ enabled: false })
      if (url === '/api/mcp/setup/start') {
        markStart()
        await startGate
        return Response.json({
          transactionId: '00000000-0000-4000-8000-000000000010',
          workspaces: [{ workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 }],
          expiresAt: '2026-12-15T12:10:00.000Z',
        })
      }
      if (url === '/api/dropbox/mcp-enable') return Response.json({ staged: true })
      if (url === '/api/mcp/setup/commit') {
        return Response.json({
          enabled: true,
          mode: 'connection',
          connectionId: '00000000-0000-4000-8000-000000000020',
          members: [{
            workspaceKey: 'personal',
            workspaceLabel: 'Personal',
            displayOrder: 0,
            profile: dropboxProfile,
          }],
        })
      }
      throw new Error(`Unexpected request ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useAgentAccess(true))
    await waitFor(() => expect(result.current.view.state).toBe('disabled'))

    const order: string[] = []
    let setupPromise!: Promise<boolean>
    await act(async () => {
      setupPromise = result.current.enableWorkspaces([{
        workspaceKey: 'personal',
        workspaceLabel: 'Personal',
        displayOrder: 0,
        workspaceId: 'legacy',
        provider: 'dropbox',
        target: { provider: 'dropbox', path: '/personal.md' },
      }]).then((enabled) => {
        order.push('setup-done')
        return enabled
      })
      await startRequested
    })
    let deletionPromise!: Promise<void>
    await act(async () => {
      deletionPromise = result.current.runExclusive(async (operations) => {
        order.push(`delete-view-${operations.getView().state}`)
      })
      await Promise.resolve()
    })
    expect(order).toEqual([])

    releaseStart()
    await act(async () => {
      await setupPromise
      await deletionPromise
    })
    expect(order).toEqual(['setup-done', 'delete-view-enabled'])
  })
})

describe('agentAccessRemoveNotebookWarning', () => {
  it('names the notebook removed and the one that stays enabled', () => {
    expect(agentAccessRemoveNotebookWarning('Studio', 'Personal', 'This will change the target')).toContain(
      'This will change the target and remove Studio from Agent access.',
    )
    expect(agentAccessRemoveNotebookWarning('Studio', 'Personal')).toContain(
      'Personal stays enabled',
    )
  })
})

describe('runWithAgentAccessSafety', () => {
  it('disables Agent access before switching provider or target', async () => {
    const order: string[] = []
    const result = await runWithAgentAccessSafety({
      statusKnown: true,
      enabled: true,
      confirmDisable: vi.fn(() => true),
      disable: vi.fn(async () => {
        order.push('disable')
        return true
      }),
      action: vi.fn(async () => {
        order.push('change')
      }),
    })

    expect(result).toBe('completed')
    expect(order).toEqual(['disable', 'change'])
  })

  it('does not switch provider or target when disabling fails', async () => {
    const action = vi.fn(async () => undefined)
    const result = await runWithAgentAccessSafety({
      statusKnown: true,
      enabled: true,
      confirmDisable: vi.fn(() => true),
      disable: vi.fn(async () => false),
      action,
    })

    expect(result).toBe('disable-failed')
    expect(action).not.toHaveBeenCalled()
  })

  it('blocks the change while Agent access status is unknown', async () => {
    const disable = vi.fn(async () => true)
    const action = vi.fn(async () => undefined)
    const result = await runWithAgentAccessSafety({
      statusKnown: false,
      enabled: false,
      confirmDisable: vi.fn(() => true),
      disable,
      action,
    })

    expect(result).toBe('status-unknown')
    expect(disable).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  it('runs the action directly when Agent access is disabled', async () => {
    const disable = vi.fn(async () => true)
    const action = vi.fn(async () => undefined)
    const result = await runWithAgentAccessSafety({
      statusKnown: true,
      enabled: false,
      confirmDisable: vi.fn(() => true),
      disable,
      action,
    })

    expect(result).toBe('completed')
    expect(disable).not.toHaveBeenCalled()
    expect(action).toHaveBeenCalledOnce()
  })

  it('does not disable or change anything when the user cancels', async () => {
    const disable = vi.fn(async () => true)
    const action = vi.fn(async () => undefined)
    const result = await runWithAgentAccessSafety({
      statusKnown: true,
      enabled: true,
      confirmDisable: vi.fn(() => false),
      disable,
      action,
    })

    expect(result).toBe('cancelled')
    expect(disable).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })
})

describe('runConfirmedAgentAccessDisable', () => {
  it('warns about token revocation before direct disable', async () => {
    const confirmDisable = vi.fn(() => true)
    const disable = vi.fn(async () => true)

    await expect(
      runConfirmedAgentAccessDisable({ confirmDisable, disable }),
    ).resolves.toBe(true)
    expect(confirmDisable).toHaveBeenCalledExactlyOnceWith(
      agentAccessDisableWarning('Disabling Agent access'),
    )
    expect(confirmDisable.mock.calls[0]?.[0]).toContain(
      'Existing agent access tokens will be revoked',
    )
    expect(disable).toHaveBeenCalledOnce()
  })

  it('keeps direct Agent access enabled when the user cancels', async () => {
    const disable = vi.fn(async () => true)

    await expect(
      runConfirmedAgentAccessDisable({
        confirmDisable: vi.fn(() => false),
        disable,
      }),
    ).resolves.toBe(false)
    expect(disable).not.toHaveBeenCalled()
  })
})
