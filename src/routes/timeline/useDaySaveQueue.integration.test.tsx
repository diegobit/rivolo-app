import { act, renderHook, waitFor } from '@testing-library/react'
import { clear } from 'idb-keyval'
import { beforeEach, expect, it, vi } from 'vitest'
import { getWorkspaceStorage, useWorkspaceStore } from '../../lib/workspaceRuntime'
import { LEGACY_WORKSPACE_ID } from '../../lib/workspaceIds'
import { useDaysStore } from '../../store/useDaysStore'
import { useDaySaveQueue } from './useDaySaveQueue'

vi.mock('@sqlite.org/sqlite-wasm/sqlite3.wasm?url', () => ({
  default: `${process.cwd()}/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm`,
}))

const dayId = '2026-11-18'

beforeEach(async () => {
  window.localStorage.clear()
  await clear()
})

// Every pull and a hidden page write waiting drafts to the database, often
// before the editor's own delayed save.
it('uploads and shows an edit that a sync checkpoint stored before its own save', async () => {
  await useWorkspaceStore.getState().initialize()
  const workspace = getWorkspaceStorage(LEGACY_WORKSPACE_ID)
  await workspace.days.saveDay(dayId, 'First')
  await useDaysStore.getState().loadTimeline()
  const onAutoPush = vi.fn(), onDaySaved = vi.fn()
  const { result, unmount } = renderHook(() => useDaySaveQueue({
    workspace, canSync: true, updateDayContent: useDaysStore.getState().updateDayContent, onAutoPush, onDaySaved,
  }))

  act(() => result.current.scheduleSave(dayId, 'First\nAnswered', 'First'))
  await act(() => workspace.database.flushDatabaseSave())
  expect((await workspace.days.getDay(dayId))?.contentMd).toBe('First\nAnswered')
  expect(onAutoPush).not.toHaveBeenCalled()

  await waitFor(() => expect(onAutoPush).toHaveBeenCalledOnce(), { timeout: 3_000 })
  expect(onDaySaved).toHaveBeenCalledExactlyOnceWith(dayId)
  // Sync leaves a day alone while its editor still reports it as unsaved.
  expect([...workspace.editor.getPendingEditorDayIds()]).toEqual([])
  // The editor is filled from here again after it leaves the screen.
  expect(useDaysStore.getState().days.find((day) => day.dayId === dayId)?.contentMd).toBe('First\nAnswered')
  unmount()
})

// The editor would take the older text for a change from elsewhere and put it
// over what was typed since.
it('never offers the editor older text than what was typed during a save', async () => {
  await useWorkspaceStore.getState().initialize()
  const workspace = getWorkspaceStorage(LEGACY_WORKSPACE_ID)
  await workspace.days.saveDay(dayId, 'First')
  await useDaysStore.getState().loadTimeline()
  const shown: (string | undefined)[] = []
  const stop = useDaysStore.subscribe(({ days }) => { shown.push(days.find((day) => day.dayId === dayId)?.contentMd) })
  const { result, unmount } = renderHook(() => useDaySaveQueue({
    workspace, canSync: true, updateDayContent: useDaysStore.getState().updateDayContent, onAutoPush: vi.fn(),
  }))

  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, ...args) {
    queueMicrotask(() => result.current.scheduleSave(dayId, 'First A B', 'First'))
    return put.apply(this, args)
  })
  await act(() => result.current.saveDayImmediately(dayId, 'First A', 'First'))
  expect((await workspace.days.getDay(dayId))?.contentMd).toBe('First A')
  expect(workspace.editor.getPendingEditorDayIds()).toContain(dayId)

  await waitFor(() => expect(shown.at(-1)).toBe('First A B'), { timeout: 3_000 })
  expect(shown).not.toContain('First A')
  expect((await workspace.days.getDay(dayId))?.contentMd).toBe('First A B')
  expect([...workspace.editor.getPendingEditorDayIds()]).toEqual([])
  stop()
  unmount()
})

// Leaving the app during a save stores the newer typing before that save ends.
it('never offers the editor older text when newer typing was stored during a save', async () => {
  await useWorkspaceStore.getState().initialize()
  const workspace = getWorkspaceStorage(LEGACY_WORKSPACE_ID)
  await workspace.days.saveDay(dayId, 'First')
  await useDaysStore.getState().loadTimeline()
  const shown: (string | undefined)[] = []
  const stop = useDaysStore.subscribe(({ days }) => { shown.push(days.find((day) => day.dayId === dayId)?.contentMd) })
  const { result, unmount } = renderHook(() => useDaySaveQueue({
    workspace, canSync: true, updateDayContent: useDaysStore.getState().updateDayContent, onAutoPush: vi.fn(),
  }))

  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, ...args) {
    queueMicrotask(() => {
      result.current.scheduleSave(dayId, 'First A B', 'First A')
      expect(workspace.database.checkpointDatabaseSynchronously()).toBe(true)
    })
    return put.apply(this, args)
  })
  await act(() => result.current.saveDayImmediately(dayId, 'First A', 'First'))
  expect((await workspace.days.getDay(dayId))?.contentMd).toBe('First A B')

  await waitFor(() => expect(shown.at(-1)).toBe('First A B'), { timeout: 3_000 })
  expect(shown).not.toContain('First A')
  stop()
  unmount()
})
