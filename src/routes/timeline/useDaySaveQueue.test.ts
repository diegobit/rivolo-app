import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useDaySaveQueue } from './useDaySaveQueue'
import {
  createPendingEditorSaves,
  getEditorRevision,
  getPendingEditorDayIds,
} from '../../lib/pendingEditorSaves'
import { runWorkspaceLeaveHooks } from '../../lib/workspaceLeaveHooks'
import { acknowledgePendingDayDraft } from '../../lib/db'

// Keep the real draft registry; only the IndexedDB snapshot is stubbed.
vi.mock('../../lib/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/db')>(),
  flushDatabaseSave: vi.fn(),
}))
vi.mock('../../store/syncActions', () => ({ flushAutoPushToSync: vi.fn() }))

afterEach(() => { vi.useRealTimers() })

describe('editor drafts during daily sync', () => {
  it('protects a draft through debounce and persistence, then releases it for sync', async () => {
    vi.useFakeTimers()
    let finishSave!: () => void
    // Like saveDay, acknowledge the draft generation once it is written.
    const updateDayContent = vi.fn((dayId: string, _content: string, generation?: number) => new Promise<boolean>((resolve) => {
      finishSave = () => {
        acknowledgePendingDayDraft(dayId, generation!)
        resolve(true)
      }
    }))
    const { result, unmount } = renderHook(() => useDaySaveQueue({
      canSync: true, updateDayContent, onAutoPush: vi.fn(),
    }))
    const before = getEditorRevision()
    act(() => result.current.scheduleSave('2026-09-30', 'Typing', ''))
    expect(getEditorRevision()).toBeGreaterThan(before)
    expect(getPendingEditorDayIds().has('2026-09-30')).toBe(true)
    expect(updateDayContent).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(updateDayContent).toHaveBeenCalledWith('2026-09-30', 'Typing', expect.any(Number))
    expect(getPendingEditorDayIds().has('2026-09-30')).toBe(true)
    await act(async () => { finishSave() })
    expect(getPendingEditorDayIds().size).toBe(0)
    unmount()
  })

  it('flushes pending saves for the notebook being left and not another one', async () => {
    vi.useFakeTimers()
    const drafts = new Map<string, { contentMd: string; generation: number }>()
    let latest = 0
    const flushDatabaseSave = vi.fn(async () => undefined)
    const database = {
      flushDatabaseSave,
      getCommittedDayDraftGeneration: () => 0,
      getPendingDayDraft: (dayId: string) => drafts.get(dayId) ?? null,
      invalidatePendingDayDraft: (dayId: string) => {
        drafts.delete(dayId)
        latest += 1
        return latest
      },
      registerPendingDayDraft: (dayId: string, contentMd: string) => {
        latest += 1
        drafts.set(dayId, { contentMd, generation: latest })
        return latest
      },
    }
    const workspace = {
      id: 'custom-workspace',
      database: database as never,
      editor: createPendingEditorSaves(() => [...drafts.keys()]),
    }
    const updateDayContent = vi.fn(async () => true)
    const { result, unmount } = renderHook(() => useDaySaveQueue({
      workspace,
      canSync: false,
      updateDayContent,
      onAutoPush: vi.fn(),
    }))

    act(() => result.current.scheduleSave('2026-09-30', 'Typing in custom', ''))
    await act(async () => { await runWorkspaceLeaveHooks('another-workspace') })
    expect(updateDayContent).not.toHaveBeenCalled()
    expect(flushDatabaseSave).not.toHaveBeenCalled()

    await act(async () => { await runWorkspaceLeaveHooks('custom-workspace') })
    expect(updateDayContent).toHaveBeenCalledWith('2026-09-30', 'Typing in custom', expect.any(Number))
    expect(flushDatabaseSave).toHaveBeenCalledOnce()
    unmount()
  })
})
