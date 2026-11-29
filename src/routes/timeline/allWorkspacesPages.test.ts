// @vitest-environment node
import { expect, it } from 'vitest'
import { mergeWorkspacePages } from './allWorkspacesPages'

const day = (dayId: string) => ({ dayId, humanTitle: '', contentMd: dayId, createdAt: 0, updatedAt: 0 })
const fresh = { personal: { oldest: null, done: false }, team: { oldest: null, done: false } }

it('orders a shared date Personal first and holds back days a later page could precede', () => {
  const first = mergeWorkspacePages([
    { role: 'personal', days: [day('2026-11-28'), day('2026-11-20'), day('2026-11-01')] },
    { role: 'team', days: [day('2026-11-28'), day('2026-11-27'), day('2026-11-26')] },
  ], fresh, 3)

  // Team may still hold 25 November, so Personal's 20 and 1 November wait.
  expect(first.accepted.map(({ role, day }) => `${role}:${day.dayId}`)).toEqual([
    'personal:2026-11-28', 'team:2026-11-28', 'team:2026-11-27', 'team:2026-11-26',
  ])
  expect(first.next).toEqual({
    personal: { oldest: '2026-11-28', done: false },
    team: { oldest: '2026-11-26', done: false },
  })

  const second = mergeWorkspacePages([
    { role: 'personal', days: [day('2026-11-20'), day('2026-11-01')] },
    { role: 'team', days: [day('2026-11-25')] },
  ], first.next, 3)
  expect(second.accepted.map(({ role, day }) => `${role}:${day.dayId}`)).toEqual([
    'team:2026-11-25', 'personal:2026-11-20', 'personal:2026-11-01',
  ])
  expect(second.next.personal.done && second.next.team.done).toBe(true)
})
