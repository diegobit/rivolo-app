import {
  ProviderProfileRepository,
  ProviderProfileValidationError,
  providerProfileTargetKey,
  toProfileMetadata,
  validateProviderProfileInput,
  type Provider,
  type ProviderProfileInput,
  type ProviderProfileMetadata,
} from './providerProfiles'
import { decryptToken, encryptToken } from './tokenCookie'

export type WorkspaceKey = string

export type WorkspaceDescriptor = {
  workspaceKey: WorkspaceKey
  workspaceLabel: string
  displayOrder?: number
}

export type NormalizedWorkspaceDescriptor = {
  workspaceKey: WorkspaceKey
  workspaceLabel: string
  displayOrder: number
}

export type McpConnectionMember = {
  workspaceKey: WorkspaceKey
  workspaceLabel: string
  displayOrder: number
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
  workspaceKey: WorkspaceKey
  workspaceLabel: string
  displayOrder: number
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
  workspace_key: WorkspaceKey
  workspace_label: string
  display_order: number
  profile_id: string
  provider: Provider
  provider_account_id: string
  target_key: string
  provider_email: string | null
  provider_name: string | null
  dropbox_path: string | null
  google_file_id: string | null
  google_folder_id: string | null
  google_file_name: string | null
  onedrive_folder_name: string | null
  time_zone: string
  created_at: string
  updated_at: string
  revoked_at: string | null
  daily_folder_id: string | null
  encrypted_refresh_token?: string
}

type SetupTransactionRow = {
  transaction_id: string
  browser_token_hash: string
  requested_workspaces: string
  created_at: string
  expires_at: string
  consumed_at: string | null
  committed_connection_id: string | null
}

type SetupTargetRow = {
  transaction_id: string
  workspace_key: WorkspaceKey
  workspace_label: string
  display_order: number
  provider: Provider
  provider_account_id: string
  provider_email: string | null
  provider_name: string | null
  dropbox_path: string | null
  google_file_id: string | null
  google_folder_id: string | null
  google_file_name: string | null
  onedrive_folder_name: string | null
  daily_folder_id: string | null
  time_zone: string
  encrypted_refresh_token: string
  verified_at: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const BROWSER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const WORKSPACE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const WORKSPACE_LABEL_MAX_LENGTH = 40
const MAX_CONNECTION_WORKSPACES = 2
const SETUP_TTL_MS = 10 * 60 * 1000
const encoder = new TextEncoder()

const hasControlCharacter = (value: string) =>
  [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 || codePoint === 127
  })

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

export const isWorkspaceKey = (value: unknown): value is WorkspaceKey =>
  typeof value === 'string' &&
  value !== 'all' &&
  WORKSPACE_KEY_PATTERN.test(value)

const validateWorkspaceDescriptor = (
  value: unknown,
  index: number,
): NormalizedWorkspaceDescriptor => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new McpSetupError(400, 'INVALID_REQUEST', 'Each workspace is invalid.')
  }
  const descriptor = value as Partial<WorkspaceDescriptor>
  if (!isWorkspaceKey(descriptor.workspaceKey)) {
    throw new McpSetupError(400, 'INVALID_REQUEST', 'Invalid workspace key.')
  }
  if (typeof descriptor.workspaceLabel !== 'string') {
    throw new McpSetupError(400, 'INVALID_REQUEST', 'Workspace label is required.')
  }
  const workspaceLabel = descriptor.workspaceLabel.trim()
  if (
    !workspaceLabel ||
    workspaceLabel.length > WORKSPACE_LABEL_MAX_LENGTH ||
    hasControlCharacter(workspaceLabel)
  ) {
    throw new McpSetupError(
      400,
      'INVALID_REQUEST',
      `Workspace labels must be 1 to ${WORKSPACE_LABEL_MAX_LENGTH} characters.`,
    )
  }
  const displayOrder = descriptor.displayOrder ?? index
  if (
    typeof displayOrder !== 'number' ||
    !Number.isSafeInteger(displayOrder) ||
    displayOrder < 0
  ) {
    throw new McpSetupError(400, 'INVALID_REQUEST', 'Workspace display order is invalid.')
  }
  return {
    workspaceKey: descriptor.workspaceKey,
    workspaceLabel,
    displayOrder,
  }
}

export const normalizeRequestedWorkspaces = (
  value: unknown,
): NormalizedWorkspaceDescriptor[] => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CONNECTION_WORKSPACES) {
    throw new McpSetupError(
      400,
      'INVALID_REQUEST',
      'Select at least one notebook to enable.',
    )
  }
  const unique = new Set<WorkspaceKey>()
  const workspaces = value.map((item, index) => {
    const descriptor = validateWorkspaceDescriptor(item, index)
    if (unique.has(descriptor.workspaceKey)) {
      throw new McpSetupError(400, 'INVALID_REQUEST', 'Duplicate workspace key.')
    }
    unique.add(descriptor.workspaceKey)
    return descriptor
  })
  return workspaces.sort(
    (left, right) =>
      left.displayOrder - right.displayOrder ||
      left.workspaceKey.localeCompare(right.workspaceKey),
  )
}

const compareWorkspaceDescriptors = (
  left: { displayOrder: number; workspaceKey: string },
  right: { displayOrder: number; workspaceKey: string },
) =>
  left.displayOrder - right.displayOrder ||
  left.workspaceKey.localeCompare(right.workspaceKey)

const parseStoredWorkspaces = (value: string): NormalizedWorkspaceDescriptor[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
  }
  return normalizeRequestedWorkspaces(parsed)
}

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

export const connectionApprovalTarget = (connection: McpConnectionMetadata): string => {
  const members = [...connection.members]
    .sort(compareWorkspaceDescriptors)
    .map((member) => `${member.workspaceKey}=${member.profile.profileId}`)
    .join(',')
  return `conn:${connection.connectionId}:${members}`
}

export const parseConnectionApprovalTarget = (
  value: string,
): {
  connectionId: string
  members: Array<{ workspaceKey: WorkspaceKey; profileId: string }>
} | null => {
  if (!value.startsWith('conn:')) return null
  const rest = value.slice('conn:'.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return null
  const connectionId = rest.slice(0, sep)
  if (!UUID.test(connectionId)) return null
  const rawMembers = rest.slice(sep + 1).split(',').filter(Boolean)
  if (rawMembers.length === 0 || rawMembers.length > MAX_CONNECTION_WORKSPACES) return null
  const members: Array<{ workspaceKey: WorkspaceKey; profileId: string }> = []
  const seen = new Set<WorkspaceKey>()
  for (const part of rawMembers) {
    const [workspaceKey, profileId, extra] = part.split('=')
    if (
      extra !== undefined ||
      !isWorkspaceKey(workspaceKey) ||
      !profileId ||
      !UUID.test(profileId)
    ) {
      return null
    }
    if (seen.has(workspaceKey)) return null
    seen.add(workspaceKey)
    members.push({ workspaceKey, profileId })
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
          member.workspace_key,
          member.workspace_label,
          member.display_order,
          profile.profile_id,
          profile.provider,
          profile.provider_account_id,
          profile.provider_email,
          profile.provider_name,
          profile.dropbox_path,
          profile.google_file_id,
          profile.google_folder_id,
          profile.google_file_name,
          profile.onedrive_folder_name,
          profile.time_zone,
          profile.created_at,
          profile.updated_at,
          profile.revoked_at,
          profile.daily_folder_id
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
      .all<MemberProfileRow>()

    const members: McpConnectionMember[] = (memberRows.results ?? []).map((row) => ({
      workspaceKey: row.workspace_key,
      workspaceLabel: row.workspace_label,
      displayOrder: row.display_order,
      profile: toProfileMetadata(row),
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
          member.workspace_key,
          member.workspace_label,
          member.display_order,
          profile.profile_id,
          profile.provider,
          profile.provider_account_id,
          profile.provider_email,
          profile.provider_name,
          profile.dropbox_path,
          profile.google_file_id,
          profile.google_folder_id,
          profile.google_file_name,
          profile.onedrive_folder_name,
          profile.time_zone,
          profile.created_at,
          profile.updated_at,
          profile.revoked_at,
          profile.daily_folder_id,
          profile.encrypted_refresh_token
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
      .all<MemberProfileRow>()

    const members: McpConnectionMemberWithCredential[] = []
    for (const row of memberRows.results ?? []) {
      if (!row.encrypted_refresh_token) continue
      const decrypted = await decryptToken(row.encrypted_refresh_token, this.encryptionSecret)
      if (!decrypted) continue
      members.push({
        workspaceKey: row.workspace_key,
        workspaceLabel: row.workspace_label,
        displayOrder: row.display_order,
        profile: toProfileMetadata(row),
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
    members: Array<{
      workspaceKey: WorkspaceKey
      workspaceLabel: string
      displayOrder?: number
      profileId: string
    }>,
  ): Promise<McpConnectionMetadata> {
    if (members.length === 0 || members.length > MAX_CONNECTION_WORKSPACES) {
      throw new ProviderProfileValidationError('Connection must include 1 or 2 notebooks.')
    }
    const validated = members.map((member, index) => ({
      workspace: validateWorkspaceDescriptor(
        {
          workspaceKey: member.workspaceKey,
          workspaceLabel: member.workspaceLabel,
          displayOrder: member.displayOrder ?? index,
        },
        index,
      ),
      profileId: validateUuid(member.profileId, 'profileId'),
    }))
    const keys = new Set(validated.map((member) => member.workspace.workspaceKey))
    if (keys.size !== validated.length) {
      throw new ProviderProfileValidationError('Duplicate workspace key in connection.')
    }
    if (
      validated.length === 2 &&
      validated[0].profileId === validated[1].profileId
    ) {
      throw new ProviderProfileValidationError('Workspaces must use distinct notebooks.')
    }
    const ordered = validated.sort((left, right) =>
      compareWorkspaceDescriptors(left.workspace, right.workspace),
    )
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
              connection_id, workspace_key, workspace_label, display_order,
              profile_id, created_at, revoked_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          )
          .bind(
            connectionId,
            member.workspace.workspaceKey,
            member.workspace.workspaceLabel,
            member.workspace.displayOrder,
            member.profileId,
            timestamp,
          ),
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
    workspaceKey: WorkspaceKey,
  ): Promise<{ removed: boolean; remaining: McpConnectionMetadata | null }> {
    const active = await this.getActive(connectionId)
    if (!active) return { removed: false, remaining: null }
    const target = active.members.find((member) => member.workspaceKey === workspaceKey)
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

  async start(rawWorkspaces: unknown): Promise<{
    transactionId: string
    browserToken: string
    workspaces: NormalizedWorkspaceDescriptor[]
    expiresAt: string
  }> {
    const workspaces = normalizeRequestedWorkspaces(rawWorkspaces)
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
          requested_workspaces,
          created_at,
          expires_at,
          consumed_at,
          committed_connection_id
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .bind(
        transactionId,
        await sha256Hex(browserToken),
        JSON.stringify(workspaces),
        createdAt.toISOString(),
        expiresAt,
      )
      .run()
    return { transactionId, browserToken, workspaces, expiresAt }
  }

  async stageTarget(params: {
    transactionId: string
    browserToken: string
    workspaceKey: WorkspaceKey
    input: ProviderProfileInput
  }): Promise<StagedSetupTargetMetadata> {
    if (!UUID.test(params.transactionId) || !BROWSER_TOKEN_PATTERN.test(params.browserToken)) {
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }
    if (!isWorkspaceKey(params.workspaceKey)) {
      throw new McpSetupError(400, 'INVALID_REQUEST', 'Invalid workspace key.')
    }
    const validated = validateProviderProfileInput(params.input)
    const tx = await this.loadAuthorizedTransaction(params.transactionId, params.browserToken)
    if (tx.consumed_at) {
      throw new McpSetupError(409, 'SETUP_CONSUMED', 'Agent access setup already finished. Start again.')
    }
    if (Date.parse(tx.expires_at) <= this.now().getTime()) {
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }
    const requestedWorkspaces = parseStoredWorkspaces(tx.requested_workspaces)
    const requested = requestedWorkspaces.find(
      (workspace) => workspace.workspaceKey === params.workspaceKey,
    )
    if (!requested) {
      throw new McpSetupError(400, 'INVALID_REQUEST', 'Notebook was not selected for this setup.')
    }

    const targetKey = providerProfileTargetKey(validated)
    const stagedTargets = await this.db
      .prepare(
        `SELECT workspace_key, provider, provider_account_id, target_key
        FROM mcp_setup_targets
        WHERE transaction_id = ? AND workspace_key <> ?`,
      )
      .bind(tx.transaction_id, params.workspaceKey)
      .all<{
        workspace_key: WorkspaceKey
        provider: Provider
        provider_account_id: string
        target_key: string
      }>()
    const duplicate = (stagedTargets.results ?? []).some((row) => {
      if (row.provider !== validated.provider || row.target_key !== targetKey) return false
      return validated.provider === 'onedrive' || row.provider_account_id === validated.providerAccountId
    })
    if (duplicate) {
      throw new McpSetupError(
        409,
        'DUPLICATE_TARGET',
        'Each workspace must point to a different cloud notebook.',
      )
    }

    const encryptedRefreshToken = await encryptToken(validated.refreshToken, this.encryptionSecret)
    const dropboxPath = validated.provider === 'dropbox' ? validated.target.path : null
    const googleFileId = validated.provider === 'google-drive' ? validated.target.fileId : null
    const googleFolderId = validated.provider === 'google-drive' ? validated.target.folderId : null
    const googleFileName = validated.provider === 'google-drive' ? validated.target.fileName : null
    const oneDriveFolderName = validated.provider === 'onedrive' ? validated.target.folderName : null
    const verifiedAt = this.now().toISOString()

    const staged = await this.db
      .prepare(
        `INSERT INTO mcp_setup_targets (
          transaction_id,
          workspace_key,
          workspace_label,
          display_order,
          provider,
          provider_account_id,
          target_key,
          provider_email,
          provider_name,
          dropbox_path,
          google_file_id,
          google_folder_id,
          google_file_name,
          onedrive_folder_name,
          daily_folder_id,
          time_zone,
          encrypted_refresh_token,
          verified_at
        )
        SELECT
          transaction_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM mcp_setup_transactions
        WHERE transaction_id = ?
          AND consumed_at IS NULL
          AND expires_at > ?
          AND NOT EXISTS (
            SELECT 1 FROM mcp_setup_targets AS other
            WHERE other.transaction_id = mcp_setup_transactions.transaction_id
              AND other.workspace_key <> ?
              AND other.provider = ?
              AND (other.provider = 'onedrive' OR other.provider_account_id = ?)
              AND other.target_key = ?
          )
        ON CONFLICT(transaction_id, workspace_key) DO UPDATE SET
          workspace_label = excluded.workspace_label,
          display_order = excluded.display_order,
          provider = excluded.provider,
          provider_account_id = excluded.provider_account_id,
          target_key = excluded.target_key,
          provider_email = excluded.provider_email,
          provider_name = excluded.provider_name,
          dropbox_path = excluded.dropbox_path,
          google_file_id = excluded.google_file_id,
          google_folder_id = excluded.google_folder_id,
          google_file_name = excluded.google_file_name,
          onedrive_folder_name = excluded.onedrive_folder_name,
          daily_folder_id = excluded.daily_folder_id,
          time_zone = excluded.time_zone,
          encrypted_refresh_token = excluded.encrypted_refresh_token,
          verified_at = excluded.verified_at`,
      )
      .bind(
        params.workspaceKey,
        requested.workspaceLabel,
        requested.displayOrder,
        validated.provider,
        validated.providerAccountId,
        targetKey,
        validated.providerEmail,
        validated.providerName,
        dropboxPath,
        googleFileId,
        googleFolderId,
        googleFileName,
        oneDriveFolderName,
        validated.dailyFolderId ?? null,
        validated.timeZone,
        encryptedRefreshToken,
        verifiedAt,
        tx.transaction_id,
        verifiedAt,
        params.workspaceKey,
        validated.provider,
        validated.providerAccountId,
        targetKey,
      )
      .run()

    if ((staged.meta.changes ?? 0) !== 1) {
      const latest = await this.loadAuthorizedTransaction(params.transactionId, params.browserToken)
      if (latest.consumed_at) {
        throw new McpSetupError(409, 'SETUP_CONSUMED', 'Agent access setup already finished. Start again.')
      }
      const latestRequested = parseStoredWorkspaces(latest.requested_workspaces)
      const stillRequested = latestRequested.some(
        (workspace) => workspace.workspaceKey === params.workspaceKey,
      )
      if (!stillRequested) {
        throw new McpSetupError(400, 'INVALID_REQUEST', 'Notebook was not selected for this setup.')
      }
      const stagedAfter = await this.db
        .prepare(
          `SELECT workspace_key, provider, provider_account_id, target_key
          FROM mcp_setup_targets
          WHERE transaction_id = ? AND workspace_key <> ?`,
        )
        .bind(tx.transaction_id, params.workspaceKey)
        .all<{
          workspace_key: WorkspaceKey
          provider: Provider
          provider_account_id: string
          target_key: string
        }>()
      const duplicateAfter = (stagedAfter.results ?? []).some((row) => {
        if (row.provider !== validated.provider || row.target_key !== targetKey) return false
        return validated.provider === 'onedrive' || row.provider_account_id === validated.providerAccountId
      })
      if (duplicateAfter) {
        throw new McpSetupError(
          409,
          'DUPLICATE_TARGET',
          'Each workspace must point to a different cloud notebook.',
        )
      }
      throw new McpSetupError(401, 'SETUP_EXPIRED', 'Agent access setup expired. Start again.')
    }

    return {
      workspaceKey: params.workspaceKey,
      workspaceLabel: requested.workspaceLabel,
      displayOrder: requested.displayOrder,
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
    // Whether the deployment still gives agents new OneDrive access.
    allowOneDrive?: boolean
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

      const requestedWorkspaces = parseStoredWorkspaces(tx.requested_workspaces)
      const targetsResult = await this.db
        .prepare(
          `SELECT *
          FROM mcp_setup_targets
          WHERE transaction_id = ?
          ORDER BY display_order ASC, workspace_key ASC`,
        )
        .bind(tx.transaction_id)
        .all<SetupTargetRow>()
      const targets = targetsResult.results ?? []
      const stagedKeys = new Set(targets.map((target) => target.workspace_key))
      for (const workspace of requestedWorkspaces) {
        if (!stagedKeys.has(workspace.workspaceKey)) {
          throw new McpSetupError(
            409,
            'SETUP_INCOMPLETE',
            `${workspace.workspaceLabel} has not passed verification yet.`,
          )
        }
      }

      const prepared: Array<{
        workspaceKey: WorkspaceKey
        workspaceLabel: string
        displayOrder: number
        input: ReturnType<typeof validateProviderProfileInput>
        targetKey: string
        canonicalId: string
        requiredFolder: string | null
        encryptedRefreshToken: string
        candidateProfileId: string
        stagedVerifiedAt: string
        stagedEncryptedToken: string
      }> = []
      for (const row of targets) {
        if (!requestedWorkspaces.some((workspace) => workspace.workspaceKey === row.workspace_key)) {
          continue
        }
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
            `Verification for ${row.workspace_label} expired. Retry setup.`,
          )
        }
        const input = validateProviderProfileInput(stagedRowToProfileInput(row, refreshToken))
        const targetKey = providerProfileTargetKey(input)
        prepared.push({
          workspaceKey: row.workspace_key,
          workspaceLabel: row.workspace_label,
          displayOrder: row.display_order,
          input,
          targetKey,
          canonicalId: `${input.provider}\0${input.providerAccountId}\0${targetKey}`,
          // target_key already names the OneDrive folder, ignoring case.
          requiredFolder: input.provider === 'onedrive' ? null : input.dailyFolderId ?? null,
          encryptedRefreshToken: await encryptToken(input.refreshToken, this.encryptionSecret),
          candidateProfileId: this.createId(),
          stagedVerifiedAt: row.verified_at,
          stagedEncryptedToken: row.encrypted_refresh_token,
        })
      }

      // The setting may have been turned off after this target was staged. A setup
      // that already finished was answered above.
      if (!params.allowOneDrive && prepared.some((item) => item.input.provider === 'onedrive')) {
        throw new McpSetupError(
          503,
          'NOT_CONFIGURED',
          'Agent access to OneDrive is not available on this deployment.',
        )
      }

      // Two accounts can open the same shared OneDrive folder, so the account
      // does not make it a different notebook.
      const preparedNotebooks = new Set(prepared.map((item) =>
        item.input.provider === 'onedrive' ? `onedrive\0${item.targetKey}` : item.canonicalId))
      if (preparedNotebooks.size !== prepared.length) {
        throw new McpSetupError(
          409,
          'DUPLICATE_TARGET',
          'Each workspace must point to a different cloud notebook before enabling Agent access.',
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
            const existing = existingConnection.members.find(
              (member) => member.workspaceKey === item.workspaceKey,
            )
            return Boolean(existing && profileCanonicalId(existing.profile) === item.canonicalId)
          }),
      )

      const targetConnectionId =
        converging && existingConnection ? existingConnection.connectionId : this.createId()

      const revokeProfileIds = new Set<string>()
      const revokeMemberKeys: Array<{ connectionId: string; workspaceKey: WorkspaceKey }> = []
      if (!converging && existingConnection) {
        for (const member of existingConnection.members) {
          const matchingKey = prepared.find(
            (item) => item.workspaceKey === member.workspaceKey,
          )
          const canonical = profileCanonicalId(member.profile)
          const keptInSameKey = Boolean(
            matchingKey && matchingKey.canonicalId === canonical,
          )
          if (!keptInSameKey) {
            if (!keptCanonicalIds.has(canonical)) {
              revokeProfileIds.add(member.profile.profileId)
            } else {
              revokeMemberKeys.push({
                connectionId: existingConnection.connectionId,
                workspaceKey: member.workspaceKey,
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
                target_key,
                provider_email,
                provider_name,
                dropbox_path,
                google_file_id,
                google_folder_id,
                google_file_name,
                onedrive_folder_name,
                time_zone,
                encrypted_refresh_token,
                created_at,
                updated_at,
                revoked_at,
                daily_folder_id,
                credential_refreshed_at
              )
              SELECT
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
              FROM mcp_setup_transactions
              WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
              ON CONFLICT(provider, provider_account_id, target_key) WHERE revoked_at IS NULL DO UPDATE SET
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
                  -- target_key already names the OneDrive folder, ignoring case.
                  OR mcp_provider_profiles.provider = 'onedrive'
                )`,
            )
            .bind(
              item.candidateProfileId,
              item.input.provider,
              item.input.providerAccountId,
              item.targetKey,
              item.input.providerEmail,
              item.input.providerName,
              dropboxPath,
              googleFileId,
              googleFolderId,
              googleFileName,
              oneDriveFolderName,
              item.input.timeZone,
              item.encryptedRefreshToken,
              nowIso,
              nowIso,
              item.input.dailyFolderId ?? null,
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
        for (const item of prepared) {
          statements.push(
            this.db
              .prepare(
                `UPDATE mcp_connection_members
                SET workspace_label = ?, display_order = ?
                WHERE connection_id = ?
                  AND workspace_key = ?
                  AND revoked_at IS NULL
                  AND EXISTS (
                    SELECT 1 FROM mcp_setup_transactions
                    WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
                  )`,
              )
              .bind(
                item.workspaceLabel,
                item.displayOrder,
                targetConnectionId,
                item.workspaceKey,
                tx.transaction_id,
                nowIso,
              ),
          )
        }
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
                  connection_id, workspace_key, workspace_label, display_order,
                  profile_id, created_at, revoked_at
                )
                SELECT
                  ?,
                  ?,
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
                item.workspaceKey,
                item.workspaceLabel,
                item.displayOrder,
                item.input.provider,
                item.input.providerAccountId,
                item.targetKey,
                item.requiredFolder,
                item.requiredFolder,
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

      for (const entry of revokeMemberKeys) {
        statements.push(
          this.db
            .prepare(
              `UPDATE mcp_connection_members
              SET revoked_at = ?
              WHERE connection_id = ?
                AND workspace_key = ?
                AND revoked_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM mcp_setup_transactions
                  WHERE transaction_id = ? AND consumed_at IS NULL AND expires_at > ?
                )`,
            )
            .bind(nowIso, entry.connectionId, entry.workspaceKey, tx.transaction_id, nowIso),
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
        item.requiredFolder,
        item.requiredFolder,
      ])

      const stagedSnapshotChecksSql = prepared
        .map(
          () => `EXISTS (
            SELECT 1 FROM mcp_setup_targets
            WHERE transaction_id = ?
              AND workspace_key = ?
              AND verified_at = ?
              AND encrypted_refresh_token = ?
          )`,
        )
        .join(' AND ')
      const stagedSnapshotBinds = prepared.flatMap((item) => [
        tx.transaction_id,
        item.workspaceKey,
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
              requested_workspaces = CASE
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
                THEN requested_workspaces
                ELSE NULL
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
              `SELECT workspace_key, verified_at, encrypted_refresh_token
              FROM mcp_setup_targets
              WHERE transaction_id = ?`,
            )
            .bind(tx.transaction_id)
            .all<Pick<SetupTargetRow, 'workspace_key' | 'verified_at' | 'encrypted_refresh_token'>>()
          const rows = currentStaged.results ?? []
          const snapshotChanged =
            rows.length !== prepared.length ||
            prepared.some((item) => {
              const row = rows.find((candidate) => candidate.workspace_key === item.workspaceKey)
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
          requested_workspaces,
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
