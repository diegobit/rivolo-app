import {
  ProviderProfileRepository,
  ProviderProfileValidationError,
  providerProfileTargetKey,
  validateProviderProfileInput,
  type Provider,
  type ProviderProfileInput,
  type ProviderProfileMetadata,
} from './providerProfiles'
import { decryptToken, encryptToken } from './tokenCookie'

export type McpWorkspaceRole = 'personal' | 'team'

export const MCP_WORKSPACE_ROLES: readonly McpWorkspaceRole[] = ['personal', 'team']

export type McpConnectionMember = {
  role: McpWorkspaceRole
  profile: ProviderProfileMetadata
}

export type McpConnectionMemberWithCredential = McpConnectionMember & {
  providerRefreshToken: string
}

export type McpConnectionMetadata = {
  connectionId: string
  createdAt: string
  updatedAt: string
  revokedAt: string | null
  members: McpConnectionMember[]
}

export type McpConnectionWithCredentials = Omit<McpConnectionMetadata, 'members'> & {
  members: McpConnectionMemberWithCredential[]
}

export type StagedSetupTargetMetadata = {
  workspaceRole: McpWorkspaceRole
  provider: Provider
  providerAccountId: string
  providerEmail: string | null
  providerName: string | null
  target: ProviderProfileMetadata['target']
  dailyFolderId?: string
  timeZone: string
}

type ConnectionRow = {
  connection_id: string
  created_at: string
  updated_at: string
  revoked_at: string | null
}

type MemberProfileRow = {
  workspace_role: McpWorkspaceRole
  profile_id: string
  provider: Provider
  provider_account_id: string
  provider_email: string | null
  provider_name: string | null
  dropbox_path: string | null
  google_file_id: string | null
  google_folder_id: string | null
  google_file_name: string | null
  time_zone: string
  created_at: string
  updated_at: string
  revoked_at: string | null
  daily_folder_id: string | null
  onedrive_folder_name: string | null
  encrypted_refresh_token?: string
}

type SetupTransactionRow = {
  transaction_id: string
  browser_token_hash: string
  requested_roles: string
  created_at: string
  expires_at: string
  consumed_at: string | null
  committed_connection_id: string | null
}

type SetupTargetRow = {
  transaction_id: string
  workspace_role: McpWorkspaceRole
  provider: Provider
  provider_account_id: string
  provider_email: string | null
  provider_name: string | null
  dropbox_path: string | null
  google_file_id: string | null
  google_folder_id: string | null
  google_file_name: string | null
  daily_folder_id: string | null
  onedrive_folder_name: string | null
  time_zone: string
  encrypted_refresh_token: string
  verified_at: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const BROWSER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const SETUP_TTL_MS = 10 * 60 * 1000
const encoder = new TextEncoder()

export class McpSetupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'McpSetupError'
  }
}

export const isMcpWorkspaceRole = (value: unknown): value is McpWorkspaceRole =>
  value === 'personal' || value === 'team'

export const workspaceRoleLabel = (role: McpWorkspaceRole): 'Personal' | 'Team' =>
  role === 'personal' ? 'Personal' : 'Team'

const roleOrder = (role: McpWorkspaceRole) => (role === 'personal' ? 0 : 1)

export const normalizeRequestedRoles = (value: unknown): McpWorkspaceRole[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) {
    throw new McpSetupError(400, 'INVALID_REQUEST', 'Select at least one notebook to enable.')
  }
  const unique = new Set<McpWorkspaceRole>()
  for (const item of value) {
    if (!isMcpWorkspaceRole(item)) {
      throw new McpSetupError(400, 'INVALID_REQUEST', 'Invalid workspace role.')
    }
    unique.add(item)
  }
  return [...unique].sort((a, b) => roleOrder(a) - roleOrder(b))
}

const parseStoredRoles = (value: string): McpWorkspaceRole[] =>
  value
    .split(',')
    .filter((item): item is McpWorkspaceRole => isMcpWorkspaceRole(item))
    .sort((a, b) => roleOrder(a) - roleOrder(b))

const validateUuid = (value: string, field: string) => {
  if (!UUID.test(value)) {
    throw new ProviderProfileValidationError(`${field} is invalid.`)
  }
  return value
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

const sha256Hex = async (value: string) => {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return bytesToHex(new Uint8Array(digest))
}

const constantTimeEqual = (left: string, right: string) => {
  if (left.length !== right.length) return false
  let diff = 0
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i)
  }
  return diff === 0
}

const rowToProfileMetadata = (row: MemberProfileRow): ProviderProfileMetadata => {
  const base = {
    profileId: row.profile_id,
    providerAccountId: row.provider_account_id,
    providerEmail: row.provider_email,
    providerName: row.provider_name,
    timeZone: row.time_zone,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at,
    ...(row.daily_folder_id ? { dailyFolderId: row.daily_folder_id } : {}),
  }

  if (row.provider === 'dropbox') {
    if (!row.dropbox_path) throw new Error('Dropbox profile has no target path.')
    return { ...base, provider: 'dropbox', target: { path: row.dropbox_path } }
  }
  if (row.provider === 'onedrive') {
    if (!row.daily_folder_id || !row.onedrive_folder_name) {
      throw new Error('OneDrive profile has an incomplete target.')
    }
    return {
      ...base,
      provider: 'onedrive',
      target: { folder: row.daily_folder_id, folderName: row.onedrive_folder_name },
    }
  }
  if (!row.google_file_id || !row.google_file_name) {
    throw new Error('Google Drive profile has an incomplete target.')
  }
  return {
    ...base,
    provider: 'google-drive',
    target: {
      fileId: row.google_file_id,
      folderId: row.google_folder_id,
      fileName: row.google_file_name,
    },
  }
}

export const connectionApprovalTarget = (connection: McpConnectionMetadata): string => {
  const members = [...connection.members]
    .sort((a, b) => roleOrder(a.role) - roleOrder(b.role))
    .map((member) => `${member.role}=${member.profile.profileId}`)
    .join(',')
  return `conn:${connection.connectionId}:${members}`
}

export const parseConnectionApprovalTarget = (
  value: string,
): { connectionId: string; members: Array<{ role: McpWorkspaceRole; profileId: string }> } | null => {
  if (!value.startsWith('conn:')) return null
  const rest = value.slice('conn:'.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return null
  const connectionId = rest.slice(0, sep)
  if (!UUID.test(connectionId)) return null
  const rawMembers = rest.slice(sep + 1).split(',').filter(Boolean)
  if (rawMembers.length === 0 || rawMembers.length > 2) return null
  const members: Array<{ role: McpWorkspaceRole; profileId: string }> = []
  const seen = new Set<McpWorkspaceRole>()
  for (const part of rawMembers) {
    const [role, profileId, extra] = part.split('=')
    if (extra !== undefined || !isMcpWorkspaceRole(role) || !profileId || !UUID.test(profileId)) {
      return null
    }
    if (seen.has(role)) return null
    seen.add(role)
    members.push({ role, profileId })
  }
  return { connectionId, members }
}

export class McpConnectionRepository {
  constructor(
    private readonly db: D1Database,
    private readonly encryptionSecret: string,
    private readonly now: () => Date = () => new Date(),
    private readonly createId: () => string = () => crypto.randomUUID(),
  ) {}

  async getActive(connectionId: string): Promise<McpConnectionMetadata | null> {
    const validId = validateUuid(connectionId, 'connectionId')
    const connection = await this.db
      .prepare(
        `SELECT connection_id, created_at, updated_at, revoked_at
        FROM mcp_connections
        WHERE connection_id = ? AND revoked_at IS NULL`,
      )
      .bind(validId)
      .first<ConnectionRow>()
    if (!connection) return null

    const memberRows = await this.db
      .prepare(
        `SELECT
          member.workspace_role,
          profile.profile_id,
          profile.provider,
          profile.provider_account_id,
          profile.provider_email,
          profile.provider_name,
          profile.dropbox_path,
          profile.google_file_id,
          profile.google_folder_id,
          profile.google_file_name,
          profile.time_zone,
          profile.created_at,
          profile.updated_at,
          profile.revoked_at,
          profile.daily_folder_id,
          profile.onedrive_folder_name
        FROM mcp_connection_members AS member
        INNER JOIN mcp_provider_profiles AS profile
          ON profile.profile_id = member.profile_id
        WHERE member.connection_id = ?
          AND member.revoked_at IS NULL
          AND profile.revoked_at IS NULL
          AND profile.encrypted_refresh_token <> ''
        ORDER BY CASE member.workspace_role WHEN 'personal' THEN 0 ELSE 1 END`,
      )
      .bind(validId)
      .all<MemberProfileRow>()

    const members: McpConnectionMember[] = (memberRows.results ?? []).map((row) => ({
      role: row.workspace_role,
      profile: rowToProfileMetadata(row),
    }))
    if (members.length === 0) return null

    return {
      connectionId: connection.connection_id,
      createdAt: connection.created_at,
      updatedAt: connection.updated_at,
      revokedAt: connection.revoked_at,
      members,
    }
  }

  async getActiveWithCredentials(
    connectionId: string,
  ): Promise<McpConnectionWithCredentials | null> {
    const validId = validateUuid(connectionId, 'connectionId')
    const connection = await this.db
      .prepare(
        `SELECT connection_id, created_at, updated_at, revoked_at
        FROM mcp_connections
        WHERE connection_id = ? AND revoked_at IS NULL`,
      )
      .bind(validId)
      .first<ConnectionRow>()
    if (!connection) return null

    const memberRows = await this.db
      .prepare(
        `SELECT
          member.workspace_role,
          profile.profile_id,
          profile.provider,
          profile.provider_account_id,
          profile.provider_email,
          profile.provider_name,
          profile.dropbox_path,
          profile.google_file_id,
          profile.google_folder_id,
          profile.google_file_name,
          profile.time_zone,
          profile.created_at,
          profile.updated_at,
          profile.revoked_at,
          profile.daily_folder_id,
          profile.onedrive_folder_name,
          profile.encrypted_refresh_token
        FROM mcp_connection_members AS member
        INNER JOIN mcp_provider_profiles AS profile
          ON profile.profile_id = member.profile_id
        WHERE member.connection_id = ?
          AND member.revoked_at IS NULL
          AND profile.revoked_at IS NULL
          AND profile.encrypted_refresh_token <> ''
        ORDER BY CASE member.workspace_role WHEN 'personal' THEN 0 ELSE 1 END`,
      )
      .bind(validId)
      .all<MemberProfileRow>()

    const members: McpConnectionMemberWithCredential[] = []
    for (const row of memberRows.results ?? []) {
      if (!row.encrypted_refresh_token) continue
      const decrypted = await decryptToken(row.encrypted_refresh_token, this.encryptionSecret)
      if (!decrypted) continue
      members.push({
        role: row.workspace_role,
        profile: rowToProfileMetadata(row),
        providerRefreshToken: decrypted,
      })
    }
    if (members.length === 0) return null

    return {
      connectionId: connection.connection_id,
      createdAt: connection.created_at,
      updatedAt: connection.updated_at,
      revokedAt: connection.revoked_at,
      members,
    }
  }

  async createConnection(
    members: Array<{ role: McpWorkspaceRole; profileId: string }>,
  ): Promise<McpConnectionMetadata> {
    if (members.length === 0 || members.length > 2) {
      throw new ProviderProfileValidationError('Connection must include 1 or 2 notebooks.')
    }
    const ordered = [...members].sort((a, b) => roleOrder(a.role) - roleOrder(b.role))
    if (ordered.length === 2) {
      if (ordered[0].role === ordered[1].role) {
        throw new ProviderProfileValidationError('Duplicate workspace role in connection.')
      }
      if (ordered[0].profileId === ordered[1].profileId) {
        throw new ProviderProfileValidationError('Personal and Team must use distinct notebooks.')
      }
    }
    const connectionId = this.createId()
    const timestamp = this.now().toISOString()
    const statements = [
      this.db
        .prepare(
          `INSERT INTO mcp_connections (connection_id, created_at, updated_at, revoked_at)
          VALUES (?, ?, ?, NULL)`,
        )
        .bind(connectionId, timestamp, timestamp),
      ...ordered.map((member) =>
        this.db
          .prepare(
            `INSERT INTO mcp_connection_members (
              connection_id, workspace_role, profile_id, created_at, revoked_at
            ) VALUES (?, ?, ?, ?, NULL)`,
          )
          .bind(connectionId, member.role, validateUuid(member.profileId, 'profileId'), timestamp),
      ),
    ]
    await this.db.batch(statements)
    const active = await this.getActive(connectionId)
    if (!active) {
      throw new ProviderProfileValidationError('Connection could not be activated.')
    }
    return active
  }

  async revokeMember(
    connectionId: string,
    role: McpWorkspaceRole,
  ): Promise<{ removed: boolean; remaining: McpConnectionMetadata | null }> {
    const active = await this.getActive(connectionId)
    if (!active) return { removed: false, remaining: null }
    const target = active.members.find((member) => member.role === role)
    if (!target) return { removed: false, remaining: active }

    const profiles = new ProviderProfileRepository(this.db, this.encryptionSecret, this.now)
    await profiles.revoke(target.profile.profileId)
    const remaining = await this.getActive(connectionId)
    return { removed: true, remaining }
  }

  async revokeConnection(connectionId: string): Promise<boolean> {
    const active = await this.getActive(connectionId)
    if (!active) return false
    const profiles = new ProviderProfileRepository(this.db, this.encryptionSecret, this.now)
    for (const member of active.members) {
      await profiles.revoke(member.profile.profileId)
    }
    const timestamp = this.now().toISOString()
    await this.db
      .prepare(
        `UPDATE mcp_connections
        SET revoked_at = ?, updated_at = ?
        WHERE connection_id = ? AND revoked_at IS NULL`,
      )
      .bind(timestamp, timestamp, active.connectionId)
      .run()
    return true
  }
}

export class McpSetupTransactionRepository {
  constructor(
    private readonly db: D1Database,
    private readonly encryptionSecret: string,
    private readonly now: () => Date = () => new Date(),
    private readonly createId: () => string = () => crypto.randomUUID(),
    private readonly createBrowserToken: () => string = () =>
      bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32))),
  ) {}

  async start(rawRoles: unknown): Promise<{
    transactionId: string
    browserToken: string
    roles: McpWorkspaceRole[]
    expiresAt: string
  }> {
    const roles = normalizeRequestedRoles(rawRoles)
    const transactionId = this.createId()
    const browserToken = this.createBrowserToken()
    if (!BROWSER_TOKEN_PATTERN.test(browserToken)) {
      throw new Error('Setup transaction token generator returned an invalid value.')
    }
    const createdAt = this.now()
    const expiresAt = new Date(createdAt.getTime() + SETUP_TTL_MS).toISOString()
    await this.db
      .prepare(
        `INSERT INTO mcp_setup_transactions (
          transaction_id,
          browser_token_hash,
          requested_roles,
          created_at,
          expires_at,
          consumed_at,
          committed_connection_id
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .bind(
        transactionId,
        await sha256Hex(browserToken),
        roles.join(','),
        createdAt.toISOString(),
        expiresAt,
      )
      .run()
    return { transactionId, browserToken, roles, expiresAt }
  }

  async stageTarget(params: {
    transactionId: string
    browserToken: string
    role: McpWorkspaceRole
    input: ProviderProfileInput
  }): Promise<StagedSetupTargetMetadata> {
    if (!UUID.test(params.transactionId) || !BROWSER_TOKEN_PATTERN.test(params.browserToken)) {
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }
    if (!isMcpWorkspaceRole(params.role)) {
      throw new McpSetupError(400, 'INVALID_REQUEST', 'Invalid workspace role.')
    }
    const validated = validateProviderProfileInput(params.input)
    const tx = await this.loadAuthorizedTransaction(params.transactionId, params.browserToken)
    if (tx.consumed_at) {
      throw new McpSetupError(409, 'SETUP_CONSUMED', 'Agent access setup already finished. Start again.')
    }
    if (Date.parse(tx.expires_at) <= this.now().getTime()) {
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }
    const requestedRoles = parseStoredRoles(tx.requested_roles)
    if (!requestedRoles.includes(params.role)) {
      throw new McpSetupError(400, 'INVALID_REQUEST', 'Notebook was not selected for this setup.')
    }

    const encryptedRefreshToken = await encryptToken(validated.refreshToken, this.encryptionSecret)
    const dropboxPath = validated.provider === 'dropbox' ? validated.target.path : null
    const googleFileId = validated.provider === 'google-drive' ? validated.target.fileId : null
    const googleFolderId = validated.provider === 'google-drive' ? validated.target.folderId : null
    const googleFileName = validated.provider === 'google-drive' ? validated.target.fileName : null
    const oneDriveFolderName =
      validated.provider === 'onedrive' ? validated.target.folderName : null
    const verifiedAt = this.now().toISOString()

    const staged = await this.db
      .prepare(
        `INSERT INTO mcp_setup_targets (
          transaction_id,
          workspace_role,
          provider,
          provider_account_id,
          provider_email,
          provider_name,
          dropbox_path,
          google_file_id,
          google_folder_id,
          google_file_name,
          daily_folder_id,
          onedrive_folder_name,
          time_zone,
          encrypted_refresh_token,
          verified_at
        )
        SELECT
          transaction_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM mcp_setup_transactions
        WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
        ON CONFLICT(transaction_id, workspace_role) DO UPDATE SET
          provider = excluded.provider,
          provider_account_id = excluded.provider_account_id,
          provider_email = excluded.provider_email,
          provider_name = excluded.provider_name,
          dropbox_path = excluded.dropbox_path,
          google_file_id = excluded.google_file_id,
          google_folder_id = excluded.google_folder_id,
          google_file_name = excluded.google_file_name,
          daily_folder_id = excluded.daily_folder_id,
          onedrive_folder_name = excluded.onedrive_folder_name,
          time_zone = excluded.time_zone,
          encrypted_refresh_token = excluded.encrypted_refresh_token,
          verified_at = excluded.verified_at`,
      )
      .bind(
        params.role,
        validated.provider,
        validated.providerAccountId,
        validated.providerEmail,
        validated.providerName,
        dropboxPath,
        googleFileId,
        googleFolderId,
        googleFileName,
        validated.dailyFolderId ?? null,
        oneDriveFolderName,
        validated.timeZone,
        encryptedRefreshToken,
        verifiedAt,
        tx.transaction_id,
        verifiedAt,
      )
      .run()

    if ((staged.meta.changes ?? 0) !== 1) {
      const latest = await this.loadAuthorizedTransaction(params.transactionId, params.browserToken)
      if (latest.consumed_at) {
        throw new McpSetupError(409, 'SETUP_CONSUMED', 'Agent access setup already finished. Start again.')
      }
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }

    return {
      workspaceRole: params.role,
      provider: validated.provider,
      providerAccountId: validated.providerAccountId,
      providerEmail: validated.providerEmail,
      providerName: validated.providerName,
      target: validated.target,
      ...(validated.dailyFolderId ? { dailyFolderId: validated.dailyFolderId } : {}),
      timeZone: validated.timeZone,
    }
  }

  async commit(params: {
    transactionId: string
    browserToken: string
    existingConnectionId?: string | null
    existingProfileId?: string | null
  }): Promise<{ connection: McpConnectionMetadata; alreadyCommitted: boolean }> {
    if (!UUID.test(params.transactionId) || !BROWSER_TOKEN_PATTERN.test(params.browserToken)) {
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }
    const connections = new McpConnectionRepository(
      this.db,
      this.encryptionSecret,
      this.now,
      this.createId,
    )

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const tx = await this.loadAuthorizedTransaction(params.transactionId, params.browserToken)
      if (tx.consumed_at) {
        if (tx.committed_connection_id) {
          const committed = await connections.getActive(tx.committed_connection_id)
          if (committed) return { connection: committed, alreadyCommitted: true }
        }
        throw new McpSetupError(
          409,
          'SETUP_CONSUMED',
          'This Agent access setup already completed. Refresh Settings to view its current state.',
        )
      }

      const nowIso = this.now().toISOString()
      if (Date.parse(tx.expires_at) <= this.now().getTime()) {
        throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
      }

      const requestedRoles = parseStoredRoles(tx.requested_roles)
      const targetsResult = await this.db
        .prepare(
          `SELECT *
          FROM mcp_setup_targets
          WHERE transaction_id = ?
          ORDER BY CASE workspace_role WHEN 'personal' THEN 0 ELSE 1 END`,
        )
        .bind(tx.transaction_id)
        .all<SetupTargetRow>()
      const targets = targetsResult.results ?? []
      const stagedRoles = new Set(targets.map((target) => target.workspace_role))
      for (const role of requestedRoles) {
        if (!stagedRoles.has(role)) {
          throw new McpSetupError(
            409,
            'SETUP_INCOMPLETE',
            `${workspaceRoleLabel(role)} has not passed verification yet.`,
          )
        }
      }

      const prepared: Array<{
        role: McpWorkspaceRole
        input: ReturnType<typeof validateProviderProfileInput>
        targetKey: string
        canonicalId: string
        encryptedRefreshToken: string
        candidateProfileId: string
        stagedVerifiedAt: string
        stagedEncryptedToken: string
      }> = []
      for (const row of targets) {
        if (!requestedRoles.includes(row.workspace_role)) continue
        const refreshToken = row.encrypted_refresh_token
          ? await decryptToken(row.encrypted_refresh_token, this.encryptionSecret)
          : null
        if (!refreshToken) {
          const latest = await this.loadAuthorizedTransaction(
            params.transactionId,
            params.browserToken,
          )
          if (latest.committed_connection_id) {
            const committed = await connections.getActive(latest.committed_connection_id)
            if (committed) return { connection: committed, alreadyCommitted: true }
          }
          if (latest.consumed_at) {
            throw new McpSetupError(
              409,
              'SETUP_CONSUMED',
              'This Agent access setup already completed. Refresh Settings to view its current state.',
            )
          }
          throw new McpSetupError(
            401,
            'SETUP_EXPIRED',
            `Verification for ${workspaceRoleLabel(row.workspace_role)} expired. Retry setup.`,
          )
        }
        const input = validateProviderProfileInput(stagedRowToProfileInput(row, refreshToken))
        const targetKey = providerProfileTargetKey(input)
        prepared.push({
          role: row.workspace_role,
          input,
          targetKey,
          canonicalId: `${input.provider}\0${input.providerAccountId}\0${targetKey}`,
          encryptedRefreshToken: await encryptToken(input.refreshToken, this.encryptionSecret),
          candidateProfileId: this.createId(),
          stagedVerifiedAt: row.verified_at,
          stagedEncryptedToken: row.encrypted_refresh_token,
        })
      }

      if (prepared.length === 2 && prepared[0].canonicalId === prepared[1].canonicalId) {
        throw new McpSetupError(
          409,
          'DUPLICATE_TARGET',
          'Personal and Team must point to different cloud notebooks before enabling Agent access.',
        )
      }

      const profilesRepo = new ProviderProfileRepository(
        this.db,
        this.encryptionSecret,
        this.now,
        this.createId,
      )
      const existingConnection =
        params.existingConnectionId && UUID.test(params.existingConnectionId)
          ? await connections.getActive(params.existingConnectionId)
          : null
      const existingLegacyMetadata =
        !existingConnection && params.existingProfileId && UUID.test(params.existingProfileId)
          ? await profilesRepo.getMetadata(params.existingProfileId)
          : null
      const existingLegacyProfile =
        existingLegacyMetadata && !existingLegacyMetadata.revokedAt ? existingLegacyMetadata : null

      const keptCanonicalIds = new Set(prepared.map((item) => item.canonicalId))
      const profileCanonicalId = (profile: ProviderProfileMetadata) =>
        `${profile.provider}\0${profile.providerAccountId}\0${providerProfileTargetKey(profile)}`

      const converging = Boolean(
        existingConnection &&
          existingConnection.members.length === prepared.length &&
          prepared.every((item) => {
            const existing = existingConnection.members.find((member) => member.role === item.role)
            return Boolean(existing && profileCanonicalId(existing.profile) === item.canonicalId)
          }),
      )

      const targetConnectionId =
        converging && existingConnection ? existingConnection.connectionId : this.createId()

      const revokeProfileIds = new Set<string>()
      const revokeMemberRoles: Array<{ connectionId: string; role: McpWorkspaceRole }> = []
      if (!converging && existingConnection) {
        for (const member of existingConnection.members) {
          const matchingRole = prepared.find((item) => item.role === member.role)
          const canonical = profileCanonicalId(member.profile)
          const keptInSameRole = Boolean(matchingRole && matchingRole.canonicalId === canonical)
          if (!keptInSameRole) {
            if (!keptCanonicalIds.has(canonical)) {
              revokeProfileIds.add(member.profile.profileId)
            } else {
              revokeMemberRoles.push({
                connectionId: existingConnection.connectionId,
                role: member.role,
              })
            }
          }
        }
      }
      if (existingLegacyProfile && !keptCanonicalIds.has(profileCanonicalId(existingLegacyProfile))) {
        revokeProfileIds.add(existingLegacyProfile.profileId)
      }

      const statements: D1PreparedStatement[] = []

      for (const item of prepared) {
        const dropboxPath = item.input.provider === 'dropbox' ? item.input.target.path : null
        const googleFileId = item.input.provider === 'google-drive' ? item.input.target.fileId : null
        const googleFolderId =
          item.input.provider === 'google-drive' ? item.input.target.folderId : null
        const googleFileName =
          item.input.provider === 'google-drive' ? item.input.target.fileName : null
        const oneDriveFolderName =
          item.input.provider === 'onedrive' ? item.input.target.folderName : null

        statements.push(
          this.db
            .prepare(
              `INSERT INTO mcp_provider_profiles (
                profile_id,
                provider,
                provider_account_id,
                provider_email,
                provider_name,
                dropbox_path,
                google_file_id,
                google_folder_id,
                google_file_name,
                time_zone,
                encrypted_refresh_token,
                created_at,
                updated_at,
                revoked_at,
                daily_folder_id,
                onedrive_folder_name,
                credential_refreshed_at
              )
              SELECT
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?
              FROM mcp_setup_transactions
              WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
              ON CONFLICT(provider, provider_account_id, target_key) DO UPDATE SET
                provider_email = excluded.provider_email,
                provider_name = excluded.provider_name,
                dropbox_path = excluded.dropbox_path,
                google_file_id = excluded.google_file_id,
                google_folder_id = excluded.google_folder_id,
                google_file_name = excluded.google_file_name,
                onedrive_folder_name = excluded.onedrive_folder_name,
                credential_refreshed_at = excluded.credential_refreshed_at,
                time_zone = excluded.time_zone,
                encrypted_refresh_token = excluded.encrypted_refresh_token,
                updated_at = excluded.updated_at,
                revoked_at = NULL,
                daily_folder_id = CASE WHEN mcp_provider_profiles.revoked_at IS NULL
                  THEN COALESCE(mcp_provider_profiles.daily_folder_id, excluded.daily_folder_id)
                  ELSE excluded.daily_folder_id END
              WHERE mcp_provider_profiles.revoked_at IS NOT NULL
                OR (
                  mcp_provider_profiles.daily_folder_id IS NULL
                  OR excluded.daily_folder_id IS NULL
                  OR mcp_provider_profiles.daily_folder_id IS excluded.daily_folder_id
                )`,
            )
            .bind(
              item.candidateProfileId,
              item.input.provider,
              item.input.providerAccountId,
              item.input.providerEmail,
              item.input.providerName,
              dropboxPath,
              googleFileId,
              googleFolderId,
              googleFileName,
              item.input.timeZone,
              item.encryptedRefreshToken,
              nowIso,
              nowIso,
              item.input.dailyFolderId ?? null,
              oneDriveFolderName,
              nowIso,
              tx.transaction_id,
              nowIso,
            ),
        )
      }

      if (converging) {
        statements.push(
          this.db
            .prepare(
              `UPDATE mcp_connections
              SET updated_at = ?
              WHERE connection_id = ?
                AND revoked_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM mcp_setup_transactions
                  WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
                )`,
            )
            .bind(nowIso, targetConnectionId, tx.transaction_id, nowIso),
        )
      } else {
        statements.push(
          this.db
            .prepare(
              `INSERT INTO mcp_connections (connection_id, created_at, updated_at, revoked_at)
              SELECT ?, ?, ?, NULL
              FROM mcp_setup_transactions
              WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?`,
            )
            .bind(targetConnectionId, nowIso, nowIso, tx.transaction_id, nowIso),
        )
        for (const item of prepared) {
          statements.push(
            this.db
              .prepare(
                `INSERT INTO mcp_connection_members (
                  connection_id, workspace_role, profile_id, created_at, revoked_at
                )
                SELECT
                  ?,
                  ?,
                  (
                    SELECT profile_id FROM mcp_provider_profiles
                    WHERE provider = ?
                      AND provider_account_id = ?
                      AND target_key = ?
                      AND revoked_at IS NULL
                      AND encrypted_refresh_token <> ''
                      AND (? IS NULL OR daily_folder_id IS ?)
                  ),
                  ?,
                  NULL
                FROM mcp_setup_transactions
                WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?`,
              )
              .bind(
                targetConnectionId,
                item.role,
                item.input.provider,
                item.input.providerAccountId,
                item.targetKey,
                item.input.dailyFolderId ?? null,
                item.input.dailyFolderId ?? null,
                nowIso,
                tx.transaction_id,
                nowIso,
              ),
          )
        }
      }

      for (const profileId of revokeProfileIds) {
        statements.push(
          this.db
            .prepare(
              `UPDATE mcp_provider_profiles
              SET revoked_at = ?, updated_at = ?, encrypted_refresh_token = ''
              WHERE profile_id = ?
                AND revoked_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM mcp_setup_transactions
                  WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
                )`,
            )
            .bind(nowIso, nowIso, profileId, tx.transaction_id, nowIso),
        )
      }

      for (const entry of revokeMemberRoles) {
        statements.push(
          this.db
            .prepare(
              `UPDATE mcp_connection_members
              SET revoked_at = ?
              WHERE connection_id = ?
                AND workspace_role = ?
                AND revoked_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM mcp_setup_transactions
                  WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
                )`,
            )
            .bind(nowIso, entry.connectionId, entry.role, tx.transaction_id, nowIso),
        )
      }

      const targetChecksSql = prepared
        .map(
          () => `EXISTS (
            SELECT 1 FROM mcp_provider_profiles
            WHERE provider = ?
              AND provider_account_id = ?
              AND target_key = ?
              AND revoked_at IS NULL
              AND encrypted_refresh_token <> ''
              AND (? IS NULL OR daily_folder_id IS ?)
          )`,
        )
        .join(' AND ')
      const targetCheckBinds = prepared.flatMap((item) => [
        item.input.provider,
        item.input.providerAccountId,
        item.targetKey,
        item.input.dailyFolderId ?? null,
        item.input.dailyFolderId ?? null,
      ])

      const stagedSnapshotChecksSql = prepared
        .map(
          () => `EXISTS (
            SELECT 1 FROM mcp_setup_targets
            WHERE transaction_id = ?
              AND workspace_role = ?
              AND verified_at = ?
              AND encrypted_refresh_token = ?
          )`,
        )
        .join(' AND ')
      const stagedSnapshotBinds = prepared.flatMap((item) => [
        tx.transaction_id,
        item.role,
        item.stagedVerifiedAt,
        item.stagedEncryptedToken,
      ])

      const claimIndex = statements.length
      statements.push(
        this.db
          .prepare(
            `UPDATE mcp_setup_transactions
            SET
              consumed_at = ?,
              committed_connection_id = ?,
              requested_roles = CASE
                WHEN EXISTS (
                  SELECT 1 FROM mcp_connections
                  WHERE connection_id = ? AND revoked_at IS NULL
                )
                AND (
                  SELECT COUNT(*)
                  FROM mcp_connection_members AS member
                  INNER JOIN mcp_provider_profiles AS profile
                    ON profile.profile_id = member.profile_id
                  WHERE member.connection_id = ?
                    AND member.revoked_at IS NULL
                    AND profile.revoked_at IS NULL
                    AND profile.encrypted_refresh_token <> ''
                ) = ?
                AND (
                  SELECT COUNT(*)
                  FROM mcp_setup_targets
                  WHERE transaction_id = ?
                ) = ?
                AND ${targetChecksSql}
                AND ${stagedSnapshotChecksSql}
                THEN requested_roles
                ELSE ''
              END
            WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?`,
          )
          .bind(
            nowIso,
            targetConnectionId,
            targetConnectionId,
            targetConnectionId,
            prepared.length,
            tx.transaction_id,
            prepared.length,
            ...targetCheckBinds,
            ...stagedSnapshotBinds,
            tx.transaction_id,
            nowIso,
          ),
      )

      statements.push(
        this.db
          .prepare(
            `UPDATE mcp_setup_targets
            SET encrypted_refresh_token = ''
            WHERE transaction_id = ?
              AND EXISTS (
                SELECT 1 FROM mcp_setup_transactions
                WHERE transaction_id = ? AND committed_connection_id = ?
              )`,
          )
          .bind(tx.transaction_id, tx.transaction_id, targetConnectionId),
      )

      let batchResults: D1Result[]
      try {
        batchResults = await this.db.batch(statements)
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (
          message.includes('NOT NULL constraint failed') ||
          message.includes('CHECK constraint failed')
        ) {
          const currentStaged = await this.db
            .prepare(
              `SELECT workspace_role, verified_at, encrypted_refresh_token
              FROM mcp_setup_targets
              WHERE transaction_id = ?`,
            )
            .bind(tx.transaction_id)
            .all<Pick<SetupTargetRow, 'workspace_role' | 'verified_at' | 'encrypted_refresh_token'>>()
          const rows = currentStaged.results ?? []
          const snapshotChanged =
            rows.length !== prepared.length ||
            prepared.some((item) => {
              const row = rows.find((candidate) => candidate.workspace_role === item.role)
              return (
                !row ||
                row.verified_at !== item.stagedVerifiedAt ||
                row.encrypted_refresh_token !== item.stagedEncryptedToken
              )
            })
          if (snapshotChanged) {
            if (attempt === 0) continue
            throw new McpSetupError(
              409,
              'SETUP_COMMIT_FAILED',
              'Agent access selection changed while completing setup. Retry setup.',
            )
          }
          if (converging && !(await connections.getActive(targetConnectionId))) {
            throw new McpSetupError(
              409,
              'SETUP_COMMIT_FAILED',
              'Existing Agent access changed while updating. Retry setup.',
            )
          }
          throw new ProviderProfileValidationError(
            'This notebook already has an active daily Agent access profile on a different folder.',
          )
        }
        throw error
      }

      if ((batchResults[claimIndex]?.meta.changes ?? 0) !== 1) {
        const latest = await this.loadAuthorizedTransaction(params.transactionId, params.browserToken)
        if (latest.committed_connection_id) {
          const committed = await connections.getActive(latest.committed_connection_id)
          if (committed) return { connection: committed, alreadyCommitted: true }
        }
        throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
      }

      const active = await connections.getActive(targetConnectionId)
      if (!active) {
        throw new ProviderProfileValidationError('Connection could not be activated.')
      }
      return { connection: active, alreadyCommitted: false }
    }

    throw new McpSetupError(
      409,
      'SETUP_COMMIT_FAILED',
      'Agent access selection changed while completing setup. Retry setup.',
    )
  }

  private async loadAuthorizedTransaction(
    transactionId: string,
    browserToken: string,
  ): Promise<SetupTransactionRow> {
    const row = await this.db
      .prepare(
        `SELECT
          transaction_id,
          browser_token_hash,
          requested_roles,
          created_at,
          expires_at,
          consumed_at,
          committed_connection_id
        FROM mcp_setup_transactions
        WHERE transaction_id = ?`,
      )
      .bind(transactionId)
      .first<SetupTransactionRow>()
    if (!row) {
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }
    const hash = await sha256Hex(browserToken)
    if (!constantTimeEqual(hash, row.browser_token_hash)) {
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup belongs to another browser session.')
    }
    return row
  }
}

const stagedRowToProfileInput = (
  row: SetupTargetRow,
  refreshToken: string,
): ProviderProfileInput => {
  const base = {
    providerAccountId: row.provider_account_id,
    providerEmail: row.provider_email,
    providerName: row.provider_name,
    timeZone: row.time_zone,
    refreshToken,
    dailyFolderId: row.daily_folder_id,
  }
  if (row.provider === 'dropbox') {
    if (!row.dropbox_path) throw new Error('Staged Dropbox target is incomplete.')
    return { ...base, provider: 'dropbox', target: { path: row.dropbox_path } }
  }
  if (row.provider === 'onedrive') {
    if (!row.daily_folder_id || !row.onedrive_folder_name) {
      throw new Error('Staged OneDrive target is incomplete.')
    }
    return {
      ...base,
      provider: 'onedrive',
      target: { folder: row.daily_folder_id, folderName: row.onedrive_folder_name },
    }
  }
  if (!row.google_file_id || !row.google_file_name) {
    throw new Error('Staged Google Drive target is incomplete.')
  }
  return {
    ...base,
    provider: 'google-drive',
    target: {
      fileId: row.google_file_id,
      folderId: row.google_folder_id,
      fileName: row.google_file_name,
    },
  }
}
