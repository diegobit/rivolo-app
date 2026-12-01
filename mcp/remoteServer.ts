import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  authenticateMcpBearer,
  type AuthenticatedMcpBearer,
} from '../functions/_lib/mcpPersonalTokens.js'
import {
  authenticateMcpOAuthBearer,
  type AuthenticatedMcpOAuthBearer,
} from '../functions/_lib/mcpOAuth.js'
import {
  workspaceRoleLabel,
  type McpConnectionMemberWithCredential,
  type McpWorkspaceRole,
} from '../functions/_lib/mcpConnections.js'
import {
  McpWriteNotAppliedError,
  McpWriteOperationRepository,
  createIdempotentWriter,
  type NormalizedMcpWriteInput,
} from '../functions/_lib/mcpWriteIdempotency.js'
import {
  ProviderProfileRepository,
  type ProviderProfileMetadata,
} from '../functions/_lib/providerProfiles.js'
import {
  refreshDropboxAccessToken,
} from '../functions/_lib/dropboxOAuth.js'
import {
  refreshGoogleAccessToken,
} from '../functions/_lib/googleOAuth.js'
import { refreshOneDriveAccessToken, toPublicOneDriveError } from '../functions/_lib/oneDriveOAuth.js'
import { roomName } from '../functions/_lib/oneDriveNotebook.js'
import { relayFetch } from '../functions/_lib/oneDriveRelay.js'
import {
  createHostedDailyNotes,
  createHostedOneDriveNotes,
  type HostedDailyReadOptions,
} from './hostedDailyNotes.js'
import { createGoogleDriveNotesSource } from './googleDriveNotesSource.js'
import {
  createProviderAccessTokenCache,
  providerAccessTokenKey,
  type ProviderAccessToken,
  type ProviderAccessTokenGrant,
} from './providerAccessTokenCache.js'
import { ProviderWriteNotAppliedError } from './providerWriteErrors.js'
import { createDropboxNotesAdapter } from './providers/dropboxNotes.js'
import {
  registerReadTools,
  registerWorkspaceReadTools,
  type LoadNotes,
  type NotesSnapshot,
  type WorkspaceReadDescriptor,
  type WorkspaceReadOptions,
} from './readTools.js'
import {
  compactWriteResult,
  registerWorkspaceWriteTools,
  registerWriteTools,
  type AddToDayWriter,
  type CompactAddToDayWriterResult,
} from './writeTools.js'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import {
  createMcpBearerChallenge,
  DEFAULT_MCP_RESOURCE_URL,
  type McpOAuthMetadataConfig,
} from '../src/lib/mcpOAuthMetadata.js'
import type { DailyRemoteFile } from '../src/lib/notebookDays.js'

const SERVER_VERSION = '0.2.1'
const LEGACY_SERVER_INSTRUCTIONS =
  'Use this workspace for AI Technologies team notes and shared tasks. If the intended workspace is unclear, confirm it with the user before adding to the shared notebook.'

const JSON_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
}

type DropboxRefreshResult = Awaited<
  ReturnType<typeof refreshDropboxAccessToken>
>
type GoogleRefreshResult = Awaited<
  ReturnType<typeof refreshGoogleAccessToken>
>

export type RemoteMcpEnv = {
  MCP_DB: D1Database
  MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: string
  MCP_ALLOWED_ORIGINS?: string
  DROPBOX_CLIENT_ID: string
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  MCP_OAUTH_ISSUER_URL?: string
  MCP_RESOURCE_URL?: string
  ONEDRIVE_CLIENT_ID?: string
  ONEDRIVE_CLIENT_SECRET?: string
  ONEDRIVE_EVENTS?: DurableObjectNamespace
}

export type RemoteMcpProfilePrincipal = {
  mode: 'profile'
  profile: ProviderProfileMetadata
  providerRefreshToken: string
  scopes: ReadonlyArray<'notes:read' | 'notes:write'>
}

export type RemoteMcpConnectionPrincipal = {
  mode: 'connection'
  connectionId: string
  members: McpConnectionMemberWithCredential[]
  scopes: ReadonlyArray<'notes:read' | 'notes:write'>
}

export type RemoteMcpPrincipal =
  | RemoteMcpProfilePrincipal
  | RemoteMcpConnectionPrincipal

type ProfileCredential = {
  profile: ProviderProfileMetadata
  providerRefreshToken: string
}

type LegacyTestAuthResult = {
  profile: ProviderProfileMetadata
  providerRefreshToken: string
  token?: { scopes: ReadonlyArray<'notes:read' | 'notes:write'> }
  scopes?: ReadonlyArray<'notes:read' | 'notes:write'>
}

type RemoteMcpAuthResult =
  | AuthenticatedMcpBearer
  | AuthenticatedMcpOAuthBearer
  | LegacyTestAuthResult

export type RemoteMcpDependencies = {
  authenticate: (
    request: Request,
    env: RemoteMcpEnv,
  ) => Promise<RemoteMcpAuthResult | null>
  fetch: typeof fetch
  refreshDropbox: (
    refreshToken: string,
    env: Pick<RemoteMcpEnv, 'DROPBOX_CLIENT_ID'>,
  ) => Promise<DropboxRefreshResult>
  refreshGoogle: (
    refreshToken: string,
    env: Pick<
      RemoteMcpEnv,
      'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET'
    >,
  ) => Promise<GoogleRefreshResult>
  refreshOneDrive: typeof refreshOneDriveAccessToken
}

type RemoteCompactWriteResult = CompactAddToDayWriterResult & {
  source: unknown
  warnings?: string[]
  conflictRetries?: number
  status?: 'written' | 'attention'
  recovered?: boolean
  attention?: string
}

const bearerValue = (request: Request) =>
  request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1] ?? null

export const authenticateRemoteMcpBearer = async (
  request: Request,
  env: RemoteMcpEnv,
  authenticators = {
    personal: authenticateMcpBearer,
    oauth: authenticateMcpOAuthBearer,
  },
): Promise<RemoteMcpAuthResult | null> => {
  const bearer = bearerValue(request)
  if (bearer?.startsWith('rva_')) {
    return authenticators.oauth(request, env)
  }
  if (bearer?.startsWith('rvl_')) {
    return authenticators.personal(request, env)
  }
  return null
}

const defaultDependencies: RemoteMcpDependencies = {
  authenticate: (request, env) => authenticateRemoteMcpBearer(request, env),
  fetch,
  refreshDropbox: refreshDropboxAccessToken,
  refreshGoogle: refreshGoogleAccessToken,
  refreshOneDrive: refreshOneDriveAccessToken,
}

const jsonResponse = (payload: unknown, status: number, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...Object.fromEntries(new Headers(headers)) },
  })

const oauthMetadataConfig = (env: RemoteMcpEnv): McpOAuthMetadataConfig => ({
  issuerUrl: env.MCP_OAUTH_ISSUER_URL,
  resourceUrl: env.MCP_RESOURCE_URL,
})

const unauthorizedResponse = (env: RemoteMcpEnv) =>
  jsonResponse(
    { error: 'MCP bearer authentication required.' },
    401,
    { 'WWW-Authenticate': createMcpBearerChallenge(oauthMetadataConfig(env)) },
  )

const unsupportedProtocolVersion = (request: Request) => {
  const protocolVersion = request.headers.get('mcp-protocol-version')
  if (
    protocolVersion === null ||
    SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)
  ) {
    return null
  }
  const versionLabel = /^[A-Za-z0-9._-]{1,32}$/.test(protocolVersion)
    ? protocolVersion
    : 'unsupported'
  return jsonResponse(
    {
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: `Bad Request: Unsupported protocol version: ${versionLabel} (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')})`,
      },
      id: null,
    },
    400,
  )
}

const validateOrigin = (request: Request, env: RemoteMcpEnv) => {
  const origin = request.headers.get('Origin')
  if (!origin) return true
  const configured = (env.MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  return new Set([new URL(env.MCP_RESOURCE_URL || DEFAULT_MCP_RESOURCE_URL).origin, ...configured]).has(origin)
}

const hasScope = (
  principal: RemoteMcpPrincipal,
  scope: RemoteMcpPrincipal['scopes'][number],
) => principal.scopes.includes(scope)

const toPrincipal = (auth: RemoteMcpAuthResult): RemoteMcpPrincipal => {
  const scopes =
    'token' in auth && auth.token
      ? auth.token.scopes
      : 'scopes' in auth && auth.scopes
        ? auth.scopes
        : []
  if ('mode' in auth && auth.mode === 'connection') {
    return {
      mode: 'connection',
      connectionId: auth.connectionId,
      members: auth.members,
      scopes,
    }
  }
  return {
    mode: 'profile',
    profile: auth.profile,
    providerRefreshToken: auth.providerRefreshToken,
    scopes,
  }
}

// Lives for the isolate, shared by requests that already passed MCP auth.
const providerAccessTokens = createProviderAccessTokenCache()

type ProviderAccessTokens = {
  get: () => Promise<ProviderAccessToken>
  reject: (accessToken: string) => Promise<void>
}

const cachedProviderAccessTokens = (
  auth: ProfileCredential,
  load: () => Promise<ProviderAccessTokenGrant>,
): ProviderAccessTokens => {
  let key: Promise<string> | undefined
  const cacheKey = () =>
    (key ??= providerAccessTokenKey(
      auth.profile.profileId,
      auth.providerRefreshToken,
    ))
  return {
    get: async () => providerAccessTokens.get(await cacheKey(), load),
    reject: async (accessToken) =>
      providerAccessTokens.reject(await cacheKey(), accessToken),
  }
}

const fetchWithAccessToken = (
  providerFetch: typeof fetch,
  accessToken: string,
  input: string | URL,
  init: RequestInit,
) => {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${accessToken}`)
  return providerFetch(input, { ...init, headers })
}

const authorizedFetch = (
  accessTokens: ProviderAccessTokens,
  providerFetch: typeof fetch,
) => async (input: string | URL, init: RequestInit = {}) => {
  const send = (accessToken: string) => fetchWithAccessToken(providerFetch, accessToken, input, init)

  const token = await accessTokens.get()
  const response = await send(token.accessToken)
  if (response.status !== 401 || !token.cached) return response

  // A cached token can be revoked or expire early. A 401 means the provider
  // did not apply the request, so refresh once and send it again.
  await response.body?.cancel().catch(() => undefined)
  await accessTokens.reject(token.accessToken)
  return send((await accessTokens.get()).accessToken)
}

const loadDropboxAccessToken = (
  auth: ProfileCredential,
  env: RemoteMcpEnv,
  dependencies: RemoteMcpDependencies,
) => () =>
  dependencies
    .refreshDropbox(auth.providerRefreshToken, env)
    .then(async (token) => {
      if (
        token.refresh_token
        && token.refresh_token !== auth.providerRefreshToken
      ) {
        await new ProviderProfileRepository(
          env.MCP_DB,
          env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
        ).updateCredential(auth.profile.profileId, token.refresh_token)
      }
      return {
        accessToken: token.access_token,
        expiresInSeconds: token.expires_in,
      }
    })
    .catch(() => {
      throw new Error('Dropbox authorization failed. Reconnect Dropbox in Rivolo.')
    })

const loadGoogleAccessToken = (
  auth: ProfileCredential,
  env: RemoteMcpEnv,
  dependencies: RemoteMcpDependencies,
) => () =>
  dependencies
    .refreshGoogle(auth.providerRefreshToken, env)
    .then((token) => ({
      accessToken: token.access_token,
      expiresInSeconds: token.expires_in,
    }))
    .catch(() => {
      throw new Error(
        'Google Drive authorization failed. Reconnect Google Drive in Rivolo.',
      )
    })

const createOneDriveAccessToken = (
  auth: ProfileCredential,
  env: RemoteMcpEnv,
  dependencies: RemoteMcpDependencies,
) => {
  let accessToken: Promise<string> | undefined
  return () => accessToken ??= (async () => {
    const { ONEDRIVE_CLIENT_ID, ONEDRIVE_CLIENT_SECRET } = env
    if (!ONEDRIVE_CLIENT_ID || !ONEDRIVE_CLIENT_SECRET) {
      throw new Error('OneDrive Agent access is temporarily unavailable.')
    }
    const token = await dependencies
      .refreshOneDrive(auth.providerRefreshToken, { ONEDRIVE_CLIENT_ID, ONEDRIVE_CLIENT_SECRET })
      .catch((error: unknown) => {
        if (toPublicOneDriveError(error).status === 401) {
          throw new Error('OneDrive authorization expired. Reconnect OneDrive and enable Agent access again in Rivolo.')
        }
        throw new Error('OneDrive authorization is temporarily unavailable. Retry the request.')
      })
    await new ProviderProfileRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    ).updateCredential(auth.profile.profileId, token.refresh_token ?? auth.providerRefreshToken)
    return token.access_token
  })()
}

const publishOneDriveDay = async (
  relay: RemoteMcpEnv['ONEDRIVE_EVENTS'],
  folder: string,
  dayId: string,
  file: DailyRemoteFile,
) => {
  try {
    if (!relay) throw new Error('Missing relay binding.')
    const room = await roomName(`daily:${folder}`)
    const channel = relay.get(relay.idFromName(room))
    const response = await relayFetch(channel, '/publish', {
      method: 'POST',
      body: JSON.stringify({ type: 'day-changed', dayId, item: file.ref, revision: file.revision, sender: '' }),
    })
    if (!response.ok) throw new Error('The relay rejected the update.')
  } catch {
    console.warn('[mcp-onedrive] Could not notify subscribers of a committed day.')
  }
}

const compactProviderResult = (
  result: Parameters<typeof compactWriteResult>[0] & Record<string, unknown>,
): RemoteCompactWriteResult =>
  compactWriteResult(result) as RemoteCompactWriteResult

type NotesRuntime = {
  loadNotes: (options?: HostedDailyReadOptions) => Promise<NotesSnapshot>
  addToDay: AddToDayWriter<RemoteCompactWriteResult>
}

const createNotesRuntime = (
  auth: ProfileCredential,
  env: RemoteMcpEnv,
  dependencies: RemoteMcpDependencies,
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): NotesRuntime => {
  const providerFetch = dependencies.fetch

  if (auth.profile.provider === 'onedrive') {
    const { target: { folder }, providerAccountId, providerName } = auth.profile
    const token = createOneDriveAccessToken(auth, env, dependencies)
    const notes = createHostedOneDriveNotes(folder, {
      authorizedFetch: async (url, init) =>
        fetchWithAccessToken(providerFetch, await token(), url, { ...init, redirect: 'manual' }),
      accountKey: async () => providerAccountId,
      fetch: providerFetch,
    }, providerName ? `Agent · ${providerName}` : 'Agent', async (dayId, file) => {
      const notification = publishOneDriveDay(env.ONEDRIVE_EVENTS, folder, dayId, file)
      if (ctx) ctx.waitUntil(notification)
      else await notification
    })
    return { loadNotes: notes.loadNotes, addToDay: async (input) => compactProviderResult(await notes.add(input)) }
  }

  const loadToken = auth.profile.provider === 'dropbox'
    ? loadDropboxAccessToken(auth, env, dependencies)
    : loadGoogleAccessToken(auth, env, dependencies)
  const fetchForProfile = authorizedFetch(cachedProviderAccessTokens(auth, loadToken), providerFetch)

  if (auth.profile.dailyFolderId) {
    const notes = createHostedDailyNotes(auth.profile.provider, auth.profile.dailyFolderId, fetchForProfile)
    return { loadNotes: notes.loadNotes, addToDay: async (input) => compactProviderResult(await notes.add(input)) }
  }
  if (auth.profile.provider === 'dropbox') {
    const adapter = createDropboxNotesAdapter({
      authorizedFetch: fetchForProfile,
      path: auth.profile.target.path,
    })
    return {
      loadNotes: adapter.loadNotes,
      addToDay: async (input) => compactProviderResult(await adapter.addToDay(input)),
    }
  }

  const source = createGoogleDriveNotesSource(fetchForProfile, auth.profile.target)
  return {
    loadNotes: source.read,
    addToDay: async (input) => compactProviderResult(await source.addToDay(input)),
  }
}

const createDurableWriter = (
  profileId: string,
  env: RemoteMcpEnv,
  writer: AddToDayWriter<RemoteCompactWriteResult>,
) =>
  createIdempotentWriter(
    new McpWriteOperationRepository(env.MCP_DB),
    profileId,
    async (input: NormalizedMcpWriteInput) => {
      try {
        return await writer(input)
      } catch (error) {
        if (error instanceof ProviderWriteNotAppliedError) {
          throw new McpWriteNotAppliedError(error.message, { cause: error })
        }
        throw error
      }
    },
  )

const descriptorForMember = (
  member: McpConnectionMemberWithCredential,
): WorkspaceReadDescriptor => {
  const { profile } = member
  const target =
    profile.provider === 'onedrive'
      ? profile.target.folderName
      : profile.provider === 'dropbox'
        ? profile.target.path
        : profile.target.fileName
  return {
    workspace: member.role,
    label: workspaceRoleLabel(member.role),
    provider: profile.provider,
    account: profile.providerEmail ?? profile.providerName ?? null,
    target,
    time_zone: profile.timeZone,
    format: profile.provider === 'onedrive' || profile.dailyFolderId ? 'daily' : 'single-file',
  }
}

const buildServerInstructions = (principal: RemoteMcpPrincipal): string => {
  if (principal.mode === 'profile') return LEGACY_SERVER_INSTRUCTIONS
  const roles = principal.members.map((member) => member.role)
  const hasPersonal = roles.includes('personal')
  const hasTeam = roles.includes('team')
  if (hasPersonal && hasTeam) {
    return 'This Rivolo connection has access to two notebooks: Personal (private notes) and Team (shared AI Technologies team notes). Call list_workspaces to inspect connected notebooks. Read and search tools accept workspace "personal", "team", or "all". Single-day reads and writes (get_day, add_to_day, add_to_today) require an explicit workspace ("personal" or "team"). If the intended destination is unclear, ask the user before adding content, especially before writing to the shared Team notebook.'
  }
  if (hasPersonal) {
    return 'This Rivolo connection has access to the Personal notebook only (private notes). Call list_workspaces to inspect connected notebooks.'
  }
  return 'This Rivolo connection has access to the Team notebook only (shared AI Technologies team notes). Call list_workspaces to inspect connected notebooks. If the intended destination is unclear, confirm it with the user before adding content to the shared Team notebook.'
}

export const handleRemoteMcpRequest = async (
  request: Request,
  env: RemoteMcpEnv,
  overrides: Partial<RemoteMcpDependencies> = {},
  ctx?: Pick<ExecutionContext, 'waitUntil'>,
): Promise<Response> => {
  const dependencies = { ...defaultDependencies, ...overrides }
  if (!validateOrigin(request, env)) {
    return jsonResponse({ error: 'Origin is not allowed.' }, 403)
  }

  let auth: RemoteMcpAuthResult | null
  try {
    auth = await dependencies.authenticate(request, env)
  } catch {
    return jsonResponse(
      { error: 'MCP authentication is temporarily unavailable.' },
      503,
    )
  }

  if (!auth) return unauthorizedResponse(env)

  const principal = toPrincipal(auth)

  const canRead = hasScope(principal, 'notes:read')
  const canWrite = hasScope(principal, 'notes:write')
  if (!canRead && !canWrite) {
    return jsonResponse({ error: 'MCP token has no usable scopes.' }, 403)
  }

  const protocolError = unsupportedProtocolVersion(request)
  if (protocolError) return protocolError

  if (request.method === 'GET') {
    return new Response('Method not allowed.', {
      status: 405,
      headers: {
        Allow: 'POST',
        'Cache-Control': 'no-store',
      },
    })
  }

  try {
    const server = new McpServer(
      {
        name: 'rivolo-ait',
        title: 'Rivolo for AI Technologies',
        version: SERVER_VERSION,
        description:
          principal.mode === 'connection' && principal.members.length > 1
            ? 'Rivolo daily notes for your Personal and AI Technologies Team workspaces.'
            : 'Rivolo is the shared daily notes workspace for the AI Technologies team.',
      },
      {
        instructions: buildServerInstructions(principal),
      },
    )

    if (principal.mode === 'profile') {
      const runtime = createNotesRuntime(principal, env, dependencies, ctx)
      if (canRead) registerReadTools(server, runtime.loadNotes as LoadNotes)
      if (canWrite) {
        registerWriteTools(
          server,
          createDurableWriter(principal.profile.profileId, env, runtime.addToDay),
          principal.profile.timeZone,
        )
      }
    } else {
      const descriptors = principal.members.map(descriptorForMember)
      const membersByRole = new Map<McpWorkspaceRole, McpConnectionMemberWithCredential>(
        principal.members.map((member) => [member.role, member]),
      )
      const runtimeCache = new Map<McpWorkspaceRole, NotesRuntime>()
      const runtimeFor = (role: McpWorkspaceRole): NotesRuntime => {
        const cached = runtimeCache.get(role)
        if (cached) return cached
        const member = membersByRole.get(role)
        if (!member) {
          throw new Error(`Workspace "${role}" is not enabled on this connection.`)
        }
        const created = createNotesRuntime(member, env, dependencies, ctx)
        runtimeCache.set(role, created)
        return created
      }

      if (canRead) {
        registerWorkspaceReadTools(server, {
          workspaces: descriptors,
          loadWorkspaceNotes: (workspace, options?: WorkspaceReadOptions) =>
            runtimeFor(workspace).loadNotes(options),
        })
      } else {
        server.registerTool(
          'list_workspaces',
          {
            title: 'List Workspaces',
            description: 'List the Rivolo notebooks available to this connection.',
            annotations: { readOnlyHint: true },
          },
          async () => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify({ workspaces: descriptors }, null, 2),
              },
            ],
          }),
        )
      }

      if (canWrite) {
        registerWorkspaceWriteTools(
          server,
          principal.members.map((member) => ({
            workspace: member.role,
            label: workspaceRoleLabel(member.role),
            timeZone: member.profile.timeZone,
            addToDay: createDurableWriter(
              member.profile.profileId,
              env,
              (input) => runtimeFor(member.role).addToDay(input),
            ),
          })),
        )
      }
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    })
    await server.connect(transport)
    return await transport.handleRequest(request)
  } catch {
    return jsonResponse(
      { error: 'The Rivolo MCP request could not be processed.' },
      500,
    )
  }
}
