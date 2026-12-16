import type { Day } from '../../lib/dayRepository'

export type SourceDay = { workspaceId: string; day: Day }
export type SourceCursor = { oldest: string | null; done: boolean }
export type WorkspacePage = { workspaceId: string; days: Day[] }

export const emptyWorkspaceCursors = (workspaceIds: string[]): Record<string, SourceCursor> =>
  Object.fromEntries(workspaceIds.map((workspaceId) => [workspaceId, { oldest: null, done: false }]))

// Newest date first; earlier workspaces in the registry order win a shared date.
export const compareSourceDays = (
  left: SourceDay,
  right: SourceDay,
  workspaceOrder: string[] = [],
) => {
  const byDate = right.day.dayId.localeCompare(left.day.dayId)
  if (byDate !== 0) return byDate
  const leftIndex = workspaceOrder.indexOf(left.workspaceId)
  const rightIndex = workspaceOrder.indexOf(right.workspaceId)
  const leftRank = leftIndex === -1 ? Number.POSITIVE_INFINITY : leftIndex
  const rightRank = rightIndex === -1 ? Number.POSITIVE_INFINITY : rightIndex
  if (leftRank !== rightRank) return leftRank - rightRank
  return left.workspaceId.localeCompare(right.workspaceId)
}

const cursorFor = (cursors: Record<string, SourceCursor>, workspaceId: string) =>
  cursors[workspaceId] ?? { oldest: null, done: false }

// Accept only dates every unfinished notebook has already covered, so a later
// page can never insert a day above one that is already on screen.
export const mergeWorkspacePages = (
  pages: WorkspacePage[],
  cursors: Record<string, SourceCursor>,
  pageSize: number,
  workspaceOrder: string[] = pages.map(({ workspaceId }) => workspaceId),
) => {
  const boundaries = pages
    .filter(({ workspaceId, days }) => !cursorFor(cursors, workspaceId).done && days.length === pageSize)
    .map(({ days }) => days[days.length - 1].dayId)
  const floor = boundaries.length ? boundaries.reduce((a, b) => (a > b ? a : b)) : null
  const accepted: SourceDay[] = []
  const next = { ...cursors }
  for (const { workspaceId, days } of pages) {
    const cursor = cursorFor(cursors, workspaceId)
    const kept = floor ? days.filter((day) => day.dayId >= floor) : days
    accepted.push(...kept.map((day) => ({ workspaceId, day })))
    next[workspaceId] = {
      oldest: kept.at(-1)?.dayId ?? cursor.oldest,
      done: cursor.done || (days.length < pageSize && kept.length === days.length),
    }
  }
  return { accepted: accepted.sort((a, b) => compareSourceDays(a, b, workspaceOrder)), next }
}
