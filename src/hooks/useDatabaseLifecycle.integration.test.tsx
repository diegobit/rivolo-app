// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { clear, get } from 'idb-keyval'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@sqlite.org/sqlite-wasm/sqlite3.wasm?url', () => ({
  default: `${process.cwd()}/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm`,
}))

beforeEach(async () => {
  window.localStorage.clear()
  await clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('database lifecycle after deleting the legacy workspace', () => {
  it('never recreates the legacy snapshot across lifecycle events or a reload', async () => {
    const runtime = await import('../lib/workspaceRuntime')
    await runtime.useWorkspaceStore.getState().initialize()
    const legacy = runtime.getWorkspaceStorage('legacy')
    await legacy.days.saveDay('2026-11-28', 'Legacy note')
    await legacy.database.flushDatabaseSave()
    await runtime.useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
    await runtime.useWorkspaceStore.getState().deleteWorkspace('legacy')
    expect(await get('single-note-db')).toBeUndefined()

    const { useDatabaseLifecycle } = await import('./useDatabaseLifecycle')
    const { unmount } = renderHook(() => useDatabaseLifecycle())
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('pagehide'))
      window.dispatchEvent(new Event('pageshow'))
      await Promise.resolve()
    })
    await waitFor(async () => { expect(await get('single-note-db')).toBeUndefined() })
    unmount()

    // Reload the app modules: the legacy runtime is fresh, but it is not a
    // registered workspace and must still never be warmed or persisted.
    vi.resetModules()
    const reloadedRuntime = await import('../lib/workspaceRuntime')
    await reloadedRuntime.useWorkspaceStore.getState().initialize()
    expect(reloadedRuntime.useWorkspaceStore.getState().registry?.workspaces.map((item) => item.id))
      .not.toContain('legacy')
    const reloadedHook = await import('./useDatabaseLifecycle')
    const reloaded = renderHook(() => reloadedHook.useDatabaseLifecycle())
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('pagehide'))
      window.dispatchEvent(new Event('pageshow'))
      await Promise.resolve()
    })
    await waitFor(async () => { expect(await get('single-note-db')).toBeUndefined() })
    reloaded.unmount()
  })
})
