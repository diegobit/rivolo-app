import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sync = vi.hoisted(() => ({
  getActiveProviderId: vi.fn(async () => null),
  getActiveProviderStatus: vi.fn(),
  pullFromSync: vi.fn(),
  pushToSync: vi.fn(),
}))
const coordinator = vi.hoisted(() => ({
  claimPrimaryTabForSync: vi.fn(),
  getTabSyncBlockReason: vi.fn(),
}))
const stores = vi.hoisted(() => ({
  loadTimeline: vi.fn(),
  loadSyncState: vi.fn(),
  setSyncing: vi.fn(),
  setSyncAttention: vi.fn(),
  syncAttention: null as { operation: string; message: string; at: number } | null,
}))
const runtime = vi.hoisted(() => {
  const state = { activeId: 'legacy' }
  const providers = new Map<string, { sync: typeof sync }>()
  const storages = new Map<string, { editor: unknown }>()
  return {
    state,
    providers,
    storages,
    getActiveWorkspaceId: () => state.activeId,
    isActiveWorkspace: (workspaceId: string) => state.activeId === workspaceId,
    getWorkspaceProviders: (workspaceId: string) => ({ sync: providers.get(workspaceId) ?? sync }),
    getWorkspaceStorage: (workspaceId: string) =>
      storages.get(workspaceId) ?? { editor: { getPendingEditorDayIds: () => new Set<string>() } },
    assertWorkspaceCanSync: vi.fn(async () => undefined),
    registerWorkspaceLeaveHook: vi.fn(() => () => undefined),
  }
})

vi.mock('../lib/tabSyncCoordinator', () => ({
  ...coordinator,
}))
vi.mock('../lib/workspaceRuntime', () => runtime)
vi.mock('./useDaysStore', () => ({
  useDaysStore: { getState: () => ({ loadTimeline: stores.loadTimeline }) },
}))
vi.mock('./useSyncStore', () => ({
  useSyncStore: {
    getState: () => ({
      loadState: stores.loadSyncState,
      setSyncing: stores.setSyncing,
      setSyncAttention: stores.setSyncAttention,
      syncAttention: stores.syncAttention,
      activeProvider: 'google-drive',
      status: { daily: false, targetName: '/rivolo/inbox.md' },
    }),
  },
}))

import {
  flushAutoPushToSync,
  pullFromSyncAndRefresh,
  pullHiddenWorkspace,
  pushToSyncAndRefresh,
  recordSyncAttention,
  runSyncTargetChange,
  scheduleAutoPushToSync,
} from './syncActions'
import { subscribeWorkspaceSyncCompleted } from '../lib/workspaceEvents'
import { registerPendingEditorSaves } from '../lib/pendingEditorSaves'
import * as pendingEditor from '../lib/pendingEditorSaves'

describe('sync action tab coordination', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    stores.syncAttention = null
    coordinator.claimPrimaryTabForSync.mockReturnValue(null)
    coordinator.getTabSyncBlockReason.mockReturnValue(null)
    sync.getActiveProviderStatus.mockResolvedValue({ localDirty: false })
    sync.pullFromSync.mockResolvedValue({ status: 'noop' })
    sync.pushToSync.mockResolvedValue({ status: 'pushed' })
    runtime.state.activeId = 'legacy'
    runtime.providers.clear()
    runtime.providers.set('legacy', sync)
    runtime.storages.clear()
    runtime.storages.set('legacy', { editor: pendingEditor })
    runtime.assertWorkspaceCanSync.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('blocks manual sync when another tab owns the lease', async () => {
    coordinator.claimPrimaryTabForSync.mockReturnValue(
      'Sync is paused in this tab because another Rivolo tab is active.',
    )

    await expect(pullFromSyncAndRefresh()).rejects.toThrow(
      'Sync is paused in this tab because another Rivolo tab is active.',
    )
    expect(sync.pullFromSync).not.toHaveBeenCalled()
    expect(coordinator.claimPrimaryTabForSync).toHaveBeenCalledOnce()
  })

  it('keeps a settings target change behind an in-flight push', async () => {
    let finishPush!: () => void
    const upload = new Promise((resolve) => { finishPush = () => resolve({ status: 'pushed' }) })
    sync.pushToSync.mockReturnValueOnce(upload)
    const push = pushToSyncAndRefresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(sync.pushToSync).toHaveBeenCalledOnce()
    const saveTarget = vi.fn(async () => undefined)
    const change = runSyncTargetChange(saveTarget)
    await vi.advanceTimersByTimeAsync(0)
    expect(saveTarget).not.toHaveBeenCalled()

    finishPush()
    await Promise.all([push, change])
    expect(saveTarget).toHaveBeenCalledOnce()
  })

  it('does not schedule auto-push in a secondary tab', () => {
    coordinator.getTabSyncBlockReason.mockReturnValue(
      'Sync is paused in this tab because another Rivolo tab is active.',
    )

    scheduleAutoPushToSync()
    vi.advanceTimersByTime(10_000)

    expect(sync.pushToSync).not.toHaveBeenCalled()
  })

  it('records attention when an automatic push is blocked', async () => {
    sync.pushToSync.mockResolvedValue({ status: 'blocked', reason: 'remote_changed' })

    scheduleAutoPushToSync()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(stores.setSyncAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'push',
        message: expect.stringContaining('Google Drive changed remotely'),
        blocked: true,
      }),
    )
  })

  it('records attention returned by a completed push', async () => {
    sync.pushToSync.mockResolvedValue({
      status: 'pushed',
      attention: 'Google Drive changed while uploading.',
    })

    await pushToSyncAndRefresh()

    expect(stores.setSyncAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'push',
        message: 'Google Drive changed while uploading.',
      }),
    )
  })

  it('refreshes the visible notebook after a push imports merged remote additions', async () => {
    sync.pushToSync.mockResolvedValue({ status: 'pushed', localUpdated: true })
    await pushToSyncAndRefresh()
    expect(stores.loadTimeline).toHaveBeenCalledWith({ preserveWindow: true })
    expect(stores.loadSyncState).toHaveBeenCalled()
  })

  it('pushes the notebook that scheduled a delayed push after another one is shown', async () => {
    sync.pushToSync.mockResolvedValue({ status: 'clean' })
    scheduleAutoPushToSync()
    // Team is now shown; its providers are not the original notebook's.
    runtime.state.activeId = 'team-workspace'
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sync.pushToSync).toHaveBeenCalledWith(false)
      expect(stores.loadSyncState).not.toHaveBeenCalled()
    } finally {
      runtime.state.activeId = 'legacy'
    }
  })

  it('pushes the notebook an old editor names even when another one is shown', async () => {
    sync.pushToSync.mockResolvedValue({ status: 'clean' })
    runtime.state.activeId = 'team-workspace'
    try {
      scheduleAutoPushToSync('legacy')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(sync.pushToSync).toHaveBeenCalledWith(false)
    } finally {
      runtime.state.activeId = 'legacy'
    }
  })

  it('flushes only after a push requested during the running one has finished', async () => {
    const releases: Array<() => void> = []
    sync.pushToSync.mockImplementation(() => new Promise((resolve) => {
      releases.push(() => resolve({ status: 'clean' }))
    }))
    scheduleAutoPushToSync('legacy')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(releases).toHaveLength(1)

    // A second edit's timer fires while the first upload is still running.
    scheduleAutoPushToSync('legacy')
    await vi.advanceTimersByTimeAsync(10_000)
    let flushed = false
    const flush = flushAutoPushToSync('legacy').then(() => { flushed = true })

    releases[0]()
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    expect(flushed).toBe(false)
    releases[1]()
    await flush
    expect(flushed).toBe(true)
  })

  it('syncs an explicit non-shown workspace without mutating the shown stores', async () => {
    const otherSync = {
      getActiveProviderId: vi.fn(async () => null),
      getActiveProviderStatus: vi.fn(async () => ({ localDirty: false, daily: false })),
      pullFromSync: vi.fn(async () => ({ status: 'pulled' })),
      pushToSync: vi.fn(async () => ({ status: 'pushed', attention: 'Remote changed.' })),
    }
    runtime.providers.set('other', otherSync)
    runtime.storages.set('other', { editor: pendingEditor })
    const completed = vi.fn()
    const stop = subscribeWorkspaceSyncCompleted(completed)
    try {
      await pushToSyncAndRefresh(false, 'other')
      expect(otherSync.pushToSync).toHaveBeenCalledWith(false)
      expect(sync.pushToSync).not.toHaveBeenCalled()
      expect(stores.setSyncing).not.toHaveBeenCalled()
      expect(stores.setSyncAttention).not.toHaveBeenCalled()
      expect(stores.loadSyncState).not.toHaveBeenCalled()
      expect(stores.loadTimeline).not.toHaveBeenCalled()
      expect(completed).toHaveBeenCalledWith({ workspaceId: 'other' })

      completed.mockClear()
      await pullFromSyncAndRefresh({ workspaceId: 'other' })
      expect(otherSync.pullFromSync).toHaveBeenCalled()
      expect(sync.pullFromSync).not.toHaveBeenCalled()
      expect(stores.loadTimeline).not.toHaveBeenCalled()
      expect(stores.loadSyncState).not.toHaveBeenCalled()
      expect(completed).toHaveBeenCalledWith({ workspaceId: 'other' })
    } finally {
      stop()
    }
  })

  it('pulls a hidden workspace quietly and announces it without touching the shown stores', async () => {
    const otherSync = {
      getActiveProviderId: vi.fn(async () => null),
      getActiveProviderStatus: vi.fn(async () => ({ localDirty: false, daily: false })),
      pullFromSync: vi.fn(async () => ({ status: 'pulled' })),
      pushToSync: vi.fn(async () => ({ status: 'pushed' })),
    }
    runtime.providers.set('other', otherSync)
    runtime.storages.set('other', { editor: pendingEditor })
    const completed = vi.fn()
    const stop = subscribeWorkspaceSyncCompleted(completed)
    try {
      await expect(pullHiddenWorkspace('other', ['2026-09-30'])).resolves.toBe(true)
      expect(otherSync.pullFromSync).toHaveBeenCalledWith({ force: false, dayIds: ['2026-09-30'] })
      expect(sync.pullFromSync).not.toHaveBeenCalled()
      expect(stores.setSyncing).not.toHaveBeenCalled()
      expect(stores.loadTimeline).not.toHaveBeenCalled()
      expect(stores.loadSyncState).not.toHaveBeenCalled()
      expect(completed).toHaveBeenCalledWith({ workspaceId: 'other' })
    } finally {
      stop()
    }
  })

  it('clears attention after a successful automatic push', async () => {
    stores.syncAttention = { operation: 'push', message: 'Old failure.', at: 0 }

    scheduleAutoPushToSync()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(sync.pushToSync).toHaveBeenCalled()
    expect(stores.setSyncAttention).toHaveBeenCalledWith(null)
  })

  it('does not refresh an identical attention item', () => {
    stores.syncAttention = { operation: 'push', message: 'Remote changed.', at: 1 }

    recordSyncAttention('push', 'Remote changed.')

    expect(stores.setSyncAttention).not.toHaveBeenCalled()
  })

  it.each(['pulled', 'noop'] as const)('clears the notification after a successful %s pull', async (status) => {
    stores.syncAttention = { operation: 'pull', message: 'Dropbox unavailable.', at: 1 }
    sync.pullFromSync.mockResolvedValue({ status })
    await pullFromSyncAndRefresh()
    expect(stores.setSyncAttention).toHaveBeenCalledWith(null)
  })

  // A refused sign-in stores connected: false during the run; the shell's
  // disconnection warning only sees it once the sync store reads it again.
  it('reads the stored sync status again when a pull or push fails', async () => {
    sync.pushToSync.mockRejectedValueOnce(new Error('Google Drive access expired. Connect again.'))
    await expect(pushToSyncAndRefresh()).rejects.toThrow('Google Drive access expired. Connect again.')
    expect(stores.loadSyncState).toHaveBeenCalledOnce()

    sync.pullFromSync.mockRejectedValueOnce(new Error('Google Drive access expired. Connect again.'))
    await expect(pullFromSyncAndRefresh()).rejects.toThrow('Google Drive access expired. Connect again.')
    expect(stores.loadSyncState).toHaveBeenCalledTimes(2)
  })

  it('keeps the notification after a blocked push or a failed pull', async () => {
    stores.syncAttention = { operation: 'push', message: 'Remote changed.', at: 1 }
    sync.pushToSync.mockResolvedValue({ status: 'blocked', reason: 'remote_changed' })
    await pushToSyncAndRefresh()
    sync.pullFromSync.mockRejectedValue(new Error('Still unavailable'))
    await expect(pullFromSyncAndRefresh()).rejects.toThrow('Still unavailable')
    expect(stores.setSyncAttention).not.toHaveBeenCalledWith(null)
  })

  it('does not clear the notification when sync was skipped for pending editor drafts', async () => {
    stores.syncAttention = { operation: 'push', message: 'Remote changed.', at: 1 }
    sync.pushToSync.mockResolvedValue({ status: 'clean' })
    const unregister = registerPendingEditorSaves(() => ['2026-09-30'])
    try {
      await pushToSyncAndRefresh()
      await pullFromSyncAndRefresh()
      expect(stores.setSyncAttention).not.toHaveBeenCalledWith(null)
    } finally { unregister() }
  })

  it('does not clear a newly selected workspace attention when a pull finishes after switching', async () => {
    stores.syncAttention = { operation: 'pull', message: 'Old workspace failure.', at: 0 }
    sync.pullFromSync.mockResolvedValue({ status: 'pulled' })
    stores.loadSyncState.mockImplementationOnce(async () => {
      runtime.state.activeId = 'other-workspace'
    })
    try {
      await pullFromSyncAndRefresh({ workspaceId: 'legacy' })
      expect(stores.setSyncAttention).not.toHaveBeenCalledWith(null)
    } finally {
      runtime.state.activeId = 'legacy'
    }
  })

  it('does not record a push attention after the user switches workspaces during refresh', async () => {
    sync.pushToSync.mockResolvedValue({ status: 'pushed', attention: 'Google Drive changed while uploading.' })
    stores.loadSyncState.mockImplementationOnce(async () => {
      runtime.state.activeId = 'other-workspace'
    })
    try {
      await pushToSyncAndRefresh(false, 'legacy')
      expect(stores.setSyncAttention).not.toHaveBeenCalled()
    } finally {
      runtime.state.activeId = 'legacy'
    }
  })

  it('does not treat a push with nothing to upload as recovery from a pull failure', async () => {
    stores.syncAttention = { operation: 'pull', message: 'Dropbox download failed.', at: 1 }
    sync.pushToSync.mockResolvedValue({ status: 'clean' })
    await pushToSyncAndRefresh()
    expect(stores.setSyncAttention).not.toHaveBeenCalledWith(null)
  })
})
