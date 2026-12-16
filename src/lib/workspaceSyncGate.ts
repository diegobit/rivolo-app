// The workspace runtime decides whether a workspace may use its provider
// sign-in. Provider modules sit below the runtime, so they ask through this
// gate instead of importing it.
import type { SyncProviderId } from './syncState'

// A folder about to be used, with the folders that contain it.
export type GateCandidate = { ids: string[]; ancestors: string[] }
type SyncGate = (workspaceId: string, provider?: SyncProviderId, candidate?: GateCandidate) => Promise<void>

let gate: SyncGate | null = null

export const setWorkspaceSyncGate = (next: SyncGate) => { gate = next }

export const assertWorkspaceSyncGate = async (workspaceId: string, provider?: SyncProviderId, candidate?: GateCandidate) => {
  await gate?.(workspaceId, provider, candidate)
}
