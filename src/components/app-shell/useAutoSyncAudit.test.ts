// Regression test from the AIT fork's daily sync audit (2026-11-12): scheduling while typing.
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DailyPushError } from '../../lib/syncState'
import { useAutoSync } from './useAutoSync'
import { registerPendingEditorSaves } from '../../lib/pendingEditorSaves'

const provider = vi.hoisted(() => ({ getActiveProviderStatus: vi.fn() }))
const actions = vi.hoisted(() => ({
  blockedPushMessage: vi.fn(),
  clearSyncIssue: vi.fn(),
  pullFromSyncAndRefresh: vi.fn(),
  pushToSyncAndRefresh: vi.fn(),
  recordSyncAttention: vi.fn(),
  pullHiddenWorkspace: vi.fn(async () => true),
  catchUpWorkspace: vi.fn(async () => true),
}))
vi.mock('../../lib/sync', () => provider)
vi.mock('../../lib/tabSyncCoordinator', () => ({ getTabSyncBlockReason: () => null }))
vi.mock('../../store/syncActions', () => actions)

const status = { connected: true, targetName: '/inbox.rivolo-daily', notebookChannel: 'id:daily-folder', localDirty: false, daily: true }
const start = async () => {
  const hook = renderHook(() => useAutoSync(status, 'dropbox'))
  await act(async () => Promise.resolve())
  return { hook }
}

describe('daily auto-sync audit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    provider.getActiveProviderStatus.mockResolvedValue({ localDirty: false })
    actions.pullFromSyncAndRefresh.mockResolvedValue({ status: 'noop' })
    actions.pushToSyncAndRefresh.mockResolvedValue({ status: 'clean' })
  })
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks() })

  it('catches up on unrelated days and retains push backoff when a day fails', async () => {
    provider.getActiveProviderStatus.mockResolvedValue({ localDirty: true })
    actions.pushToSyncAndRefresh.mockRejectedValue(new DailyPushError('One day needs review'))
    actions.pullFromSyncAndRefresh.mockResolvedValue({ status: 'pulled', deferredDayIds: ['2026-09-30'] })
    const { hook } = await start()
    try {
      expect(actions.pullFromSyncAndRefresh).toHaveBeenCalledWith({ force: false, workspaceId: 'legacy', skipDirty: true })
      await act(async () => { await vi.advanceTimersByTimeAsync(9_000) })
      expect(actions.pushToSyncAndRefresh).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(actions.pullFromSyncAndRefresh).toHaveBeenLastCalledWith({
        force: false, workspaceId: 'legacy', skipDirty: true, dayIds: ['2026-09-30'],
      })
      expect(actions.pushToSyncAndRefresh).toHaveBeenCalledTimes(2)
    } finally { hook.unmount() }
  })

  it('stops the whole pass when notebook preparation fails', async () => {
    provider.getActiveProviderStatus.mockResolvedValue({ localDirty: true })
    actions.pushToSyncAndRefresh.mockRejectedValue(new Error('Reconnect the account'))
    const { hook } = await start()
    expect(actions.pullFromSyncAndRefresh).not.toHaveBeenCalled()
    hook.unmount()
  })

  it('does not check the cloud every second while the user keeps typing', async () => {
    const unregister = registerPendingEditorSaves(() => ['2026-10-01'])
    const { hook } = await start()
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      // Measured: 31 pulls in 30 seconds, each a full folder listing here
      // because no day was reported as deferred.
      expect(actions.pullFromSyncAndRefresh.mock.calls.length).toBeLessThanOrEqual(5)
    } finally { unregister(); hook.unmount() }
  })
})
