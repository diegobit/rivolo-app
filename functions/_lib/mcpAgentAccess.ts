import {
  isWorkspaceKey,
  McpConnectionRepository,
  McpSetupTransactionRepository,
  type McpConnectionMetadata,
  type WorkspaceKey,
} from './mcpConnections'
import { ONEDRIVE_FOLDER_ADDRESS } from './oneDriveOAuth'
import {
  ProviderProfileRepository,
  ProviderProfileValidationError,
  type ProviderProfileMetadata,
} from './providerProfiles'
import {
  clearTokenCookieHeader,
  createTokenCookieHeader,
  readStoredToken,
  type CookieConfig,
} from './tokenCookie'

export type McpAgentAccessEnv = {
  MCP_DB: D1Database
  MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: string
  MCP_PROFILE_SESSION_ENCRYPTION_KEY: string
  MCP_ALLOWED_ORIGINS?: string
}

type SetupStageFields = {
  setupTransactionId?: string
  workspaceKey?: WorkspaceKey
}

type DropboxEnableBody = SetupStageFields & {
  timeZone: string
  dailyFolderId?: string
  target: {
    path: string
  }
}

type GoogleDriveEnableBody = SetupStageFields & {
  timeZone: string
  dailyFolderId?: string
  target: {
    fileId: string
  }
}

// The daily notebook folder is the whole target, so there is no separate
// dailyFolderId as for the other providers.
type OneDriveEnableBody = SetupStageFields & {
  timeZone: string
  // The Microsoft account the workspace syncs with.
  accountId: string
  target: {
    folder: string
  }
}

export type McpSessionCookie =
  | { kind: 'profile'; profileId: string }
  | { kind: 'connection'; connectionId: string }

export type ActiveMcpSession =
  | { kind: 'profile'; profileId: string; profile: ProviderProfileMetadata }
  | { kind: 'connection'; connection: McpConnectionMetadata }

export const MCP_PROFILE_SESSION_COOKIE = 'rivolo_mcp_profile'
const MCP_PROFILE_SESSION_PATH = '/api/mcp'
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 400

export const MCP_SETUP_COOKIE = 'rivolo_mcp_setup'
const MCP_SETUP_COOKIE_PATH = '/api'
const SETUP_COOKIE_MAX_AGE_SECONDS = 60 * 10
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONNECTION_PREFIX = 'conn:'

const requiredText = (value: unknown, field: string, maxLength: number) => {
  if (typeof value !== 'string') {
    throw new ProviderProfileValidationError(`${field} must be a string.`)
  }
  const normalized = value.trim()
  if (!normalized || normalized.length > maxLength) {
    throw new ProviderProfileValidationError(`${field} is invalid.`)
  }
  return normalized
}

const validateTimeZone = (value: unknown) => {
  const timeZone = requiredText(value, 'timeZone', 64)
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format()
  } catch {
    throw new ProviderProfileValidationError('timeZone must be an IANA time zone.')
  }
  return timeZone
}

const dailyFolderId = (value: unknown, pattern: RegExp) => {
  if (value === undefined) return undefined
  const ref = requiredText(value, 'dailyFolderId', 512)
  if (!pattern.test(ref)) throw new ProviderProfileValidationError('dailyFolderId is invalid.')
  return ref
}

const parseSetupFields = (input: {
  setupTransactionId?: unknown
  workspaceKey?: unknown
} | null): SetupStageFields => {
  const hasTx = input?.setupTransactionId !== undefined
  const hasKey = input?.workspaceKey !== undefined
  if (!hasTx && !hasKey) return {}
  if (!hasTx || !hasKey) {
    throw new ProviderProfileValidationError(
      'setupTransactionId and workspaceKey must be provided together.',
    )
  }
  if (typeof input?.setupTransactionId !== 'string' || !UUID.test(input.setupTransactionId)) {
    throw new ProviderProfileValidationError('setupTransactionId is invalid.')
  }
  if (!isWorkspaceKey(input?.workspaceKey)) {
    throw new ProviderProfileValidationError('workspaceKey is invalid.')
  }
  return {
    setupTransactionId: input.setupTransactionId,
    workspaceKey: input.workspaceKey,
  }
}

export const parseDropboxEnableBody = (body: unknown): DropboxEnableBody => {
  const input = body as {
    timeZone?: unknown
    dailyFolderId?: unknown
    setupTransactionId?: unknown
    workspaceKey?: unknown
    target?: { path?: unknown }
  } | null
  const path = requiredText(input?.target?.path, 'target.path', 1024)
  if (
    !path.startsWith('/') ||
    path === '/' ||
    path.endsWith('/') ||
    path.includes('//') ||
    path.includes('\\')
  ) {
    throw new ProviderProfileValidationError(
      'target.path must be an absolute Dropbox file path.',
    )
  }
  return {
    ...parseSetupFields(input),
    timeZone: validateTimeZone(input?.timeZone),
    target: { path },
    dailyFolderId: dailyFolderId(input?.dailyFolderId, /^id:[A-Za-z0-9_-]+$/),
  }
}

export const parseGoogleDriveEnableBody = (body: unknown): GoogleDriveEnableBody => {
  const input = body as {
    timeZone?: unknown
    dailyFolderId?: unknown
    setupTransactionId?: unknown
    workspaceKey?: unknown
    target?: { fileId?: unknown }
  } | null
  return {
    ...parseSetupFields(input),
    timeZone: validateTimeZone(input?.timeZone),
    dailyFolderId: dailyFolderId(input?.dailyFolderId, /^[A-Za-z0-9_-]+$/),
    target: {
      fileId: requiredText(input?.target?.fileId, 'target.fileId', 512),
    },
  }
}

export const parseOneDriveEnableBody = (body: unknown): OneDriveEnableBody => {
  const input = body as {
    timeZone?: unknown
    setupTransactionId?: unknown
    workspaceKey?: unknown
    accountId?: unknown
    target?: { folder?: unknown }
  } | null
  const folder = requiredText(input?.target?.folder, 'target.folder', 512)
  if (!ONEDRIVE_FOLDER_ADDRESS.test(folder)) {
    throw new ProviderProfileValidationError('target.folder must be a OneDrive item address.')
  }
  return {
    ...parseSetupFields(input),
    timeZone: validateTimeZone(input?.timeZone),
    accountId: requiredText(input?.accountId, 'accountId', 512),
    target: { folder },
  }
}

export const mcpAllowedOrigins = (env: McpAgentAccessEnv) =>
  (env.MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)

export const mcpProfileRepository = (env: McpAgentAccessEnv) =>
  new ProviderProfileRepository(
    env.MCP_DB,
    env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
  )

export const mcpConnectionRepository = (env: McpAgentAccessEnv) =>
  new McpConnectionRepository(
    env.MCP_DB,
    env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
  )

export const mcpSetupTransactionRepository = (env: McpAgentAccessEnv) =>
  new McpSetupTransactionRepository(
    env.MCP_DB,
    env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
  )

export const mcpProfileSessionCookieConfig = (
  env: McpAgentAccessEnv,
): CookieConfig => ({
  name: MCP_PROFILE_SESSION_COOKIE,
  path: MCP_PROFILE_SESSION_PATH,
  secret: env.MCP_PROFILE_SESSION_ENCRYPTION_KEY,
  maxAgeSeconds: COOKIE_MAX_AGE_SECONDS,
  sameSite: 'Lax',
})

export const mcpSetupCookieConfig = (
  env: McpAgentAccessEnv,
): CookieConfig => ({
  name: MCP_SETUP_COOKIE,
  path: MCP_SETUP_COOKIE_PATH,
  secret: env.MCP_PROFILE_SESSION_ENCRYPTION_KEY,
  maxAgeSeconds: SETUP_COOKIE_MAX_AGE_SECONDS,
  sameSite: 'Lax',
})

export const createMcpProfileSessionCookie = (
  request: Request,
  env: McpAgentAccessEnv,
  profileId: string,
) => createTokenCookieHeader(request, mcpProfileSessionCookieConfig(env), profileId)

export const createMcpConnectionSessionCookie = (
  request: Request,
  env: McpAgentAccessEnv,
  connectionId: string,
) =>
  createTokenCookieHeader(
    request,
    mcpProfileSessionCookieConfig(env),
    `${CONNECTION_PREFIX}${connectionId}`,
  )

export const clearMcpProfileSessionCookie = (
  request: Request,
  env: McpAgentAccessEnv,
) => clearTokenCookieHeader(request, mcpProfileSessionCookieConfig(env))

export const createMcpSetupCookie = (
  request: Request,
  env: McpAgentAccessEnv,
  transactionId: string,
  browserToken: string,
) =>
  createTokenCookieHeader(
    request,
    mcpSetupCookieConfig(env),
    `${transactionId}:${browserToken}`,
  )

export const clearMcpSetupCookie = (
  request: Request,
  env: McpAgentAccessEnv,
) => clearTokenCookieHeader(request, mcpSetupCookieConfig(env))

export const readMcpSetupCookie = async (
  request: Request,
  env: McpAgentAccessEnv,
): Promise<{ transactionId: string; browserToken: string } | null> => {
  const value = await readStoredToken(request, mcpSetupCookieConfig(env))
  if (!value) return null
  const sep = value.indexOf(':')
  if (sep <= 0) return null
  const transactionId = value.slice(0, sep)
  const browserToken = value.slice(sep + 1)
  if (!UUID.test(transactionId) || !browserToken) return null
  return { transactionId, browserToken }
}

export const readMcpSession = async (
  request: Request,
  env: McpAgentAccessEnv,
): Promise<McpSessionCookie | null> => {
  const raw = await readStoredToken(request, mcpProfileSessionCookieConfig(env))
  if (!raw) return null
  if (raw.startsWith(CONNECTION_PREFIX)) {
    const connectionId = raw.slice(CONNECTION_PREFIX.length)
    return UUID.test(connectionId) ? { kind: 'connection', connectionId } : null
  }
  return UUID.test(raw) ? { kind: 'profile', profileId: raw } : null
}

export const readMcpProfileSession = async (request: Request, env: McpAgentAccessEnv) => {
  const session = await readMcpSession(request, env)
  return session?.kind === 'profile' ? session.profileId : null
}

export const readActiveMcpSession = async (
  request: Request,
  env: McpAgentAccessEnv,
): Promise<ActiveMcpSession | null> => {
  const session = await readMcpSession(request, env)
  if (!session) return null
  if (session.kind === 'connection') {
    const connection = await mcpConnectionRepository(env).getActive(session.connectionId)
    return connection ? { kind: 'connection', connection } : null
  }
  const repository = mcpProfileRepository(env)
  const [profile, credential] = await Promise.all([
    repository.getMetadata(session.profileId),
    repository.decryptCredential(session.profileId),
  ])
  return profile && !profile.revokedAt && credential
    ? { kind: 'profile', profileId: session.profileId, profile }
    : null
}

export const readActiveMcpProfileSession = async (
  request: Request,
  env: McpAgentAccessEnv,
) => {
  const session = await readActiveMcpSession(request, env)
  return session?.kind === 'profile' ? session.profileId : null
}

export const setCookieHeaders = (...cookies: string[]) => {
  const headers = new Headers()
  cookies.forEach((cookie) => headers.append('Set-Cookie', cookie))
  return headers
}
