// The workspace runtime decides whether a workspace may use its provider
// sign-in. Provider modules sit below the runtime, so they ask through this
// gate instead of importing it.
type SyncGate = (workspaceId: string) => Promise<void>

let gate: SyncGate | null = null

export const setWorkspaceSyncGate = (next: SyncGate) => { gate = next }

export const assertWorkspaceSyncGate = async (workspaceId: string) => { await gate?.(workspaceId) }
