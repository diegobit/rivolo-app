import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useDatabaseLifecycle } from './useDatabaseLifecycle'
import { listWorkspaceDatabaseRuntimes } from '../lib/db'

const lifecycle = vi.hoisted(() => ({ calls: [] as string[] }))

vi.mock('../lib/db', () => ({
  listWorkspaceDatabaseRuntimes: vi.fn(() => []),
}))

vi.mock('../lib/workspaceRuntime', () => {
  const state = { status: 'ready', registry: { revision: 0 } }
  const useWorkspaceStore = Object.assign(
    (selector: (value: typeof state) => unknown) => selector(state),
    { getState: () => state },
  )
  return { useWorkspaceStore }
})

vi.mock('../lib/tabSyncCoordinator', () => ({
  claimPrimaryTabForSync: vi.fn(() => {
    lifecycle.calls.push('claim')
    return null
  }),
  releasePrimaryTab: vi.fn(() => {
    lifecycle.calls.push('release')
  }),
}))

const makeRuntime = (prefix = '') => ({
  warmDatabaseForVisiblePage: vi.fn(async () => {
    lifecycle.calls.push(`${prefix}warm`)
    return {}
  }),
  checkpointDatabaseSynchronously: vi.fn(() => {
    lifecycle.calls.push(`${prefix}checkpoint`)
    return true
  }),
  flushDatabaseSave: vi.fn(async () => {
    lifecycle.calls.push(`${prefix}flush`)
  }),
})

describe('app database lifecycle', () => {
  let first: ReturnType<typeof makeRuntime>

  beforeEach(() => {
    lifecycle.calls.length = 0
    first = makeRuntime()
    vi.mocked(listWorkspaceDatabaseRuntimes).mockReturnValue([first] as never)
  })

  it('submits the synchronous checkpoint before releasing the pagehide lease', async () => {
    renderHook(() => useDatabaseLifecycle())
    await waitFor(() => expect(lifecycle.calls).toContain('warm'))
    lifecycle.calls.length = 0

    act(() => window.dispatchEvent(new Event('pagehide')))
    act(() => window.dispatchEvent(new Event('pagehide')))

    expect(lifecycle.calls).toEqual(['checkpoint', 'release', 'checkpoint', 'release'])
  })

  it('releases the sync lease if the synchronous checkpoint throws', async () => {
    renderHook(() => useDatabaseLifecycle())
    await waitFor(() => expect(lifecycle.calls).toContain('warm'))
    lifecycle.calls.length = 0
    first.checkpointDatabaseSynchronously.mockImplementationOnce(() => {
      lifecycle.calls.push('checkpoint')
      throw new Error('database became stale')
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    act(() => window.dispatchEvent(new Event('pagehide')))

    expect(lifecycle.calls).toEqual(['checkpoint', 'release'])
    expect(consoleError).toHaveBeenCalledWith(
      '[DB] lifecycle pagehide checkpoint failed',
      expect.objectContaining({ error: expect.any(Error) }),
    )
    consoleError.mockRestore()
  })

  it('warms storage before reclaiming sync leadership after pageshow', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    renderHook(() => useDatabaseLifecycle())
    await waitFor(() => expect(lifecycle.calls).toContain('warm'))
    lifecycle.calls.length = 0

    act(() => window.dispatchEvent(new Event('pageshow')))
    await waitFor(() => expect(lifecycle.calls).toContain('claim'))

    expect(lifecycle.calls).toEqual(['warm', 'claim', 'flush'])
  })

  it('checkpoints and flushes notebooks opened alongside the original one', async () => {
    const other = makeRuntime('other-')
    vi.mocked(listWorkspaceDatabaseRuntimes).mockReturnValue([first, other] as never)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    renderHook(() => useDatabaseLifecycle())
    await waitFor(() => expect(lifecycle.calls).toContain('warm'))
    lifecycle.calls.length = 0

    act(() => window.dispatchEvent(new Event('pagehide')))
    expect(lifecycle.calls).toEqual(['checkpoint', 'other-checkpoint', 'release'])

    lifecycle.calls.length = 0
    act(() => window.dispatchEvent(new Event('pageshow')))
    await waitFor(() => expect(other.flushDatabaseSave).toHaveBeenCalled())
    expect(first.flushDatabaseSave).toHaveBeenCalled()
    expect(lifecycle.calls).toContain('claim')
    expect(lifecycle.calls).toContain('flush')
    expect(lifecycle.calls).toContain('other-flush')
  })

  it('never touches a notebook once it has been disposed', async () => {
    renderHook(() => useDatabaseLifecycle())
    await waitFor(() => expect(lifecycle.calls).toContain('warm'))
    vi.mocked(listWorkspaceDatabaseRuntimes).mockReturnValue([])
    lifecycle.calls.length = 0

    act(() => window.dispatchEvent(new Event('pagehide')))
    act(() => window.dispatchEvent(new Event('pageshow')))

    expect(lifecycle.calls).toEqual(['release'])
    expect(first.warmDatabaseForVisiblePage).toHaveBeenCalledOnce()
    expect(first.checkpointDatabaseSynchronously).not.toHaveBeenCalled()
    expect(first.flushDatabaseSave).not.toHaveBeenCalled()
  })
})
