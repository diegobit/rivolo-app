import { DEFAULT_MCP_RESOURCE_URL } from './mcpOAuthMetadata'
import { connectionHeaders } from './connectionSlot'

export const RIVOLO_MCP_ENDPOINT =
  import.meta.env.VITE_MCP_ENDPOINT || DEFAULT_MCP_RESOURCE_URL

export type AgentAccessWorkspaceRole = 'personal' | 'team'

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

export type AgentAccessMember = {
  role: AgentAccessWorkspaceRole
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
      members: AgentAccessMember[]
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
      members?: AgentAccessMember[]
      message: string | null
    }
  | { state: 'error'; profile: null; connectionId?: null; members?: []; message: string }

export type AgentAccessEnableTarget =
  | { provider: 'dropbox'; path: string; dailyFolderId?: string }
  | { provider: 'google-drive'; fileId: string; dailyFolderId?: string }
  | { provider: 'onedrive'; folder: string }

export type AgentAccessSetupStart = {
  transactionId: string
  roles: AgentAccessWorkspaceRole[]
  expiresAt: string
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
  setup?: { setupTransactionId: string; workspaceRole: AgentAccessWorkspaceRole },
) => {
  const base =
    target.provider === 'dropbox'
      ? { timeZone, dailyFolderId: target.dailyFolderId, target: { path: target.path } }
      : target.provider === 'google-drive'
        ? { timeZone, dailyFolderId: target.dailyFolderId, target: { fileId: target.fileId } }
        : { timeZone, target: { folder: target.folder } }
  return setup ? { ...base, ...setup } : base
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
  roles: AgentAccessWorkspaceRole[],
): Promise<AgentAccessSetupStart> => {
  const response = await fetch('/api/mcp/setup/start', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
    },
    body: JSON.stringify({ roles }),
  })
  return readResponse<AgentAccessSetupStart>(response)
}

export const stageAgentAccessTarget = async (
  target: AgentAccessEnableTarget,
  timeZone: string,
  workspaceId: string,
  setupTransactionId: string,
  workspaceRole: AgentAccessWorkspaceRole,
): Promise<{ staged: true }> => {
  const response = await fetch(`/api/${target.provider}/mcp-enable`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
      ...connectionHeaders(workspaceId),
    },
    body: JSON.stringify(
      enableRequestBody(target, timeZone, { setupTransactionId, workspaceRole }),
    ),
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
  role?: AgentAccessWorkspaceRole,
): Promise<AgentAccessStatus> => {
  const response = await fetch('/api/mcp/disable', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'X-Requested-With': 'XmlHttpRequest',
      ...(role ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(role ? { body: JSON.stringify({ role }) } : {}),
  })
  return readResponse<AgentAccessStatus>(response)
}

export const agentAccessTargetLabel = (profile: AgentAccessProfile) => {
  switch (profile.provider) {
    case 'dropbox': return profile.target.path
    case 'google-drive': return profile.target.fileName
    case 'onedrive': return profile.target.folderName
  }
}

export const moveAgentAccessToDailyNotebook = async (
  provider: 'dropbox' | 'google-drive',
  folder: string,
  role?: AgentAccessWorkspaceRole,
) => {
  const response = await fetch('/api/mcp/daily-target', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XmlHttpRequest' },
    body: JSON.stringify({ provider, folder, ...(role ? { role } : {}) }),
  })
  return readResponse<Extract<AgentAccessStatus, { enabled: true }>>(response)
}
