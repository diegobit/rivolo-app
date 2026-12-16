import { LEGACY_WORKSPACE_ID } from './workspaceIds'

// Each workspace keeps its own provider sign-in on the server, named by its
// workspace ID. The original notebook keeps the unnamed credential, so
// existing installations and single-notebook builds are unchanged.
export const connectionSlot = (workspaceId: string = LEGACY_WORKSPACE_ID) =>
  workspaceId === LEGACY_WORKSPACE_ID ? '' : workspaceId

export const connectionHeaders = (workspaceId?: string): Record<string, string> => {
  const slot = connectionSlot(workspaceId)
  return slot ? { 'X-Rivolo-Connection': slot } : {}
}
