import { teamNotebookDefault } from './deploymentPolicy'
import { DEFAULT_ONEDRIVE_PATH } from './oneDriveGraphApi'
import { workspaceIdForRole } from './workspaceRegistry'
import { getWorkspaceProviders, useWorkspaceStore } from './workspaceRuntime'

// One Microsoft sign-in sets up both AIT workspaces: Personal syncs with the
// person's own Rivolo folder and Team with the deployment's shared folder.
const SETUP_KEY = 'rivolo.workspace.onedrive-setup'
export const PERSONAL_ONEDRIVE_FOLDER = DEFAULT_ONEDRIVE_PATH

type SetupRequest = {
  personalId: string | null
  team: { id: string; folder: string } | null
}

// The request belongs to the sign-in that made it, by its OAuth state, so a
// later sign-in from Settings in the same tab cannot complete a cancelled setup.
type StoredRequest = SetupRequest & { oauthState: string }

const readRequest = (): StoredRequest | null => {
  try {
    const raw = window.sessionStorage.getItem(SETUP_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<StoredRequest>
    if (typeof value.oauthState !== 'string' || !value.oauthState) return null
    return {
      oauthState: value.oauthState,
      personalId: typeof value.personalId === 'string' ? value.personalId : null,
      team: value.team && typeof value.team.id === 'string' && typeof value.team.folder === 'string' ? value.team : null,
    }
  } catch {
    return null
  }
}

export const discardOneDriveSetup = () => {
  try {
    window.sessionStorage.removeItem(SETUP_KEY)
  } catch {
    // Nothing else to clear.
  }
}

// Which workspaces one sign-in would set up now. Each only when it has no
// sync yet; Team only when the deployment names its shared folder.
export const planOneDriveSetup = async (): Promise<SetupRequest | null> => {
  const { registry, status } = useWorkspaceStore.getState()
  if (status !== 'ready' || !registry) return null
  const personalId = workspaceIdForRole(registry, 'personal')
  const teamId = workspaceIdForRole(registry, 'team')
  const folder = teamNotebookDefault()?.folder ?? null
  const [personalProvider, teamProvider] = await Promise.all([
    getWorkspaceProviders(personalId).sync.getActiveProviderId(),
    getWorkspaceProviders(teamId).sync.getActiveProviderId(),
  ])
  const request: SetupRequest = {
    personalId: personalProvider ? null : personalId,
    team: folder && !teamProvider ? { id: teamId, folder } : null,
  }
  return request.personalId || request.team ? request : null
}

// The sign-in runs in the workspace whose screen started it, so it returns
// there; the other requested workspace gets its own copy of the sign-in.
export const startOneDriveSetup = async (startingWorkspaceId?: string) => {
  const request = await planOneDriveSetup()
  if (!request) throw new Error('Both workspaces already sync.')
  const covered = [request.personalId, request.team?.id].filter((id): id is string => Boolean(id))
  const signInId = startingWorkspaceId && covered.includes(startingWorkspaceId) ? startingWorkspaceId : covered[0]
  if (request.personalId) {
    await getWorkspaceProviders(request.personalId).oneDriveState.updateOneDriveFilePath(PERSONAL_ONEDRIVE_FOLDER)
  }
  if (request.team && request.team.id === signInId) {
    await getWorkspaceProviders(request.team.id).oneDriveState.updateOneDriveFilePath(request.team.folder)
  }
  try {
    await getWorkspaceProviders(signInId).oneDriveAuth.startOneDriveAuth((oauthState) => {
      try {
        window.sessionStorage.setItem(SETUP_KEY, JSON.stringify({ ...request, oauthState }))
      } catch {
        // The sign-in still connects the workspace that starts it.
      }
    })
  } catch (error) {
    discardOneDriveSetup()
    throw error
  }
}

const matchingRequest = (oauthState: string | null) => {
  const request = readRequest()
  return request && oauthState && request.oauthState === oauthState ? request : null
}

// The requested workspaces other than the one that signed in, with the
// folder each syncs.
const otherRequested = (request: StoredRequest, signedInWorkspaceId: string) => [
  ...(request.personalId && request.personalId !== signedInWorkspaceId ? [{ id: request.personalId, folder: PERSONAL_ONEDRIVE_FOLDER }] : []),
  ...(request.team && request.team.id !== signedInWorkspaceId ? [request.team] : []),
]

// Before the code exchange: the other workspaces this sign-in also connects.
// Each gets its own copy of the sign-in.
export const oneDriveSetupConnections = async (signedInWorkspaceId: string, oauthState: string | null) => {
  const request = matchingRequest(oauthState)
  if (!request) return []
  const ids: string[] = []
  for (const other of otherRequested(request, signedInWorkspaceId)) {
    if (!(await getWorkspaceProviders(other.id).sync.getActiveProviderId())) ids.push(other.id)
  }
  return ids
}

// After the sign-in completed into one workspace and its copy reached the
// other, bind that one to the same account. Returns whether a setup was in
// progress. `alsoConnected` lists the workspaces whose empty slot received
// this sign-in; one that connected on its own meanwhile keeps its own.
export const finishOneDriveSetup = async (signedInWorkspaceId: string, oauthState: string | null, alsoConnected: string[] = []) => {
  const request = matchingRequest(oauthState)
  discardOneDriveSetup()
  if (!request) return false
  const signedIn = await getWorkspaceProviders(signedInWorkspaceId).oneDriveState.getOneDriveState()
  if (!signedIn.connected || !signedIn.accountId) return true
  for (const other of otherRequested(request, signedInWorkspaceId)) {
    if (!alsoConnected.includes(other.id)) continue
    const providers = getWorkspaceProviders(other.id)
    if (await providers.sync.getActiveProviderId()) continue
    await providers.oneDriveState.updateOneDriveFilePath(other.folder)
    await providers.oneDriveState.updateOneDriveState({
      connected: true,
      accountId: signedIn.accountId,
      accountEmail: signedIn.accountEmail,
      accountName: signedIn.accountName,
    })
    await providers.sync.setActiveProviderId('onedrive')
  }
  return true
}
