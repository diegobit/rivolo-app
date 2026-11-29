// The workspace runtime decides whether a workspace may use its provider
// sign-in. Provider modules sit below the runtime, so they ask through this
// gate instead of importing it.
import type { SyncProviderId } from './syncState'

type SyncGate = (workspaceId: string, provider?: SyncProviderId) => Promise<void>

let gate: SyncGate | null = null

export const setWorkspaceSyncGate = (next: SyncGate) => { gate = next }

export const assertWorkspaceSyncGate = async (workspaceId: string, provider?: SyncProviderId) => { await gate?.(workspaceId, provider) }
