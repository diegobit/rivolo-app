import type {
  AgentAccessEnableTarget,
  AgentAccessProfile,
  AgentAccessWorkspaceRole,
} from './agentAccess'
import { DEFAULT_DROPBOX_PATH } from './dropbox'
import { DEFAULT_GOOGLE_DRIVE_FILE_NAME, getGoogleDrivePath } from './googleDriveState'
import type { SyncProviderId } from './syncState'
import { workspaceIdForRole, type WorkspaceRegistry } from './workspaceRegistry'
import {
  getWorkspaceProviders,
  workspaceRoleOf,
} from './workspaceRuntime'

export type WorkspaceAgentCandidate = {
  role: AgentAccessWorkspaceRole
  workspaceId: string
  label: 'Personal' | 'Team'
  provider: SyncProviderId | null
  connected: boolean
  accountId: string | null
  accountLabel: string | null
  targetLabel: string | null
  daily: boolean
  dailyFolderId: string | null
  offlineReady: boolean
  localDirty: boolean
  enableTarget: AgentAccessEnableTarget | null
  ready: boolean
  notReadyReason: string | null
}

const formatAccount = (email: string | null, name: string | null) => {
  if (name && email && name !== email) return `${name} · ${email}`
  return email ?? name ?? null
}

export const loadWorkspaceAgentCandidate = async (
  registry: WorkspaceRegistry,
  role: AgentAccessWorkspaceRole,
): Promise<WorkspaceAgentCandidate> => {
  const workspaceId = workspaceIdForRole(registry, role)
  const label: 'Personal' | 'Team' = role === 'personal' ? 'Personal' : 'Team'
  const providers = getWorkspaceProviders(workspaceId)
  const provider = await providers.sync.getActiveProviderId()

  if (!provider) {
    return {
      role,
      workspaceId,
      label,
      provider: null,
      connected: false,
      accountId: null,
      accountLabel: null,
      targetLabel: null,
      daily: false,
      dailyFolderId: null,
      offlineReady: false,
      localDirty: false,
      enableTarget: null,
      ready: false,
      notReadyReason:
        role === 'personal'
          ? 'Kept on this device only. Connect cloud sync before including Personal.'
          : 'Not connected. Connect the shared OneDrive folder before including Team.',
    }
  }

  const status = await providers.sync.getActiveProviderStatus()

  if (provider === 'onedrive') {
    const state = await providers.oneDriveState.getOneDriveState()
    const folder = state.migrationStatus === 'complete' ? state.folderId : null
    const connected = state.connected
    const enableTarget: AgentAccessEnableTarget | null =
      connected && folder ? { provider: 'onedrive', folder } : null
    return {
      role,
      workspaceId,
      label,
      provider,
      connected,
      accountId: state.accountId,
      accountLabel: formatAccount(state.accountEmail, state.accountName),
      targetLabel: status.targetName ?? state.filePath ?? null,
      daily: true,
      dailyFolderId: folder,
      offlineReady: Boolean(status.offlineReady),
      localDirty: Boolean(status.localDirty),
      enableTarget,
      ready: Boolean(enableTarget),
      notReadyReason: !connected
        ? 'Reconnect OneDrive before including this notebook.'
        : !folder
          ? 'Sync OneDrive once so its daily notebook folder is ready.'
          : null,
    }
  }

  if (provider === 'dropbox') {
    const state = await providers.dropboxState.getDropboxState()
    const savedPath = state.filePath?.trim() || DEFAULT_DROPBOX_PATH
    const daily = Boolean(status.daily)
    const dailyFolderId = daily ? status.notebookChannel ?? null : null
    const connected = state.connected
    const enableTarget: AgentAccessEnableTarget | null =
      connected && savedPath
        ? {
            provider: 'dropbox',
            path: savedPath,
            ...(dailyFolderId ? { dailyFolderId } : {}),
          }
        : null
    return {
      role,
      workspaceId,
      label,
      provider,
      connected,
      accountId: state.accountId,
      accountLabel: formatAccount(state.accountEmail, state.accountName),
      targetLabel: daily ? status.targetName ?? savedPath : savedPath,
      daily,
      dailyFolderId,
      offlineReady: Boolean(status.offlineReady),
      localDirty: Boolean(status.localDirty),
      enableTarget,
      ready: Boolean(enableTarget),
      notReadyReason: !connected
        ? 'Reconnect Dropbox before including this notebook.'
        : !savedPath
          ? 'Set a Dropbox path and sync once before enabling.'
          : null,
    }
  }

  const state = await providers.googleDriveState.getGoogleDriveState()
  const savedName = state.fileName?.trim() || DEFAULT_GOOGLE_DRIVE_FILE_NAME
  const daily = Boolean(status.daily)
  const dailyFolderId = daily ? status.notebookChannel ?? null : null
  const fileId = state.fileId ?? dailyFolderId
  const connected = state.connected
  const enableTarget: AgentAccessEnableTarget | null =
    connected && fileId
      ? {
          provider: 'google-drive',
          fileId,
          ...(dailyFolderId ? { dailyFolderId } : {}),
        }
      : null
  return {
    role,
    workspaceId,
    label,
    provider,
    connected,
    accountId: state.accountId,
    accountLabel: formatAccount(state.accountEmail, state.accountName),
    targetLabel: daily
      ? status.targetName ?? getGoogleDrivePath(savedName)
      : getGoogleDrivePath(savedName),
    daily,
    dailyFolderId,
    offlineReady: Boolean(status.offlineReady),
    localDirty: Boolean(status.localDirty),
    enableTarget,
    ready: Boolean(enableTarget),
    notReadyReason: !connected
      ? 'Reconnect Google Drive before including this notebook.'
      : !fileId
        ? 'Sync Google Drive once before including this notebook.'
        : null,
  }
}

export const loadWorkspaceAgentCandidates = async (
  registry: WorkspaceRegistry,
): Promise<Record<AgentAccessWorkspaceRole, WorkspaceAgentCandidate>> => {
  const [personal, team] = await Promise.all([
    loadWorkspaceAgentCandidate(registry, 'personal'),
    loadWorkspaceAgentCandidate(registry, 'team'),
  ])
  return { personal, team }
}

export const profileMatchesCandidate = (
  profile: AgentAccessProfile,
  candidate: WorkspaceAgentCandidate,
): boolean => {
  if (!candidate.connected || candidate.provider !== profile.provider || !candidate.enableTarget) {
    return false
  }
  if (candidate.accountId && candidate.accountId !== profile.providerAccountId) {
    return false
  }
  if (profile.provider === 'onedrive' && candidate.enableTarget.provider === 'onedrive') {
    return profile.target.folder === candidate.enableTarget.folder
  }
  if (profile.provider === 'dropbox' && candidate.enableTarget.provider === 'dropbox') {
    return profile.target.path.toLowerCase() === candidate.enableTarget.path.toLowerCase()
  }
  if (profile.provider === 'google-drive' && candidate.enableTarget.provider === 'google-drive') {
    return (
      profile.target.fileId === candidate.enableTarget.fileId ||
      Boolean(profile.dailyFolderId && profile.dailyFolderId === candidate.enableTarget.dailyFolderId)
    )
  }
  return false
}

export type LegacyProfileRoleResolution = AgentAccessWorkspaceRole | 'ambiguous'

export const resolveLegacyProfileRole = (
  profile: AgentAccessProfile,
  candidates: Record<AgentAccessWorkspaceRole, WorkspaceAgentCandidate>,
  registry: WorkspaceRegistry,
  markerWorkspaceId: string | null,
): LegacyProfileRoleResolution => {
  const personalMatches = profileMatchesCandidate(profile, candidates.personal)
  const teamMatches = profileMatchesCandidate(profile, candidates.team)
  if (personalMatches && !teamMatches) return 'personal'
  if (teamMatches && !personalMatches) return 'team'

  if (markerWorkspaceId) {
    const markerRole = workspaceRoleOf(registry, markerWorkspaceId)
    if (markerRole) {
      const candidate = candidates[markerRole]
      if (
        candidate.provider === profile.provider &&
        (!candidate.accountId || candidate.accountId === profile.providerAccountId)
      ) {
        return markerRole
      }
    }
  }
  return 'ambiguous'
}
