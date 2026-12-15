import { isApplePlatform, isPrimaryModifierPressed } from './device'
import type { WorkspaceRecord, WorkspaceRegistry } from './workspaceRegistry'

export const workspaceLabel = (workspace: WorkspaceRecord | null | undefined) =>
  workspace?.name ?? 'Workspace'

export const workspaceViewLabel = (
  registry: WorkspaceRegistry | null,
  view: string,
) => {
  if (view === 'all') return 'All'
  return registry?.workspaces.find((workspace) => workspace.id === view)?.name ?? 'Workspace'
}

export const workspaceTone = (workspace: WorkspaceRecord | null | undefined) =>
  workspace?.color ?? 'slate'

export const workspaceShortcutLabel = () => (isApplePlatform() ? '⌘⇧S' : 'Ctrl+Shift+S')

export const isWorkspaceShortcut = (event: KeyboardEvent) =>
  isPrimaryModifierPressed(event) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 's'

// A source tag in All asks the workspace it opens to reveal one day.
const OPEN_WORKSPACE_DAY_KEY = 'rivolo.workspace.open-day'

export const requestWorkspaceDay = (workspaceId: string, dayId: string) => {
  try {
    window.sessionStorage.setItem(OPEN_WORKSPACE_DAY_KEY, JSON.stringify({ workspaceId, dayId }))
  } catch {
    // The workspace still opens, at its usual position.
  }
}

export const takeWorkspaceDayRequest = (workspaceId: string | null): string | null => {
  try {
    const raw = window.sessionStorage.getItem(OPEN_WORKSPACE_DAY_KEY)
    if (!raw) return null
    const request = JSON.parse(raw) as { workspaceId?: unknown; dayId?: unknown } | null
    if (!request || request.workspaceId !== workspaceId || typeof request.dayId !== 'string') return null
    window.sessionStorage.removeItem(OPEN_WORKSPACE_DAY_KEY)
    return request.dayId
  } catch {
    return null
  }
}

// Each workspace reopens where it was left in this tab: at the first visible
// day and its offset, with the page offset as a fallback.
export type WorkspacePosition = { y: number; dayId: string | null; offset: number }

const scrollKey = (workspaceId: string) => `rivolo.workspace.scroll.${workspaceId}`

export const rememberWorkspaceScroll = (workspaceId: string, position: WorkspacePosition) => {
  try {
    window.sessionStorage.setItem(scrollKey(workspaceId), JSON.stringify(position))
  } catch {
    // The workspace reopens at its usual position.
  }
}

export const takeWorkspaceScroll = (workspaceId: string): WorkspacePosition | null => {
  try {
    const raw = window.sessionStorage.getItem(scrollKey(workspaceId))
    window.sessionStorage.removeItem(scrollKey(workspaceId))
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<WorkspacePosition>
    if (typeof value.y !== 'number' || !Number.isFinite(value.y)) return null
    return {
      y: value.y,
      dayId: typeof value.dayId === 'string' ? value.dayId : null,
      offset: typeof value.offset === 'number' && Number.isFinite(value.offset) ? value.offset : 0,
    }
  } catch {
    return null
  }
}
