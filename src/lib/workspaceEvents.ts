// Lightweight notifications for views such as All that read more than the
// shown notebook. Listeners are synchronous and isolated from one another so a
// failing consumer cannot stop a sync or another view from refreshing.
export const WORKSPACE_SYNC_COMPLETED_EVENT = 'rivolo:workspace-sync-completed'

export type WorkspaceSyncCompletedEvent = { workspaceId: string }

type WorkspaceSyncCompletedListener = (event: WorkspaceSyncCompletedEvent) => void
const listeners = new Set<WorkspaceSyncCompletedListener>()

export const emitWorkspaceSyncCompleted = (workspaceId: string) => {
  const event = { workspaceId }
  for (const listener of [...listeners]) {
    try {
      listener(event)
    } catch (error) {
      console.error('[Workspaces] sync-completed listener failed', { error })
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent<WorkspaceSyncCompletedEvent>(WORKSPACE_SYNC_COMPLETED_EVENT, { detail: event }))
    } catch {
      // The page still keeps local listeners informed.
    }
  }
}

export const subscribeWorkspaceSyncCompleted = (listener: WorkspaceSyncCompletedListener) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const workspaceDataChangedEvent = (workspaceId: string) =>
  emitWorkspaceSyncCompleted(workspaceId)
