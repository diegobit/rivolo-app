import {
  isWorkspaceKey,
  McpConnectionRepository,
  type McpConnectionMemberWithCredential,
  type WorkspaceKey,
} from './mcpConnections'
import {
  ProviderProfileRepository,
  ProviderProfileValidationError,
  type ProviderProfileMetadata,
} from './providerProfiles'
import type { McpAgentAccessEnv } from './mcpAgentAccess'

export type McpBearerAuthEnv = Pick<
  McpAgentAccessEnv,
  'MCP_DB' | 'MCP_PROVIDER_TOKEN_ENCRYPTION_KEY'
>

export const MCP_PERSONAL_TOKEN_SCOPES = ['notes:read', 'notes:write'] as const

export type McpPersonalTokenMetadata = {
  tokenId: string
  name: string
  prefix: string
  scopes: Array<(typeof MCP_PERSONAL_TOKEN_SCOPES)[number]>
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
  workspaces?: WorkspaceKey[]
}

export type CreatedMcpPersonalToken = McpPersonalTokenMetadata & {
  token: string
}

export type AuthenticatedMcpProfileBearer = {
  mode: 'profile'
  profile: ProviderProfileMetadata
  token: McpPersonalTokenMetadata
  providerRefreshToken: string
}

export type AuthenticatedMcpConnectionBearer = {
  mode: 'connection'
  connectionId: string
  members: McpConnectionMemberWithCredential[]
  token: McpPersonalTokenMetadata
}

export type AuthenticatedMcpBearer =
  | AuthenticatedMcpProfileBearer
  | AuthenticatedMcpConnectionBearer

type McpPersonalTokenRow = {
  token_id: string
  name: string
  token_prefix: string
  scopes: string
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

type ConnectionTokenRow = McpPersonalTokenRow & {
  profile_id: string | null
  connection_id: string | null
  workspace_keys: string | null
}

type AuthenticatedTokenRow = McpPersonalTokenRow & {
  profile_id: string | null
  connection_id: string | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const TOKEN_PATTERN = /^rvl_[A-Za-z0-9_-]{43}$/
const TOKEN_PREFIX_LENGTH = 12
const TOKEN_NAME_MAX_LENGTH = 80
const LAST_USED_WRITE_INTERVAL_MS = 60 * 60 * 1000
const encoder = new TextEncoder()

export class McpPersonalTokenValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'McpPersonalTokenValidationError'
  }
}

export class McpBearerAuthenticationError extends Error {
  constructor() {
    super('MCP bearer authentication failed.')
    this.name = 'McpBearerAuthenticationError'
  }
}

const bytesToBase64Url = (bytes: Uint8Array) => {
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const bytesToHex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

const validateId = (value: string, field: string) => {
  if (!UUID.test(value)) {
    throw new McpPersonalTokenValidationError(`${field} is invalid.`)
  }
  return value
}

export const validateMcpPersonalTokenName = (value: unknown) => {
  if (typeof value !== 'string') {
    throw new McpPersonalTokenValidationError('name must be a string.')
  }
  const name = value.trim()
  const hasControlCharacter = [...name].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 || codePoint === 127
  })
  if (!name || name.length > TOKEN_NAME_MAX_LENGTH || hasControlCharacter) {
    throw new McpPersonalTokenValidationError('name is invalid.')
  }
  return name
}

const hashToken = async (token: string) => {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token))
  return bytesToHex(new Uint8Array(digest))
}

const createTokenSecret = () => {
  const random = crypto.getRandomValues(new Uint8Array(32))
  return `rvl_${bytesToBase64Url(random)}`
}

const parseScopes = (value: string): McpPersonalTokenMetadata['scopes'] =>
  value
    .split(/\s+/)
    .filter(
      (scope): scope is McpPersonalTokenMetadata['scopes'][number] =>
        MCP_PERSONAL_TOKEN_SCOPES.includes(
          scope as McpPersonalTokenMetadata['scopes'][number],
        ),
    )

const parseWorkspaceKeys = (value: string | null): WorkspaceKey[] | undefined => {
  if (!value) return undefined
  const keys = [...new Set(value.split(','))].filter((key) => isWorkspaceKey(key))
  return keys.length ? keys : undefined
}

const toMetadata = (
  row: McpPersonalTokenRow,
  workspaces?: WorkspaceKey[],
): McpPersonalTokenMetadata => ({
  tokenId: row.token_id,
  name: row.name,
  prefix: row.token_prefix,
  scopes: parseScopes(row.scopes),
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
  revokedAt: row.revoked_at,
  ...(workspaces ? { workspaces } : {}),
})

export class McpPersonalTokenRepository {
  constructor(
    private readonly db: D1Database,
    private readonly now: () => Date = () => new Date(),
    private readonly createId: () => string = () => crypto.randomUUID(),
    private readonly createSecret: () => string = createTokenSecret,
  ) {}

  async create(profileId: string, rawName: unknown): Promise<CreatedMcpPersonalToken> {
    const name = validateMcpPersonalTokenName(rawName)
    const token = this.createSecret()
    if (!TOKEN_PATTERN.test(token)) {
      throw new Error('Personal token generator returned an invalid token.')
    }
    const tokenHash = await hashToken(token)
    const timestamp = this.now().toISOString()
    const row = await this.db
      .prepare(
        `INSERT INTO mcp_personal_tokens (
          token_id,
          profile_id,
          connection_id,
          name,
          token_hash,
          token_prefix,
          scopes,
          created_at,
          last_used_at,
          revoked_at
        )
        SELECT ?, profile_id, NULL, ?, ?, ?, ?, ?, NULL, NULL
        FROM mcp_provider_profiles
        WHERE profile_id = ?
          AND revoked_at IS NULL
          AND encrypted_refresh_token <> ''
        RETURNING token_id, name, token_prefix, scopes, created_at, last_used_at, revoked_at`,
      )
      .bind(
        this.createId(),
        name,
        tokenHash,
        token.slice(0, TOKEN_PREFIX_LENGTH),
        MCP_PERSONAL_TOKEN_SCOPES.join(' '),
        timestamp,
        validateId(profileId, 'profileId'),
      )
      .first<McpPersonalTokenRow>()

    if (!row) {
      throw new McpPersonalTokenValidationError('Profile is not active.')
    }
    return { ...toMetadata(row), token }
  }

  async createForConnection(
    connectionId: string,
    rawName: unknown,
  ): Promise<CreatedMcpPersonalToken> {
    const validConnectionId = validateId(connectionId, 'connectionId')
    const name = validateMcpPersonalTokenName(rawName)
    const token = this.createSecret()
    if (!TOKEN_PATTERN.test(token)) {
      throw new Error('Personal token generator returned an invalid token.')
    }
    const tokenHash = await hashToken(token)
    const timestamp = this.now().toISOString()

    const activeKeysResult = await this.db
      .prepare(
        `SELECT member.workspace_key
        FROM mcp_connection_members AS member
        INNER JOIN mcp_provider_profiles AS profile
          ON profile.profile_id = member.profile_id
        WHERE member.connection_id = ?
          AND member.revoked_at IS NULL
          AND profile.revoked_at IS NULL
          AND profile.encrypted_refresh_token <> ''
        ORDER BY member.display_order ASC, member.workspace_key ASC`,
      )
      .bind(validConnectionId)
      .all<{ workspace_key: WorkspaceKey }>()
    const activeKeys = (activeKeysResult.results ?? []).map((item) => item.workspace_key)
    if (activeKeys.length === 0) {
      throw new McpPersonalTokenValidationError('Agent access is not active.')
    }

    const row = await this.db
      .prepare(
        `INSERT INTO mcp_personal_tokens (
          token_id,
          profile_id,
          connection_id,
          name,
          token_hash,
          token_prefix,
          scopes,
          created_at,
          last_used_at,
          revoked_at
        )
        SELECT ?, NULL, conn.connection_id, ?, ?, ?, ?, ?, NULL, NULL
        FROM mcp_connections AS conn
        WHERE conn.connection_id = ?
          AND conn.revoked_at IS NULL
          AND EXISTS (
            SELECT 1
            FROM mcp_connection_members AS member
            INNER JOIN mcp_provider_profiles AS profile
              ON profile.profile_id = member.profile_id
            WHERE member.connection_id = conn.connection_id
              AND member.revoked_at IS NULL
              AND profile.revoked_at IS NULL
              AND profile.encrypted_refresh_token <> ''
          )
        RETURNING token_id, name, token_prefix, scopes, created_at, last_used_at, revoked_at`,
      )
      .bind(
        this.createId(),
        name,
        tokenHash,
        token.slice(0, TOKEN_PREFIX_LENGTH),
        MCP_PERSONAL_TOKEN_SCOPES.join(' '),
        timestamp,
        validConnectionId,
      )
      .first<McpPersonalTokenRow>()

    if (!row) {
      throw new McpPersonalTokenValidationError('Agent access is not active.')
    }
    return { ...toMetadata(row, activeKeys), token }
  }

  async list(profileId: string): Promise<McpPersonalTokenMetadata[]> {
    const result = await this.db
      .prepare(
        `SELECT token_id, name, token_prefix, scopes, created_at, last_used_at, revoked_at
        FROM mcp_personal_tokens
        WHERE profile_id = ?
        ORDER BY created_at DESC`,
      )
      .bind(validateId(profileId, 'profileId'))
      .all<McpPersonalTokenRow>()

    return result.results.map((row) => toMetadata(row))
  }

  async listForConnection(connectionId: string): Promise<McpPersonalTokenMetadata[]> {
    const validId = validateId(connectionId, 'connectionId')
    const result = await this.db
      .prepare(
        `WITH active_self AS (
          SELECT member.workspace_key, member.profile_id
          FROM mcp_connection_members AS member
          INNER JOIN mcp_provider_profiles AS profile
            ON profile.profile_id = member.profile_id
          WHERE member.connection_id = ?
            AND member.revoked_at IS NULL
            AND profile.revoked_at IS NULL
            AND profile.encrypted_refresh_token <> ''
        )
        SELECT
          token.token_id,
          token.profile_id,
          token.connection_id,
          token.name,
          token.token_prefix,
          token.scopes,
          token.created_at,
          token.last_used_at,
          token.revoked_at,
          CASE
            WHEN token.connection_id IS NOT NULL THEN (
              SELECT group_concat(m.workspace_key, ',')
              FROM mcp_connection_members AS m
              INNER JOIN mcp_provider_profiles AS p
                ON p.profile_id = m.profile_id
              WHERE m.connection_id = token.connection_id
                AND m.revoked_at IS NULL
                AND p.revoked_at IS NULL
                AND p.encrypted_refresh_token <> ''
            )
            ELSE (
              SELECT self.workspace_key
              FROM active_self AS self
              WHERE self.profile_id = token.profile_id
              LIMIT 1
            )
          END AS workspace_keys
        FROM mcp_personal_tokens AS token
        WHERE token.connection_id = ?
          OR (
            token.revoked_at IS NULL
            AND token.profile_id IN (SELECT profile_id FROM active_self)
          )
          OR (
            token.revoked_at IS NULL
            AND token.connection_id IS NOT NULL
            AND token.connection_id <> ?
            AND EXISTS (
              SELECT 1 FROM mcp_connection_members AS m
              INNER JOIN mcp_provider_profiles AS p ON p.profile_id = m.profile_id
              WHERE m.connection_id = token.connection_id
                AND m.revoked_at IS NULL
                AND p.revoked_at IS NULL
                AND p.encrypted_refresh_token <> ''
            )
            AND NOT EXISTS (
              SELECT 1 FROM mcp_connection_members AS m
              INNER JOIN mcp_provider_profiles AS p ON p.profile_id = m.profile_id
              WHERE m.connection_id = token.connection_id
                AND m.revoked_at IS NULL
                AND p.revoked_at IS NULL
                AND p.encrypted_refresh_token <> ''
                AND m.profile_id NOT IN (SELECT profile_id FROM active_self)
            )
          )
        ORDER BY token.created_at DESC`,
      )
      .bind(validId, validId, validId)
      .all<ConnectionTokenRow>()

    const orderedKeysResult = await this.db
      .prepare(
        `SELECT member.workspace_key
        FROM mcp_connection_members AS member
        INNER JOIN mcp_provider_profiles AS profile
          ON profile.profile_id = member.profile_id
        WHERE member.connection_id = ?
          AND member.revoked_at IS NULL
          AND profile.revoked_at IS NULL
          AND profile.encrypted_refresh_token <> ''
        ORDER BY member.display_order ASC, member.workspace_key ASC`,
      )
      .bind(validId)
      .all<{ workspace_key: WorkspaceKey }>()
    const order = new Map(
      (orderedKeysResult.results ?? []).map((row, index) => [row.workspace_key, index]),
    )
    return (result.results ?? []).map((row) => {
      const workspaces = parseWorkspaceKeys(row.workspace_keys)?.sort(
        (left, right) =>
          (order.get(left) ?? Number.MAX_SAFE_INTEGER) -
            (order.get(right) ?? Number.MAX_SAFE_INTEGER) ||
          left.localeCompare(right),
      )
      return toMetadata(row, workspaces)
    })
  }

  async revoke(profileId: string, tokenId: string): Promise<boolean> {
    const timestamp = this.now().toISOString()
    const result = await this.db
      .prepare(
        `UPDATE mcp_personal_tokens
        SET revoked_at = ?
        WHERE token_id = ? AND profile_id = ? AND revoked_at IS NULL`,
      )
      .bind(
        timestamp,
        validateId(tokenId, 'tokenId'),
        validateId(profileId, 'profileId'),
      )
      .run()

    return result.meta.changes > 0
  }

  async revokeForConnection(connectionId: string, tokenId: string): Promise<boolean> {
    const validConnectionId = validateId(connectionId, 'connectionId')
    const validTokenId = validateId(tokenId, 'tokenId')
    const timestamp = this.now().toISOString()
    const result = await this.db
      .prepare(
        `UPDATE mcp_personal_tokens
        SET revoked_at = ?
        WHERE token_id = ?
          AND revoked_at IS NULL
          AND (
            connection_id = ?
            OR profile_id IN (
              SELECT member.profile_id
              FROM mcp_connection_members AS member
              INNER JOIN mcp_provider_profiles AS profile
                ON profile.profile_id = member.profile_id
              WHERE member.connection_id = ?
                AND member.revoked_at IS NULL
                AND profile.revoked_at IS NULL
                AND profile.encrypted_refresh_token <> ''
            )
            OR (
              connection_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM mcp_connection_members AS m
                INNER JOIN mcp_provider_profiles AS p ON p.profile_id = m.profile_id
                WHERE m.connection_id = mcp_personal_tokens.connection_id
                  AND m.revoked_at IS NULL
                  AND p.revoked_at IS NULL
                  AND p.encrypted_refresh_token <> ''
              )
              AND NOT EXISTS (
                SELECT 1 FROM mcp_connection_members AS m
                INNER JOIN mcp_provider_profiles AS p ON p.profile_id = m.profile_id
                WHERE m.connection_id = mcp_personal_tokens.connection_id
                  AND m.revoked_at IS NULL
                  AND p.revoked_at IS NULL
                  AND p.encrypted_refresh_token <> ''
                  AND m.profile_id NOT IN (
                    SELECT member.profile_id
                    FROM mcp_connection_members AS member
                    INNER JOIN mcp_provider_profiles AS profile
                      ON profile.profile_id = member.profile_id
                    WHERE member.connection_id = ?
                      AND member.revoked_at IS NULL
                      AND profile.revoked_at IS NULL
                      AND profile.encrypted_refresh_token <> ''
                  )
              )
            )
          )`,
      )
      .bind(timestamp, validTokenId, validConnectionId, validConnectionId, validConnectionId)
      .run()

    return result.meta.changes > 0
  }

  async findActive(token: string): Promise<AuthenticatedTokenRow | null> {
    if (!TOKEN_PATTERN.test(token)) return null
    return this.db
      .prepare(
        `SELECT
          token.token_id,
          token.profile_id,
          token.connection_id,
          token.name,
          token.token_prefix,
          token.scopes,
          token.created_at,
          token.last_used_at,
          token.revoked_at
        FROM mcp_personal_tokens AS token
        LEFT JOIN mcp_provider_profiles AS profile
          ON profile.profile_id = token.profile_id
        LEFT JOIN mcp_connections AS conn
          ON conn.connection_id = token.connection_id
        WHERE token.token_hash = ?
          AND token.revoked_at IS NULL
          AND (
            (
              token.profile_id IS NOT NULL
              AND profile.revoked_at IS NULL
              AND profile.encrypted_refresh_token <> ''
            )
            OR
            (
              token.connection_id IS NOT NULL
              AND conn.revoked_at IS NULL
              AND EXISTS (
                SELECT 1
                FROM mcp_connection_members AS member
                INNER JOIN mcp_provider_profiles AS member_profile
                  ON member_profile.profile_id = member.profile_id
                WHERE member.connection_id = token.connection_id
                  AND member.revoked_at IS NULL
                  AND member_profile.revoked_at IS NULL
                  AND member_profile.encrypted_refresh_token <> ''
              )
            )
          )`,
      )
      .bind(await hashToken(token))
      .first<AuthenticatedTokenRow>()
  }

  async touchLastUsed(tokenId: string): Promise<void> {
    const now = this.now()
    const staleBefore = new Date(
      now.getTime() - LAST_USED_WRITE_INTERVAL_MS,
    ).toISOString()
    await this.db
      .prepare(
        `UPDATE mcp_personal_tokens
        SET last_used_at = ?
        WHERE token_id = ? AND revoked_at IS NULL
          AND (last_used_at IS NULL OR last_used_at <= ?)`,
      )
      .bind(now.toISOString(), validateId(tokenId, 'tokenId'), staleBefore)
      .run()
  }
}

const parseBearerToken = (request: Request) => {
  const authorization = request.headers.get('Authorization')
  if (!authorization) return null
  const match = authorization.match(/^Bearer ([^\s]+)$/i)
  return match?.[1] ?? null
}

export const authenticateMcpBearer = async (
  request: Request,
  env: McpBearerAuthEnv,
): Promise<AuthenticatedMcpBearer | null> => {
  try {
    const bearer = parseBearerToken(request)
    if (!bearer) return null

    const tokens = new McpPersonalTokenRepository(env.MCP_DB)
    const activeToken = await tokens.findActive(bearer)
    if (!activeToken) return null

    if (activeToken.connection_id) {
      const connection = await new McpConnectionRepository(
        env.MCP_DB,
        env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
      ).getActiveWithCredentials(activeToken.connection_id)
      if (!connection || connection.members.length === 0) return null

      try {
        await tokens.touchLastUsed(activeToken.token_id)
      } catch {
        // Authentication must not fail because best-effort usage metadata failed.
      }
      return {
        mode: 'connection',
        connectionId: connection.connectionId,
        members: connection.members,
        token: toMetadata(
          activeToken,
          connection.members.map((member) => member.workspaceKey),
        ),
      }
    }

    if (!activeToken.profile_id) return null
    const profiles = new ProviderProfileRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    const [profile, credential] = await Promise.all([
      profiles.getMetadata(activeToken.profile_id),
      profiles.decryptCredential(activeToken.profile_id),
    ])
    if (!profile || profile.revokedAt || !credential) return null

    try {
      await tokens.touchLastUsed(activeToken.token_id)
    } catch {
      // Authentication must not fail because best-effort usage metadata failed.
    }
    return {
      mode: 'profile',
      profile,
      token: toMetadata(activeToken),
      providerRefreshToken: credential,
    }
  } catch (error) {
    if (error instanceof ProviderProfileValidationError) return null
    throw new McpBearerAuthenticationError()
  }
}
