import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWorkspaceLiveRelayHook, useAutoSync, type WorkspaceLiveRelaySubscription } from './useAutoSync'
import { registerPendingEditorSaves } from '../../lib/pendingEditorSaves'
import { useWorkspaceStore } from '../../lib/workspaceRuntime'

const coordinator = vi.hoisted(() => ({
  getTabSyncBlockReason: vi.fn(),
}))
const providerState = vi.hoisted(() => ({ getActiveProviderStatus: vi.fn() }))
vi.mock('../../lib/sync', () => providerState)
const syncActions = vi.hoisted(() => ({
  pullFromSyncAndRefresh: vi.fn(),
  pushToSyncAndRefresh: vi.fn(),
  recordBlockedPush: vi.fn(),
  recordSyncAttention: vi.fn(),
  clearSyncIssue: vi.fn(),
  pullHiddenWorkspace: vi.fn(async () => true),
  catchUpWorkspace: vi.fn(async () => true),
}))

vi.mock('../../lib/tabSyncCoordinator', () => coordinator)
vi.mock('../../store/syncActions', () => syncActions)

const daily = { connected: true, targetName: '/inbox.rivolo-daily', notebookChannel: 'id:daily-folder', localDirty: false, daily: true }

describe('useAutoSync tab coordination', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    coordinator.getTabSyncBlockReason.mockReturnValue(null)
    providerState.getActiveProviderStatus.mockResolvedValue({ localDirty: false })
    syncActions.pullFromSyncAndRefresh.mockResolvedValue({ status: 'noop' })
    syncActions.pushToSyncAndRefresh.mockResolvedValue({ status: 'pushed' })
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('waits for a draft without checking the cloud, then pushes it and pulls only the deferred day', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    let pending = ['2026-10-01']
    const unregister = registerPendingEditorSaves(() => pending)
    syncActions.pullFromSyncAndRefresh.mockResolvedValueOnce({ status: 'noop', deferredDayIds: ['2026-10-01'] })
    const hook = renderHook(() => useAutoSync(daily, 'dropbox'))
    try {
      await act(async () => Promise.resolve())
      expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
      expect(syncActions.pushToSyncAndRefresh).not.toHaveBeenCalled()
      pending = []
      providerState.getActiveProviderStatus.mockResolvedValue({ localDirty: true })
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledWith(false, 'legacy')
      expect(syncActions.pullFromSyncAndRefresh).toHaveBeenLastCalledWith({
        force: false, workspaceId: 'legacy', dayIds: ['2026-10-01'],
      })
    } finally { unregister(); hook.unmount(); vi.restoreAllMocks() }
  })

  it('does not check a daily notebook while idle and refreshes on return', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-30T12:00:00Z'))
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    renderHook(() => useAutoSync(daily, 'dropbox'))
    await act(async () => Promise.resolve())
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => Promise.resolve())
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
    online.mockReturnValue(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
    visibility.mockRestore()
    online.mockRestore()
  })

  it('retries a failed daily reconciliation, then stays idle after recovery', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-30T12:00:00Z'))
    syncActions.pullFromSyncAndRefresh.mockRejectedValueOnce(new Error('Network failed'))
    renderHook(() => useAutoSync(daily, 'dropbox'))
    await act(async () => Promise.resolve())
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
  })

  it('does not auto-pull when another tab owns the lease', () => {
    coordinator.getTabSyncBlockReason.mockReturnValue(
      'Sync is paused in this tab because another Rivolo tab is active.',
    )

    renderHook(() =>
      useAutoSync({
        connected: true,
        targetName: '/inbox.md',
        localDirty: false,
      }),
    )

    expect(coordinator.getTabSyncBlockReason).toHaveBeenCalled()
    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('records attention when an automatic pull fails', async () => {
    syncActions.pullFromSyncAndRefresh.mockRejectedValue(
      new Error('Import aborted because the Markdown file contains duplicate day markers.'),
    )

    renderHook(() =>
      useAutoSync({
        connected: true,
        targetName: '/inbox.md',
        localDirty: false,
      }),
    )

    await waitFor(() => {
      expect(syncActions.recordSyncAttention).toHaveBeenCalledWith(
        'pull',
        'Import aborted because the Markdown file contains duplicate day markers.',
      )
    })
  })

  it('conditionally pushes instead of pulling on start when local edits are dirty', async () => {
    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: true }),
    )

    await waitFor(() => {
      expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledWith(false, 'legacy')
    })
    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('auto-pulls when local is clean', async () => {
    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: false }),
    )

    await waitFor(() => {
      expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledWith({ force: false, workspaceId: 'legacy' })
    })
    expect(syncActions.pushToSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('does neither while another tab owns the lease, even when dirty', () => {
    coordinator.getTabSyncBlockReason.mockReturnValue(
      'Sync is paused in this tab because another Rivolo tab is active.',
    )

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: true }),
    )

    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
    expect(syncActions.pushToSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('conditionally pushes every three minutes while local edits remain dirty', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: true }),
    )

    await act(async () => Promise.resolve())
    expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + 59_999)
    })
    expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledTimes(2)
    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('pulls every three minutes while local state is clean and visible', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: false }),
    )

    await act(async () => Promise.resolve())
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + 59_999)
    })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
  })

  it('uses the latest dirty state at the next three-minute reconciliation', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))

    const { rerender } = renderHook(
      ({ localDirty }) =>
        useAutoSync({ connected: true, targetName: '/inbox.md', localDirty }),
      { initialProps: { localDirty: false } },
    )

    await act(async () => Promise.resolve())
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)

    rerender({ localDirty: true })
    expect(syncActions.pushToSyncAndRefresh).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
    })

    expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledTimes(1)
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
  })

  it('retries a failed dirty push at the next three-minute reconciliation', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))
    syncActions.pushToSyncAndRefresh
      .mockRejectedValueOnce(new Error('Network failed.'))
      .mockResolvedValueOnce({ status: 'pushed' })

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: true }),
    )

    await act(async () => Promise.resolve())
    expect(syncActions.recordSyncAttention).toHaveBeenCalledWith('push', 'Network failed.')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000)
    })

    expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledTimes(2)
  })

  it('refreshes on focus after 15 seconds backgrounded, bypassing the normal throttle', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: false }),
    )

    await act(async () => Promise.resolve())
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)

    act(() => window.dispatchEvent(new Event('blur')))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999)
    })
    act(() => window.dispatchEvent(new Event('focus')))
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)

    act(() => window.dispatchEvent(new Event('blur')))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    act(() => window.dispatchEvent(new Event('focus')))
    await act(async () => Promise.resolve())

    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
  })

  it('deduplicates visibility and focus events for the same foreground return', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get')
    visibilityState.mockReturnValue('visible')

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: false }),
    )

    await act(async () => Promise.resolve())
    visibilityState.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })

    visibilityState.mockReturnValue('visible')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    })
    await act(async () => Promise.resolve())

    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
    visibilityState.mockRestore()
  })

  it('conditionally pushes on foreground return while dirty', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'))

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: true }),
    )

    await act(async () => Promise.resolve())
    act(() => window.dispatchEvent(new Event('blur')))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    act(() => window.dispatchEvent(new Event('focus')))
    await act(async () => Promise.resolve())

    expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledTimes(2)
    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('conditionally pushes on reconnect while dirty', async () => {
    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: true }),
    )

    await act(async () => Promise.resolve())
    act(() => window.dispatchEvent(new Event('online')))
    await act(async () => Promise.resolve())

    expect(syncActions.pushToSyncAndRefresh).toHaveBeenCalledTimes(2)
    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('records attention when a lifecycle push is blocked', async () => {
    syncActions.pushToSyncAndRefresh.mockResolvedValue({
      status: 'blocked',
      reason: 'remote_changed',
    })

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: true }),
    )

    await waitFor(() => {
      expect(syncActions.recordBlockedPush).toHaveBeenCalledWith('remote_changed')
    })
  })

  it('queues one reconciliation when another trigger arrives in flight', async () => {
    let resolveFirstPull: ((value: { status: 'noop' }) => void) | undefined
    syncActions.pullFromSyncAndRefresh
      .mockImplementationOnce(
        () =>
          new Promise<{ status: 'noop' }>((resolve) => {
            resolveFirstPull = resolve
          }),
      )
      .mockResolvedValue({ status: 'noop' })

    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: false }),
    )

    await waitFor(() => {
      expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)
    })
    act(() => window.dispatchEvent(new Event('online')))
    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirstPull?.({ status: 'noop' })
    })

    expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledTimes(2)
  })

  it('waits for the switched notebook’s own sync status before starting', async () => {
    renderHook(() =>
      useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: false }, 'dropbox', 'another-workspace'),
    )

    await act(async () => Promise.resolve())
    expect(syncActions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
    expect(syncActions.pushToSyncAndRefresh).not.toHaveBeenCalled()
  })

  it('refreshes the other connected notebooks while All is shown', async () => {
    const previous = useWorkspaceStore.getState()
    useWorkspaceStore.setState({
      status: 'ready',
      view: 'all',
      activeId: 'legacy',
      registry: {
        version: 2,
        workspaces: [
          { id: 'legacy', key: 'personal', name: 'Personal', color: 'blue', icon: 'book', createdAt: 0 },
          { id: 'work', key: 'work', name: 'Work', color: 'green', icon: 'briefcase', createdAt: 1 },
        ],
      },
    })
    try {
      renderHook(() =>
        useAutoSync({ connected: true, targetName: '/inbox.md', localDirty: false }, 'dropbox', 'legacy'),
      )
      await waitFor(() => expect(syncActions.catchUpWorkspace).toHaveBeenCalledWith('work'))
      expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledWith({ force: false, workspaceId: 'legacy' })
    } finally {
      useWorkspaceStore.setState({
        status: previous.status,
        view: previous.view,
        activeId: previous.activeId,
        registry: previous.registry,
      })
    }
  })

  it('passes live relay events into the shared auto-sync loop', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    let subscription: WorkspaceLiveRelaySubscription | null = null
    const stop = vi.fn()
    setWorkspaceLiveRelayHook((next) => {
      subscription = next
      return stop
    })
    const { unmount } = renderHook(() =>
      useAutoSync(daily, 'dropbox', 'legacy'),
    )
    try {
      await waitFor(() => expect(subscription).not.toBeNull())
      await act(async () => {
        subscription!.onEvent({ type: 'day-changed', dayId: '2026-10-02' })
      })
      await waitFor(() =>
        expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledWith({
          force: false, workspaceId: 'legacy', dayIds: ['2026-10-02'],
        }),
      )
      unmount()
      expect(stop).toHaveBeenCalledOnce()
    } finally {
      setWorkspaceLiveRelayHook(null)
      vi.restoreAllMocks()
    }
  })

  it('pulls announced days once, without checking the whole notebook again', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    let subscription: WorkspaceLiveRelaySubscription | null = null
    setWorkspaceLiveRelayHook((next) => { subscription = next })
    const { unmount } = renderHook(() => useAutoSync(daily, 'dropbox', 'legacy'))
    try {
      await waitFor(() => expect(syncActions.pullFromSyncAndRefresh).toHaveBeenCalledOnce())
      await act(async () => {})
      syncActions.pullFromSyncAndRefresh.mockClear()
      const announce = (...dayIds: string[]) => act(async () => {
        for (const dayId of dayIds) subscription!.onEvent({ type: 'day-changed', dayId })
      })
      const pulled = () => syncActions.pullFromSyncAndRefresh.mock.calls.map(([options]) => options.dayIds)
      await announce('2026-10-01', '2026-10-02')
      expect(pulled()).toEqual([['2026-10-01', '2026-10-02']])

      let finish!: (result: { status: string }) => void
      syncActions.pullFromSyncAndRefresh.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      await announce('2026-10-03')
      await announce('2026-10-04')
      await act(async () => { finish({ status: 'pulled' }) })
      expect(pulled().slice(1)).toEqual([['2026-10-03'], ['2026-10-04']])
    } finally {
      unmount()
      setWorkspaceLiveRelayHook(null)
      vi.restoreAllMocks()
    }
  })

  describe('the full check beside announced days', () => {
    const MINUTE = 60_000
    const full = { force: false, workspaceId: 'legacy' }
    let announce: (dayId: string) => Promise<void>
    let unmount: () => void
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    const pulls = () => syncActions.pullFromSyncAndRefresh.mock.calls.map(([options]) => options.dayIds ?? 'all')

    beforeEach(async () => {
      vi.useFakeTimers()
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      let subscription: WorkspaceLiveRelaySubscription | null = null
      setWorkspaceLiveRelayHook((next) => { subscription = next })
      announce = (dayId) => act(async () => { subscription!.onEvent({ type: 'day-changed', dayId }) })
      unmount = renderHook(() => useAutoSync(daily, 'dropbox', 'legacy')).unmount
      await advance(0)
      expect(pulls()).toEqual(['all'])
      syncActions.pullFromSyncAndRefresh.mockClear()
    })
    afterEach(() => { unmount(); setWorkspaceLiveRelayHook(null); vi.restoreAllMocks() })

    it('still finds a file edited outside Rivolo while notices keep arriving', async () => {
      // 2026-09-09 changed in the cloud and nothing announces it.
      let seen = false
      syncActions.pullFromSyncAndRefresh.mockImplementation(async ({ dayIds }: { dayIds?: string[] }) => {
        seen ||= !dayIds || dayIds.includes('2026-09-09')
        return { status: 'pulled' }
      })
      for (let minute = 1; minute <= 2; minute++) { await advance(MINUTE); await announce('2026-10-01') }
      expect(pulls()).toEqual([['2026-10-01'], ['2026-10-01']])
      expect(seen).toBe(false)
      await advance(MINUTE)
      expect(seen).toBe(true)
      expect(syncActions.pullFromSyncAndRefresh).toHaveBeenLastCalledWith(full)
      await announce('2026-10-01')
      expect(pulls().slice(2)).toEqual(['all', ['2026-10-01']])
    })

    it('joins the pass that follows when it comes due while a day is being pulled', async () => {
      await advance(3 * MINUTE - 1_000)
      let finish!: (result: { status: string }) => void
      syncActions.pullFromSyncAndRefresh.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      await announce('2026-10-01')
      await advance(1_000)
      await announce('2026-10-02')
      expect(pulls()).toEqual([['2026-10-01']])
      await act(async () => { finish({ status: 'pulled' }) })
      expect(pulls()).toEqual([['2026-10-01'], 'all'])
      // The full check covered the waiting day too.
      await advance(MINUTE)
      expect(pulls()).toHaveLength(2)
    })

    it('stays due after it fails, also when the retry has a day to pull', async () => {
      syncActions.pullFromSyncAndRefresh.mockRejectedValueOnce(new Error('Network failed'))
      await advance(3 * MINUTE)
      await announce('2026-10-01')
      expect(pulls()).toEqual(['all'])
      await advance(10_000)
      expect(pulls()).toEqual(['all', 'all'])
    })
  })
})
