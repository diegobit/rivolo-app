import { teamNotebookDefault } from './deploymentPolicy'
import { DEFAULT_ONEDRIVE_PATH } from './oneDriveGraphApi'
import { workspaceIdForRole } from './workspaceRegistry'
import {
  beginProviderSignIn,
  cancelProviderSignIn,
  getWorkspaceProviders,
  useWorkspaceStore,
} from './workspaceRuntime'

// One Microsoft sign-in sets up both AIT workspaces: Personal syncs with the
// person's own Rivolo folder and Team with the deployment's shared folder.
const SETUP_KEY = 'rivolo.workspace.onedrive-setup'
export const PERSONAL_ONEDRIVE_FOLDER = DEFAULT_ONEDRIVE_PATH

type SetupRequest = {
  personalId: string | null
  team: { id: string; folder: string } | null
}

// The request belongs to the sign-in attempt that made it, so a later sign-in
// from Settings in the same tab cannot complete a cancelled setup.
type StoredRequest = SetupRequest & { attemptId: string }

const readRequest = (): StoredRequest | null => {
  try {
    const raw = window.sessionStorage.getItem(SETUP_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<StoredRequest>
    if (typeof value.attemptId !== 'string' || !value.attemptId) return null
    return {
      attemptId: value.attemptId,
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

export const startOneDriveSetup = async () => {
  const request = await planOneDriveSetup()
  if (!request) throw new Error('Both workspaces already sync.')
  if (request.personalId) {
    await getWorkspaceProviders(request.personalId).oneDriveState.updateOneDriveFilePath(PERSONAL_ONEDRIVE_FOLDER)
  }
  const signInId = request.personalId ?? request.team!.id
  if (!request.personalId && request.team) {
    await getWorkspaceProviders(request.team.id).oneDriveState.updateOneDriveFilePath(request.team.folder)
  }
  const attemptId = beginProviderSignIn('onedrive')
  try {
    window.sessionStorage.setItem(SETUP_KEY, JSON.stringify({ ...request, attemptId }))
  } catch {
    // The sign-in still connects the workspace that starts it.
  }
  try {
    await getWorkspaceProviders(signInId).oneDriveAuth.startOneDriveAuth()
  } catch (error) {
    cancelProviderSignIn('onedrive', attemptId)
    discardOneDriveSetup()
    throw error
  }
}

// After the sign-in completed into one workspace, bind the other requested
// workspace to the same account. Returns whether a setup was in progress.
export const finishOneDriveSetup = async (signedInWorkspaceId: string, attemptId: string | null) => {
  const request = readRequest()
  discardOneDriveSetup()
  if (!request || !attemptId || request.attemptId !== attemptId) return false
  const signedIn = await getWorkspaceProviders(signedInWorkspaceId).oneDriveState.getOneDriveState()
  const team = request.team
  if (team && team.id !== signedInWorkspaceId && signedIn.connected && signedIn.accountId) {
    const providers = getWorkspaceProviders(team.id)
    if (!(await providers.sync.getActiveProviderId())) {
      await providers.oneDriveState.updateOneDriveFilePath(team.folder)
      await providers.oneDriveState.updateOneDriveState({
        connected: true,
        accountId: signedIn.accountId,
        accountEmail: signedIn.accountEmail,
        accountName: signedIn.accountName,
      })
      await providers.sync.setActiveProviderId('onedrive')
    }
  }
  return true
}
