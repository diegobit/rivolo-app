import { isApplePlatform, isPrimaryModifierPressed } from './device'
import type { PersonalColor, WorkspaceRole, WorkspaceView } from './workspaceRuntime'

export const WORKSPACE_LABELS: Record<WorkspaceView, { name: string; detail: string }> = {
  personal: { name: 'Personal', detail: 'Your notes' },
  team: { name: 'Team', detail: 'Shared with your team' },
  all: { name: 'All', detail: 'Both workspaces · read-only' },
}

export const workspaceTone = (view: WorkspaceView, personalColor: PersonalColor) =>
  view === 'team' ? 'blue' : view === 'personal' ? personalColor : 'neutral'

export const workspaceShortcutLabel = () => (isApplePlatform() ? '⌘⇧.' : 'Ctrl+Shift+.')

// Physical Period where available, so layouts that shift "." still work.
export const isWorkspaceShortcut = (event: KeyboardEvent) =>
  isPrimaryModifierPressed(event) && event.shiftKey && !event.altKey &&
  (event.code === 'Period' || event.key === '.' || event.key === '>')

// A source tag in All asks the workspace it opens to reveal one day.
const OPEN_WORKSPACE_DAY_KEY = 'rivolo.workspace.open-day'

export const requestWorkspaceDay = (role: WorkspaceRole, dayId: string) => {
  try {
    window.sessionStorage.setItem(OPEN_WORKSPACE_DAY_KEY, JSON.stringify({ role, dayId }))
  } catch {
    // The workspace still opens, at its usual position.
  }
}

export const takeWorkspaceDayRequest = (role: WorkspaceRole | null): string | null => {
  try {
    const raw = window.sessionStorage.getItem(OPEN_WORKSPACE_DAY_KEY)
    if (!raw) return null
    const request = JSON.parse(raw) as { role?: unknown; dayId?: unknown } | null
    if (!request || request.role !== role || typeof request.dayId !== 'string') return null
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
