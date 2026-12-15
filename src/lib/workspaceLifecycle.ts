// Coordinates workspace deletion with outstanding sync work. The runtime owns
// the deletion sequence; syncActions registers the hook that cancels its
// timers and marks in-flight operations as stale.
const deletingWorkspaces = new Set<string>()
const deletedWorkspaces = new Set<string>()
type CancelHook = (workspaceId: string) => Promise<void> | void
let cancelHook: CancelHook | null = null

export const setWorkspaceSyncCancelHook = (hook: CancelHook | null) => {
  cancelHook = hook
}

export const isWorkspaceDeleting = (workspaceId: string) =>
  deletingWorkspaces.has(workspaceId) || deletedWorkspaces.has(workspaceId)

export const cancelWorkspaceSyncOperations = async (workspaceId: string) => {
  deletingWorkspaces.add(workspaceId)
  await cancelHook?.(workspaceId)
}

// Restores sync eligibility when a deletion aborts before registry removal.
export const clearWorkspaceDeleting = (workspaceId: string) => {
  deletingWorkspaces.delete(workspaceId)
}

export const markWorkspaceDeleted = (workspaceId: string) => {
  deletingWorkspaces.delete(workspaceId)
  deletedWorkspaces.add(workspaceId)
}

export const markWorkspacesLive = (workspaceIds: Iterable<string>) => {
  for (const id of workspaceIds) {
    deletingWorkspaces.delete(id)
    deletedWorkspaces.delete(id)
  }
}
