import { connectionHeaders } from './connectionSlot'

export const RIVOLO_MCP_ENDPOINT =
  import.meta.env.VITE_MCP_ENDPOINT || 'https://mcp.rivolo.app/mcp'

export type AgentAccessWorkspaceDescriptor = {
  workspaceKey: string
  workspaceLabel: string
  displayOrder: number
}

type AgentAccessProfileBase = {
  profileId: string
  providerAccountId: string
  providerEmail: string | null
  providerName: string | null
  timeZone: string
  createdAt: string
  updatedAt: string
  revokedAt: string | null
  dailyFolderId?: string
}

export type AgentAccessProfile = AgentAccessProfileBase &
  (
    | {
        provider: 'dropbox'
        target: { path: string }
      }
    | {
        provider: 'google-drive'
        target: {
          fileId: string
          folderId: string | null
          fileName: string
        }
      }
    | {
        provider: 'onedrive'
        target: { folder: string; folderName: string }
      }
  )

export type AgentAccessConnectionMember = {
  workspaceKey: string
  workspaceLabel: string
  displayOrder: number
  profile: AgentAccessProfile
}

export type AgentAccessStatus =
  | { enabled: false }
  | {
      enabled: true
      mode?: 'profile'
      profile: AgentAccessProfile
    }
  | {
      enabled: true
      mode: 'connection'
      connectionId: string
      members: AgentAccessConnectionMember[]
      profile?: AgentAccessProfile
    }

export type AgentAccessViewState =
  | { state: 'loading'; profile: null; connectionId?: null; members?: []; message: null }
  | { state: 'disabled'; profile: null; connectionId?: null; members?: []; message: string | null }
  | {
      state: 'enabled'
      mode?: 'profile' | 'connection'
      profile: AgentAccessProfile
      connectionId?: string | null
      members?: AgentAccessConnectionMember[]
      message: string | null
    }
  | { state: 'error'; profile: null; connectionId?: null; members?: []; message: string }

export type AgentAccessEnableTarget =
  | { provider: 'dropbox'; path: string; dailyFolderId?: string }
  | { provider: 'google-drive'; fileId: string; dailyFolderId?: string }
  // The account the workspace syncs with. The server compares it to the sign-in.
  | { provider: 'onedrive'; folder: string; accountId: string }

export type AgentAccessSetupStart = {
  transactionId: string
  workspaces: AgentAccessWorkspaceDescriptor[]
  expiresAt: string
}

export type AgentAccessDailyTargetInput = {
  provider: 'dropbox' | 'google-drive'
  dailyFolderId: string
  workspaceKey?: string
}

type AgentAccessErrorPayload = {
  code?: unknown
  message?: unknown
}

export class AgentAccessRequestError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, code: string | null, message: string) {
    super(message)
    this.name = 'AgentAccessRequestError'
    this.status = status
    this.code = code
  }
}

const readResponse = async <T>(response: Response): Promise<T> => {
  const payload = (await response.json().catch(() => null)) as AgentAccessErrorPayload | null
  if (!response.ok) {
    throw new AgentAccessRequestError(
      response.status,
      typeof payload?.code === 'string' ? payload.code : null,
      typeof payload?.message === 'string' ? payload.message : 'Agent access request failed.',
    )
  }
  return payload as T
}

export const getAgentAccessStatus = async (): Promise<AgentAccessStatus> => {
  const response = await fetch('/api/mcp/status', {
    cache: 'no-store',
    credentials: 'include',
  })
  return readResponse<AgentAccessStatus>(response)
}

const enableRequestBody = (
  target: AgentAccessEnableTarget,
  timeZone: string,
  stage?: {
    transactionId: string
    workspace: AgentAccessWorkspaceDescriptor
  },
) => {
  const base =
    target.provider === 'dropbox'
      ? { timeZone, dailyFolderId: target.dailyFolderId, target: { path: target.path } }
      : target.provider === 'onedrive'
        ? { timeZone, accountId: target.accountId, target: { folder: target.folder } }
        : { timeZone, dailyFolderId: target.dailyFolderId, target: { fileId: target.fileId } }
  return stage
    ? {
        ...base,
        setupTransactionId: stage.transactionId,
        workspaceKey: stage.workspace.workspaceKey,
        workspaceLabel: stage.workspace.workspaceLabel,
        displayOrder: stage.workspace.displayOrder,
      }
    : base
}

// The profile copies the sign-in of the workspace that enables it.
export const enableAgentAccess = async (
  target: AgentAccessEnableTarget,
  timeZone: string,
  workspaceId?: string,
): Promise<Extract<AgentAccessStatus, { enabled: true; profile: AgentAccessProfile }>> => {
  const response = await fetch(`/api/${target.provider}/mcp-enable`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
      ...connectionHeaders(workspaceId),
    },
    body: JSON.stringify(enableRequestBody(target, timeZone)),
  })
  return readResponse<Extract<AgentAccessStatus, { enabled: true; profile: AgentAccessProfile }>>(
    response,
  )
}

export const startAgentAccessSetup = async (
  workspaces: AgentAccessWorkspaceDescriptor[],
): Promise<AgentAccessSetupStart> => {
  const response = await fetch('/api/mcp/setup/start', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
    },
    body: JSON.stringify({
      workspaces: workspaces.map(({ workspaceKey, workspaceLabel, displayOrder }) => ({
        workspaceKey,
        workspaceLabel,
        displayOrder,
      })),
    }),
  })
  return readResponse<AgentAccessSetupStart>(response)
}

export const stageAgentAccessWorkspace = async ({
  transactionId,
  workspace,
  workspaceId,
  target,
  timeZone,
}: {
  transactionId: string
  workspace: AgentAccessWorkspaceDescriptor
  workspaceId: string
  target: AgentAccessEnableTarget
  timeZone: string
}): Promise<{ staged: true }> => {
  const response = await fetch(`/api/${target.provider}/mcp-enable`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
      ...connectionHeaders(workspaceId),
    },
    body: JSON.stringify(enableRequestBody(target, timeZone, { transactionId, workspace })),
  })
  return readResponse<{ staged: true }>(response)
}

export const commitAgentAccessSetup = async (
  transactionId: string,
): Promise<Extract<AgentAccessStatus, { enabled: true; mode: 'connection' }>> => {
  const response = await fetch('/api/mcp/setup/commit', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
    },
    body: JSON.stringify({ transactionId }),
  })
  return readResponse<Extract<AgentAccessStatus, { enabled: true; mode: 'connection' }>>(response)
}

export const disableAgentAccess = async (
  input: { workspaceKey?: string } = {},
): Promise<AgentAccessStatus> => {
  const { workspaceKey } = input
  const response = await fetch('/api/mcp/disable', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'X-Requested-With': 'XmlHttpRequest',
      ...(workspaceKey
        ? { 'Content-Type': 'application/json' }
        : {}),
    },
    ...(workspaceKey ? { body: JSON.stringify({ workspaceKey }) } : {}),
  })
  return readResponse<AgentAccessStatus>(response)
}

export const agentAccessTargetLabel = (profile: AgentAccessProfile) =>
  profile.provider === 'dropbox'
    ? profile.target.path
    : profile.provider === 'onedrive' ? profile.target.folderName : profile.target.fileName

export const moveAgentAccessToDailyNotebook = async ({
  provider,
  dailyFolderId,
  workspaceKey,
}: AgentAccessDailyTargetInput) => {
  const response = await fetch('/api/mcp/daily-target', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XmlHttpRequest' },
    body: JSON.stringify({
      provider,
      folder: dailyFolderId,
      ...(workspaceKey ? { workspaceKey } : {}),
    }),
  })
  return readResponse<Extract<AgentAccessStatus, { enabled: true }>>(response)
}
