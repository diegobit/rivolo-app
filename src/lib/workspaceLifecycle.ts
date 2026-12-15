// Coordinates workspace deletion with outstanding sync work. The runtime owns
// the deletion sequence; syncActions registers the hook that cancels its
// timers and marks in-flight operations as stale.
const deletingWorkspaces = new Set<string>()
type CancelHook = (workspaceId: string) => Promise<void> | void
let cancelHook: CancelHook | null = null

export const setWorkspaceSyncCancelHook = (hook: CancelHook | null) => {
  cancelHook = hook
}

export const isWorkspaceDeleting = (workspaceId: string) =>
  deletingWorkspaces.has(workspaceId)

export const cancelWorkspaceSyncOperations = async (workspaceId: string) => {
  deletingWorkspaces.add(workspaceId)
  await cancelHook?.(workspaceId)
}
