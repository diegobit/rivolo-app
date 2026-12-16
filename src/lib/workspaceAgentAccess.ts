import type {
  AgentAccessEnableTarget,
  AgentAccessProfile,
  AgentAccessViewState,
} from './agentAccess'
import { DEFAULT_DROPBOX_PATH } from './dropbox'
import { DEFAULT_GOOGLE_DRIVE_FILE_NAME, getGoogleDrivePath } from './googleDriveState'
import type { SyncProviderId } from './syncState'
import type {
  WorkspaceColor,
  WorkspaceIcon,
  WorkspaceRecord,
  WorkspaceRegistry,
} from './workspaceRegistry'
import { getWorkspaceProviders } from './workspaceProviders'

export type WorkspaceAgentCandidate = {
  workspaceId: string
  workspaceKey: string
  label: string
  color: WorkspaceColor
  icon: WorkspaceIcon
  displayOrder: number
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

// Why a connected OneDrive notebook cannot be shared with agents yet. `offered`
// is whether this deployment allows it, or null until the server has answered.
export const oneDriveAgentAccessBlock = (folderId: string | null, offered: boolean | null) =>
  offered === null
    ? 'Checking whether Agent access is available for OneDrive.'
    : !offered
      ? 'Agent access to OneDrive is not available on this site yet.'
      : !folderId
        ? 'Sync OneDrive once so Rivolo can prepare the daily notebook folder.'
        : null

export const loadWorkspaceAgentCandidate = async (
  workspace: WorkspaceRecord,
  displayOrder: number,
  oneDriveAgentAccess: boolean | null = null,
): Promise<WorkspaceAgentCandidate> => {
  const providers = getWorkspaceProviders(workspace.id)
  const provider = await providers.sync.getActiveProviderId()
  const base = {
    workspaceId: workspace.id,
    workspaceKey: workspace.key,
    label: workspace.name,
    color: workspace.color,
    icon: workspace.icon,
    displayOrder,
  }

  if (!provider) {
    return {
      ...base,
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
      notReadyReason: `Connect cloud sync before including ${workspace.name}.`,
    }
  }

  const status = await providers.sync.getActiveProviderStatus()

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
      ...base,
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
        ? `Reconnect Dropbox before including ${workspace.name}.`
        : !savedPath
          ? 'Set a Dropbox path and sync once before enabling.'
          : null,
    }
  }

  if (provider === 'onedrive') {
    const state = await providers.oneDriveState.getOneDriveState()
    const { connected, folderId, accountId } = state
    const notReadyReason = connected
      ? oneDriveAgentAccessBlock(accountId && folderId, oneDriveAgentAccess)
      : `Reconnect OneDrive before including ${workspace.name}.`
    return {
      ...base,
      provider,
      connected,
      accountId: state.accountId,
      accountLabel: formatAccount(state.accountEmail, state.accountName),
      targetLabel: state.filePath,
      daily: true,
      dailyFolderId: folderId,
      offlineReady: Boolean(status.offlineReady),
      localDirty: Boolean(status.localDirty),
      // Kept when new access is off, so an existing grant still matches.
      enableTarget: connected && folderId && accountId ? { provider: 'onedrive', folder: folderId, accountId } : null,
      ready: notReadyReason === null,
      notReadyReason,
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
    ...base,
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
      ? `Reconnect Google Drive before including ${workspace.name}.`
      : !fileId
        ? 'Sync Google Drive once before including this notebook.'
        : null,
  }
}

export const loadWorkspaceAgentCandidates = async (
  registry: WorkspaceRegistry,
  oneDriveAgentAccess: boolean | null = null,
): Promise<WorkspaceAgentCandidate[]> =>
  Promise.all(
    registry.workspaces.map((workspace, displayOrder) =>
      loadWorkspaceAgentCandidate(workspace, displayOrder, oneDriveAgentAccess),
    ),
  )

export const candidateWorkspaceDescriptor = (candidate: WorkspaceAgentCandidate) => ({
  workspaceKey: candidate.workspaceKey,
  workspaceLabel: candidate.label,
  displayOrder: candidate.displayOrder,
})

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
  if (profile.provider === 'dropbox' && candidate.enableTarget.provider === 'dropbox') {
    return profile.target.path.toLowerCase() === candidate.enableTarget.path.toLowerCase()
  }
  if (profile.provider === 'google-drive' && candidate.enableTarget.provider === 'google-drive') {
    return (
      profile.target.fileId === candidate.enableTarget.fileId ||
      Boolean(
        profile.dailyFolderId &&
          candidate.enableTarget.dailyFolderId &&
          profile.dailyFolderId === candidate.enableTarget.dailyFolderId,
      )
    )
  }
  if (profile.provider === 'onedrive' && candidate.enableTarget.provider === 'onedrive') {
    // Graph spells the same drive in different cases.
    return profile.target.folder.toLowerCase() === candidate.enableTarget.folder.toLowerCase()
  }
  return false
}

export type LegacyProfileWorkspaceResolution = string | 'ambiguous' | null

export const resolveLegacyProfileWorkspaceKey = (
  profile: AgentAccessProfile,
  candidates: WorkspaceAgentCandidate[],
  markerWorkspace: string | null,
): LegacyProfileWorkspaceResolution => {
  const matches = candidates.filter((candidate) => profileMatchesCandidate(profile, candidate))
  if (matches.length === 1) return matches[0].workspaceKey
  if (matches.length > 1) return 'ambiguous'

  if (markerWorkspace) {
    const markerCandidate = candidates.find(
      (candidate) =>
        candidate.workspaceKey === markerWorkspace || candidate.workspaceId === markerWorkspace,
    )
    if (
      markerCandidate &&
      markerCandidate.provider === profile.provider &&
      (!markerCandidate.accountId ||
        markerCandidate.accountId === profile.providerAccountId)
    ) {
      return markerCandidate.workspaceKey
    }
  }

  if (candidates.length === 1) {
    const [only] = candidates
    if (
      only.provider === profile.provider &&
      (!only.accountId || only.accountId === profile.providerAccountId)
    ) {
      return only.workspaceKey
    }
  }
  return 'ambiguous'
}

const AGENT_ACCESS_WORKSPACE_KEY = 'rivolo.agent-access-workspace'

export const storedAgentAccessWorkspaceMarker = (): string | null => {
  try {
    return window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY)
  } catch {
    return null
  }
}

// Retires the legacy single-workspace browser marker once the server session
// reports workspace connections directly.
export const retireAgentAccessWorkspaceMarker = () => {
  try {
    window.localStorage.removeItem(AGENT_ACCESS_WORKSPACE_KEY)
  } catch {
    // Retried on the next load.
  }
}

// Records the owner before single-notebook Agent access is enabled. Throws
// when it cannot be stored, so access is never enabled without an owner.
// Returns a function that restores the previous owner if enabling fails.
export const claimAgentAccessWorkspace = (workspaceKey: string) => {
  const failure = new Error(
    'Rivolo could not save which workspace owns Agent access on this device. Allow site storage, then try again.',
  )
  let previous: string | null
  try {
    previous = window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY)
    window.localStorage.setItem(AGENT_ACCESS_WORKSPACE_KEY, workspaceKey)
    if (window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY) !== workspaceKey) {
      throw failure
    }
  } catch {
    throw failure
  }
  return () => {
    try {
      if (previous === null) window.localStorage.removeItem(AGENT_ACCESS_WORKSPACE_KEY)
      else window.localStorage.setItem(AGENT_ACCESS_WORKSPACE_KEY, previous)
    } catch {
      // The failed enable left no new ownership behind.
    }
  }
}

export const workspaceHasActiveAgentAccess = (
  view: AgentAccessViewState,
  workspaceKey: string,
  legacyWorkspaceKey: LegacyProfileWorkspaceResolution = null,
) => {
  if (view.state !== 'enabled') return false
  if (view.mode === 'connection') {
    return Boolean(view.members?.some((member) => member.workspaceKey === workspaceKey))
  }
  return legacyWorkspaceKey === workspaceKey || legacyWorkspaceKey === 'ambiguous'
}

export const workspaceAgentAccessDeleteWarning = (workspaceName: string) =>
  `“${workspaceName}” is included in Agent access. Deleting it also removes it from Agent access and revokes connected agents’ access to it.`

export const workspaceSyncSettingsUrl = (workspaceKey: string) => {
  const params = new URLSearchParams()
  params.set('tab', 'workspaces')
  params.set('workspace', workspaceKey)
  return `/settings?${params.toString()}#settings-sync`
}


export type WorkspaceDeleteAgentAccessInput = {
  workspaceKey: string
  workspaceName: string
  workspaceCount: number
  resolvedLegacyWorkspaceKey?: LegacyProfileWorkspaceResolution
  resolveLegacyWorkspaceKey?: (
    profile: AgentAccessProfile,
  ) => Promise<LegacyProfileWorkspaceResolution> | LegacyProfileWorkspaceResolution
  online: boolean
  view: AgentAccessViewState
  refresh: () => Promise<AgentAccessViewState>
  disable: () => Promise<boolean>
  disableWorkspace: (workspaceKey: string, workspaceLabel?: string) => Promise<boolean>
}

// Deletion must prove server-side Agent access is not left enabled for a
// workspace that no longer exists locally.
export const prepareWorkspaceDeleteAgentAccess = async (
  input: WorkspaceDeleteAgentAccessInput,
) => {
  // Always fetch authoritative server status before deleting — another tab or
  // device may have enabled Agent access after this tab cached "disabled".
  let view: AgentAccessViewState
  try {
    view = await input.refresh()
  } catch {
    view = {
      state: 'error',
      profile: null,
      connectionId: null,
      members: [],
      message: 'Agent access status could not be loaded.',
    }
  }
  if (!input.online) {
    throw new Error(
      'Agent access could not be checked while offline. Connect to the internet and try again before deleting this workspace.',
    )
  }
  if (view.state !== 'enabled' && view.state !== 'disabled') {
    throw new Error(
      'Agent access could not be verified. Refresh Settings and try again before deleting this workspace.',
    )
  }
  if (view.state === 'disabled') return

  if (view.mode === 'connection') {
    const member = view.members?.find((candidate) => candidate.workspaceKey === input.workspaceKey)
    if (!member) return
    const ok = await input.disableWorkspace(input.workspaceKey, input.workspaceName)
    if (!ok) {
      throw new Error('Agent access could not be updated. The workspace was not deleted.')
    }
    return
  }

  if (input.workspaceCount <= 1) return
  const resolvedLegacyWorkspaceKey = input.resolveLegacyWorkspaceKey
    ? await input.resolveLegacyWorkspaceKey(view.profile)
    : (input.resolvedLegacyWorkspaceKey ?? null)
  if (resolvedLegacyWorkspaceKey === null) {
    throw new Error(
      'Agent access ownership for this workspace is still being checked. Wait for Agent access details to load and try again before deleting it.',
    )
  }
  if (resolvedLegacyWorkspaceKey === 'ambiguous') {
    throw new Error(
      'Agent access ownership is ambiguous for this workspace. Disable Agent access before deleting it.',
    )
  }
  if (resolvedLegacyWorkspaceKey !== input.workspaceKey) return
  const ok = await input.disable()
  if (!ok) {
    throw new Error('Agent access could not be updated. The workspace was not deleted.')
  }
}
