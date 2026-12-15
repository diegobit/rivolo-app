// @vitest-environment node
import { expect, it } from 'vitest'
import { mergeWorkspacePages, type SourceCursor } from './allWorkspacesPages'

const day = (dayId: string) => ({ dayId, humanTitle: '', contentMd: dayId, createdAt: 0, updatedAt: 0 })
const fresh = (ids: string[]): Record<string, SourceCursor> =>
  Object.fromEntries(ids.map((id) => [id, { oldest: null, done: false }]))

it('orders a shared date by workspace order and holds back days a later page could precede', () => {
  const order = ['personal', 'work', 'archive']
  const first = mergeWorkspacePages([
    { workspaceId: 'personal', days: [day('2026-11-28'), day('2026-11-20'), day('2026-11-01')] },
    { workspaceId: 'work', days: [day('2026-11-28'), day('2026-11-27'), day('2026-11-26')] },
    { workspaceId: 'archive', days: [day('2026-11-28'), day('2026-11-27'), day('2026-11-25')] },
  ], fresh(order), 3, order)

  // Work may still hold 25 November, so Personal's 20 and 1 November wait.
  expect(first.accepted.map(({ workspaceId, day }) => `${workspaceId}:${day.dayId}`)).toEqual([
    'personal:2026-11-28', 'work:2026-11-28', 'archive:2026-11-28',
    'work:2026-11-27', 'archive:2026-11-27', 'work:2026-11-26',
  ])
  expect(first.next).toEqual({
    personal: { oldest: '2026-11-28', done: false },
    work: { oldest: '2026-11-26', done: false },
    archive: { oldest: '2026-11-27', done: false },
  })

  const second = mergeWorkspacePages([
    { workspaceId: 'personal', days: [day('2026-11-20'), day('2026-11-01')] },
    { workspaceId: 'work', days: [day('2026-11-25')] },
    { workspaceId: 'archive', days: [] },
  ], first.next, 3, order)
  expect(second.accepted.map(({ workspaceId, day }) => `${workspaceId}:${day.dayId}`)).toEqual([
    'work:2026-11-25', 'personal:2026-11-20', 'personal:2026-11-01',
  ])
  expect(second.next.personal.done && second.next.work.done && second.next.archive.done).toBe(true)
})

it('merges a single workspace and advances pagination cursors to done at the end', () => {
  const order = ['personal']
  const first = mergeWorkspacePages([
    { workspaceId: 'personal', days: [day('2026-11-28'), day('2026-11-27')] },
  ], fresh(order), 2, order)
  expect(first.accepted.map(({ day }) => day.dayId)).toEqual(['2026-11-28', '2026-11-27'])
  expect(first.next.personal).toEqual({ oldest: '2026-11-27', done: false })

  const second = mergeWorkspacePages([
    { workspaceId: 'personal', days: [day('2026-11-26')] },
  ], first.next, 2, order)
  expect(second.accepted.map(({ day }) => day.dayId)).toEqual(['2026-11-26'])
  expect(second.next.personal).toEqual({ oldest: '2026-11-26', done: true })
})

it('breaks ties in workspace order and preserves cursors for pages not fetched', () => {
  const order = ['first', 'second']
  const result = mergeWorkspacePages([
    { workspaceId: 'second', days: [day('2026-11-28')] },
    { workspaceId: 'first', days: [day('2026-11-28')] },
  ], { ...fresh(order), skipped: { oldest: '2026-11-01', done: false } }, 5, order)
  expect(result.accepted.map(({ workspaceId }) => workspaceId)).toEqual(['first', 'second'])
  expect(result.next.skipped).toEqual({ oldest: '2026-11-01', done: false })
})
