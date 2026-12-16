import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SyncProviderId } from '../../lib/sync'
import { useSyncProviderActions } from './useSyncProviderActions'

const syncActions = vi.hoisted(() => ({
  pullFromSyncAndRefresh: vi.fn(),
  pushToSyncAndRefresh: vi.fn(),
  recordSyncAttention: vi.fn(),
  blockedPushMessage: vi.fn((reason: string) => `blocked: ${reason}`),
}))

const workspace = vi.hoisted(() => {
  const providers = {
    dropboxAuth: { startDropboxAuth: vi.fn() },
    googleDriveAuth: { startGoogleDriveAuth: vi.fn() },
    sync: { setActiveProviderId: vi.fn(), disconnectProvider: vi.fn() },
  }
  return {
    providers,
    getActiveWorkspaceId: vi.fn(() => 'legacy'),
    getWorkspaceProviders: vi.fn(() => providers),
    isActiveWorkspace: vi.fn((id: string) => id === 'legacy'),
    isProviderAccountSharedWithOtherWorkspace: vi.fn(async () => false),
  }
})

vi.mock('../../store/syncActions', () => syncActions)
vi.mock('../../lib/workspaceRuntime', () => workspace)
vi.mock('../../lib/googleDriveAuth', () => ({
  prepareGoogleDriveAuth: vi.fn(),
  startGoogleDriveAuth: vi.fn(),
}))
vi.mock('../../lib/workspaceRegistry', () => ({
  isWorkspaceRegistered: vi.fn(async () => true),
}))
vi.mock('../../lib/sync', () => ({ disconnectProvider: vi.fn() }))

const setupActions = (localDirty: boolean, workspaceId?: string, daily?: boolean) => {
  const setStatus = vi.fn()
  const loadProviderStates = vi.fn(async () => undefined)
  const loadSyncState = vi.fn(async () => undefined)
  const setActiveProvider = vi.fn(async () => undefined)
  const { result, rerender } = renderHook(
    ({ provider }: { provider: SyncProviderId }) =>
      useSyncProviderActions({
        workspaceId,
        provider,
        activeProvider: provider,
        connected: true,
        localDirty,
        daily,
        online: true,
        setStatus,
        loadProviderStates,
        loadSyncState,
        setActiveProvider,
      }),
    { initialProps: { provider: 'dropbox' as SyncProviderId } },
  )

  return { result, rerender, loadProviderStates, setStatus }
}

describe('useSyncProviderActions', () => {
  beforeEach(() => {
    localStorage.removeItem('rivolo.sync.primary-tab')
    syncActions.pullFromSyncAndRefresh.mockReset()
    syncActions.pushToSyncAndRefresh.mockReset()
    syncActions.pullFromSyncAndRefresh.mockResolvedValue({ status: 'pulled' })
    vi.restoreAllMocks()
  })

  it('never force-imports on a dirty manual pull; points at Force pull instead', async () => {
    const confirm = vi.fn(() => true)
    vi.stubGlobal('confirm', confirm)
    const { result, setStatus } = setupActions(true)

    await act(() => result.current.handlePull())

    expect(confirm).not.toHaveBeenCalled()
    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
    expect(setStatus).toHaveBeenLastCalledWith(
      'You have unsynced local edits here. Use “Force pull (overwrite local)” to replace them with the Dropbox copy — a rollback backup is saved first.',
    )
  })

  it('points a safety-blocked pull at Force pull instead of a browser confirm', async () => {
    const safetyError = Object.assign(
      new Error('Import blocked: it would delete 2 local day(s).'),
      {
        name: 'ImportSafetyError',
        reasons: ['duplicate-day-markers', 'would-delete-local-days'],
        warnings: [],
        deletedDayIds: ['2026-06-28', '2026-06-27'],
      },
    )
    syncActions.pullFromSyncAndRefresh.mockRejectedValueOnce(safetyError)
    const confirm = vi.fn(() => true)
    vi.stubGlobal('confirm', confirm)
    const { result, setStatus } = setupActions(false)

    await act(() => result.current.handlePull())

    expect(confirm).not.toHaveBeenCalled()
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledExactlyOnceWith({
      force: false,
      allowUnsafeImport: false,
      workspaceId: 'legacy',
      quiet: false,
    })
    expect(setStatus).toHaveBeenLastCalledWith(
      'Import blocked: it would delete 2 local day(s). Use “Force pull (overwrite local)” to replace local notes anyway — a rollback backup is saved first.',
    )
    // The refusal is real state, so the Advanced panel can reveal Force pull.
    expect(result.current.pullRefused).toBe(true)
  })

  it('does not point a zero-marker remote file at Force pull', async () => {
    const safetyError = Object.assign(
      new Error('Import aborted: the file contains no day markers.'),
      {
        name: 'ImportSafetyError',
        reasons: ['no-day-markers'],
        warnings: [],
        deletedDayIds: [],
      },
    )
    syncActions.pullFromSyncAndRefresh.mockRejectedValueOnce(safetyError)
    const confirm = vi.fn(() => true)
    vi.stubGlobal('confirm', confirm)
    const { result, setStatus } = setupActions(false)

    await act(() => result.current.handlePull())

    expect(confirm).not.toHaveBeenCalled()
    expect(setStatus).toHaveBeenLastCalledWith('Import aborted: the file contains no day markers.')
    expect(result.current.pullRefused).toBe(false)
  })

  it('does not offer Force pull for a remote file with no valid days', async () => {
    const safetyError = Object.assign(
      new Error('Import aborted: the file contains no valid days.'),
      {
        name: 'ImportSafetyError',
        reasons: ['no-valid-days'],
        warnings: ['Invalid day marker for 2026-02-30; skipping block.'],
        deletedDayIds: [],
      },
    )
    syncActions.pullFromSyncAndRefresh.mockRejectedValueOnce(safetyError)
    const confirm = vi.fn(() => true)
    vi.stubGlobal('confirm', confirm)
    const { result, setStatus } = setupActions(false)

    await act(() => result.current.handlePull())

    expect(confirm).not.toHaveBeenCalled()
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
    expect(setStatus).toHaveBeenLastCalledWith('Import aborted: the file contains no valid days.')
    expect(result.current.pullRefused).toBe(false)
  })

  it('displays the error when handleForcePull is rejected with no valid days', async () => {
    const safetyError = Object.assign(
      new Error('Import aborted: the file contains no valid days.'),
      {
        name: 'ImportSafetyError',
        reasons: ['no-valid-days'],
        warnings: ['Invalid day marker for 2026-02-30; skipping block.'],
        deletedDayIds: [],
      },
    )
    syncActions.pullFromSyncAndRefresh.mockRejectedValueOnce(safetyError)
    const { result, setStatus } = setupActions(false)

    await act(() => result.current.handleForcePull())

    expect(setStatus).toHaveBeenLastCalledWith('Import aborted: the file contains no valid days.')
  })

  it('marks the pull refused on a dirty pull and clears it once the force pull succeeds', async () => {
    const { result } = setupActions(true)
    expect(result.current.pullRefused).toBe(false)

    await act(() => result.current.handlePull())
    expect(result.current.pullRefused).toBe(true)

    await act(() => result.current.handleForcePull())
    expect(result.current.pullRefused).toBe(false)
  })

  it.each(['remote_changed', 'remote_missing'] as const)(
    'marks the push blocked on %s and clears it once a push succeeds',
    async (reason) => {
      syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({ status: 'blocked', reason })
      const { result, setStatus } = setupActions(false)
      expect(result.current.pushBlocked).toBe(false)

      await act(() => result.current.handlePush())
      expect(result.current.pushBlocked).toBe(true)
      expect(setStatus).toHaveBeenLastCalledWith(`blocked: ${reason}`)

      syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({ status: 'pushed' })
      await act(() => result.current.handlePush(true))
      expect(result.current.pushBlocked).toBe(false)
    },
  )

  it('shows pending verification instead of confirming a manual upload', async () => {
    const { result, rerender, setStatus } = setupActions(true)
    rerender({ provider: 'google-drive' })
    syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({ status: 'pushed', attention: 'Check version history' })
    await act(() => result.current.handlePush())
    expect(setStatus).toHaveBeenLastCalledWith('Check version history')
  })

  it('a successful pull clears a prior blocked-push reveal', async () => {
    syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({
      status: 'blocked',
      reason: 'remote_changed',
    })
    const { result } = setupActions(false)

    await act(() => result.current.handlePush())
    expect(result.current.pushBlocked).toBe(true)

    await act(() => result.current.handlePull())
    expect(result.current.pushBlocked).toBe(false)
  })

  it('forgets refusals when the panel switches provider', async () => {
    const { result, rerender } = setupActions(true)

    await act(() => result.current.handlePull())
    expect(result.current.pullRefused).toBe(true)

    rerender({ provider: 'google-drive' })
    expect(result.current.pullRefused).toBe(false)
  })

  it('force pull passes force and allowUnsafeImport even while dirty', async () => {
    const { result, loadProviderStates, setStatus } = setupActions(true)

    await act(() => result.current.handleForcePull())

    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledExactlyOnceWith({
      force: true,
      allowUnsafeImport: true,
      workspaceId: 'legacy',
      quiet: false,
    })
    expect(loadProviderStates).toHaveBeenCalledOnce()
    expect(setStatus).toHaveBeenLastCalledWith('Pulled and imported.')
  })

  it('force pull also works with a clean local copy', async () => {
    const { result, setStatus } = setupActions(false)

    await act(() => result.current.handleForcePull())

    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledExactlyOnceWith({
      force: true,
      allowUnsafeImport: true,
      workspaceId: 'legacy',
      quiet: false,
    })
    expect(setStatus).toHaveBeenLastCalledWith('Pulled and imported.')
  })

  it('no sync flow ever opens a window.confirm dialog', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    syncActions.pushToSyncAndRefresh.mockResolvedValue({ status: 'pushed' })
    const dirty = setupActions(true)
    const clean = setupActions(false)

    await act(() => dirty.result.current.handlePull())
    await act(() => dirty.result.current.handleForcePull())
    await act(() => clean.result.current.handlePull())
    await act(() => clean.result.current.handlePush())
    await act(() => clean.result.current.handlePush(true))

    expect(confirm).not.toHaveBeenCalled()
  })

  it('runs pull and push for the explicit hidden workspace quietly', async () => {
    const { result } = setupActions(false, 'work')
    workspace.isActiveWorkspace.mockImplementation((id: string) => id === 'legacy')

    await act(() => result.current.handleForcePull())
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenLastCalledWith({
      force: true,
      allowUnsafeImport: true,
      workspaceId: 'work',
      quiet: true,
    })

    syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({ status: 'clean' })
    await act(() => result.current.handlePush())
    expect(syncActions.pushToSyncAndRefresh).toHaveBeenLastCalledWith(false, 'work', { quiet: true })
  })

  it('offers both copies when a hidden daily workspace uploads only some of its days', async () => {
    const attention = '2026-10-01: different notes without a shared baseline.'
    workspace.isActiveWorkspace.mockImplementation((id: string) => id === 'legacy')
    syncActions.recordSyncAttention.mockClear()
    const hidden = setupActions(true, 'work', true)
    syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({ status: 'pushed', attention })
    await act(() => hidden.result.current.handlePush())
    expect(hidden.setStatus).toHaveBeenLastCalledWith(attention)
    expect(hidden.result.current).toMatchObject({ pullRefused: true, pushBlocked: true })
    expect(syncActions.recordSyncAttention).not.toHaveBeenCalled()

    syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({ status: 'pushed' })
    await act(() => hidden.result.current.handlePush(true))
    expect(hidden.result.current).toMatchObject({ pullRefused: false, pushBlocked: false })

    // The shown workspace has its own alert with both choices.
    const shown = setupActions(true, 'legacy', true)
    syncActions.pushToSyncAndRefresh.mockResolvedValueOnce({ status: 'pushed', attention })
    await act(() => shown.result.current.handlePush())
    expect(shown.result.current).toMatchObject({ pullRefused: false, pushBlocked: false })
  })

  it('blocks manual pull when another tab owns the primary lease', async () => {
    localStorage.setItem(
      'rivolo.sync.primary-tab',
      JSON.stringify({
        ownerId: 'another-tab',
        heartbeatAt: Date.now(),
        expiresAt: Date.now() + 20_000,
      }),
    )
    const { result, setStatus } = setupActions(false)

    await act(() => result.current.handlePull())

    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
    expect(setStatus).toHaveBeenLastCalledWith(
      'Sync is paused in this tab because another Rivolo tab is active.',
    )
  })
})


describe('deleted workspace activation guard', () => {
  it('does not activate Google Drive after the popup resolves for a deleted workspace', async () => {
    localStorage.removeItem('rivolo.sync.primary-tab')
    const { isWorkspaceRegistered } = await import('../../lib/workspaceRegistry')
    vi.mocked(isWorkspaceRegistered).mockResolvedValueOnce(false)
    workspace.providers.googleDriveAuth.startGoogleDriveAuth.mockResolvedValueOnce('alice')
    const setStatus = vi.fn()
    const setActiveProvider = vi.fn(async () => undefined)
    const loadProviderStates = vi.fn(async () => undefined)
    const loadSyncState = vi.fn(async () => undefined)
    const { result } = renderHook(() => useSyncProviderActions({
      workspaceId: 'work-id',
      provider: 'google-drive',
      activeProvider: 'google-drive',
      connected: true,
      localDirty: false,
      online: true,
      setStatus,
      loadProviderStates,
      loadSyncState,
      setActiveProvider,
    }))

    await act(async () => {
      result.current.handleConnect()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(setStatus).toHaveBeenLastCalledWith(
      'This workspace was deleted. Google Drive was not connected.',
    )
    expect(setActiveProvider).not.toHaveBeenCalled()
    expect(workspace.providers.sync.setActiveProviderId).not.toHaveBeenCalled()
    expect(loadProviderStates).not.toHaveBeenCalled()
  })
})
