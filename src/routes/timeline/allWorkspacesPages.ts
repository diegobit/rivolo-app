import type { Day } from '../../lib/dayRepository'
import type { WorkspaceRole } from '../../lib/workspaceRuntime'

export type SourceDay = { role: WorkspaceRole; day: Day }
export type SourceCursor = { oldest: string | null; done: boolean }
type Page = { role: WorkspaceRole; days: Day[] }

const ROLE_ORDER: WorkspaceRole[] = ['personal', 'team']

// Newest date first; Personal before Team on a shared date.
export const compareSourceDays = (left: SourceDay, right: SourceDay) =>
  right.day.dayId.localeCompare(left.day.dayId) || ROLE_ORDER.indexOf(left.role) - ROLE_ORDER.indexOf(right.role)

// Accept only dates every unfinished notebook has already covered, so a later
// page can never insert a day above one that is already on screen.
export const mergeWorkspacePages = (
  pages: Page[],
  cursors: Record<WorkspaceRole, SourceCursor>,
  pageSize: number,
) => {
  const boundaries = pages
    .filter(({ role, days }) => !cursors[role].done && days.length === pageSize)
    .map(({ days }) => days[days.length - 1].dayId)
  const floor = boundaries.length ? boundaries.reduce((a, b) => (a > b ? a : b)) : null
  const accepted: SourceDay[] = []
  const next = { ...cursors }
  for (const { role, days } of pages) {
    const kept = floor ? days.filter((day) => day.dayId >= floor) : days
    accepted.push(...kept.map((day) => ({ role, day })))
    next[role] = {
      oldest: kept.at(-1)?.dayId ?? cursors[role].oldest,
      done: cursors[role].done || (days.length < pageSize && kept.length === days.length),
    }
  }
  return { accepted: accepted.sort(compareSourceDays), next }
}
