import { ONEDRIVE_FOLDER_ADDRESS } from './oneDriveOAuth'
import { decryptToken, encryptToken } from './tokenCookie'

export type Provider = 'dropbox' | 'google-drive' | 'onedrive'

export type DropboxTarget = {
  path: string
}

export type GoogleDriveTarget = {
  fileId: string
  folderId: string | null
  fileName: string
}

// A daily notebook folder by its Microsoft Graph address, which stays the same
// when the folder is renamed. A OneDrive profile never points at a single file.
export type OneDriveTarget = {
  folder: string
  folderName: string
}

type ProviderProfileInputBase = {
  providerAccountId: string
  providerEmail?: string | null
  providerName?: string | null
  timeZone: string
  refreshToken: string
  dailyFolderId?: string | null
}

export type ProviderProfileInput = ProviderProfileInputBase &
  (
    | { provider: 'dropbox'; target: DropboxTarget }
    | {
        provider: 'google-drive'
        target: Omit<GoogleDriveTarget, 'folderId'> & { folderId?: string | null }
      }
    | { provider: 'onedrive'; target: OneDriveTarget }
  )

type ProviderProfileMetadataBase = {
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

export type ProviderProfileMetadata = ProviderProfileMetadataBase &
  (
    | { provider: 'dropbox'; target: DropboxTarget }
    | { provider: 'google-drive'; target: GoogleDriveTarget }
    | { provider: 'onedrive'; target: OneDriveTarget }
  )

type ValidatedProviderProfileInput = ProviderProfileInputBase &
  (
    | { provider: 'dropbox'; target: DropboxTarget }
    | { provider: 'google-drive'; target: GoogleDriveTarget }
    | { provider: 'onedrive'; target: OneDriveTarget }
  ) & {
    providerEmail: string | null
    providerName: string | null
  }

type ProviderProfileRow = {
  profile_id: string
  provider: Provider
  provider_account_id: string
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
}

type ProviderCredentialRow = {
  encrypted_refresh_token: string
}

const PROFILE_METADATA_COLUMNS = `
  profile_id,
  provider,
  provider_account_id,
  provider_email,
  provider_name,
  dropbox_path,
  google_file_id,
  google_folder_id,
  google_file_name,
  onedrive_folder_name,
  time_zone,
  created_at,
  updated_at,
  revoked_at,
  daily_folder_id
`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const IANA_TIME_ZONE = /^(?:UTC|GMT|[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/
const hasControlCharacter = (value: string) =>
  [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 || codePoint === 127
  })

export type ProviderTargetRef =
  | { provider: 'dropbox'; target: Pick<DropboxTarget, 'path'> }
  | { provider: 'google-drive'; target: Pick<GoogleDriveTarget, 'fileId'> }
  | { provider: 'onedrive'; target: Pick<OneDriveTarget, 'folder'> }

export const providerProfileTargetKey = (profile: ProviderTargetRef) => {
  if (profile.provider === 'dropbox') return profile.target.path.toLowerCase()
  // Graph spells the same drive in different cases depending on how the folder
  // was reached.
  if (profile.provider === 'onedrive') return profile.target.folder.toLowerCase()
  return profile.target.fileId
}

export class ProviderProfileValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProviderProfileValidationError'
  }
}

const requiredText = (value: unknown, field: string, maxLength: number) => {
  if (typeof value !== 'string') {
    throw new ProviderProfileValidationError(`${field} must be a string.`)
  }
  const normalized = value.trim()
  if (!normalized || normalized.length > maxLength || hasControlCharacter(normalized)) {
    throw new ProviderProfileValidationError(`${field} is invalid.`)
  }
  return normalized
}

const optionalText = (value: unknown, field: string, maxLength: number) => {
  if (value === undefined || value === null || value === '') return null
  return requiredText(value, field, maxLength)
}

const validateEmail = (value: unknown) => {
  const email = optionalText(value, 'providerEmail', 320)
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ProviderProfileValidationError('providerEmail is invalid.')
  }
  return email
}

const validateTimeZone = (value: unknown) => {
  const timeZone = requiredText(value, 'timeZone', 64)
  if (!IANA_TIME_ZONE.test(timeZone)) {
    throw new ProviderProfileValidationError('timeZone must be an IANA time zone.')
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format()
  } catch {
    throw new ProviderProfileValidationError('timeZone must be an IANA time zone.')
  }
  return timeZone
}

const validateDropboxPath = (value: unknown) => {
  const path = requiredText(value, 'target.path', 1024)
  if (
    !path.startsWith('/') ||
    path === '/' ||
    path.endsWith('/') ||
    path.includes('//') ||
    path.includes('\\')
  ) {
    throw new ProviderProfileValidationError('target.path must be an absolute Dropbox file path.')
  }
  return path
}

const validateName = (value: unknown, field: string) => {
  const name = requiredText(value, field, 255)
  if (name === '.' || name === '..' || /[\\/]/.test(name)) {
    throw new ProviderProfileValidationError(`${field} is invalid.`)
  }
  return name
}

const validateOneDriveFolder = (value: unknown) => {
  const folder = requiredText(value, 'target.folder', 512)
  if (!ONEDRIVE_FOLDER_ADDRESS.test(folder)) {
    throw new ProviderProfileValidationError('target.folder must be a OneDrive item address.')
  }
  return folder
}

export const validateProviderProfileInput = (
  input: ProviderProfileInput,
): ValidatedProviderProfileInput => {
  if (!input || !['dropbox', 'google-drive', 'onedrive'].includes(input.provider)) {
    throw new ProviderProfileValidationError('provider must be dropbox, google-drive or onedrive.')
  }

  const base = {
    providerAccountId: requiredText(input.providerAccountId, 'providerAccountId', 255),
    providerEmail: validateEmail(input.providerEmail),
    providerName: optionalText(input.providerName, 'providerName', 200),
    timeZone: validateTimeZone(input.timeZone),
    refreshToken: requiredText(input.refreshToken, 'refreshToken', 8192),
    dailyFolderId: optionalText(input.dailyFolderId, 'dailyFolderId', 512),
  }

  if (input.provider === 'dropbox') {
    return {
      ...base,
      provider: 'dropbox',
      target: { path: validateDropboxPath(input.target?.path) },
    }
  }

  if (input.provider === 'onedrive') {
    const folder = validateOneDriveFolder(input.target?.folder)
    if (base.dailyFolderId && base.dailyFolderId !== folder) {
      throw new ProviderProfileValidationError('dailyFolderId must be the OneDrive notebook folder.')
    }
    return {
      ...base,
      dailyFolderId: folder,
      provider: 'onedrive',
      target: { folder, folderName: validateName(input.target?.folderName, 'target.folderName') },
    }
  }

  return {
    ...base,
    provider: 'google-drive',
    target: {
      fileId: requiredText(input.target?.fileId, 'target.fileId', 512),
      folderId: optionalText(input.target?.folderId, 'target.folderId', 512),
      fileName: validateName(input.target?.fileName, 'target.fileName'),
    },
  }
}

const validateProfileId = (profileId: string) => {
  if (!UUID.test(profileId)) {
    throw new ProviderProfileValidationError('profileId is invalid.')
  }
  return profileId
}

// Shared with workspace connections, whose queries return the same columns.
export const toProfileMetadata = (row: ProviderProfileRow): ProviderProfileMetadata => {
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

export class ProviderProfileRepository {
  constructor(
    private readonly db: D1Database,
    private readonly encryptionSecret: string,
    private readonly now: () => Date = () => new Date(),
    private readonly createId: () => string = () => crypto.randomUUID(),
  ) {}

  async createOrUpdate(input: ProviderProfileInput): Promise<ProviderProfileMetadata> {
    const profile = validateProviderProfileInput(input)
    const encryptedRefreshToken = await encryptToken(
      profile.refreshToken,
      this.encryptionSecret,
    )
    const timestamp = this.now().toISOString()
    const dropboxPath = profile.provider === 'dropbox' ? profile.target.path : null
    const googleFileId = profile.provider === 'google-drive' ? profile.target.fileId : null
    const googleFolderId =
      profile.provider === 'google-drive' ? profile.target.folderId : null
    const googleFileName =
      profile.provider === 'google-drive' ? profile.target.fileName : null
    const oneDriveFolderName =
      profile.provider === 'onedrive' ? profile.target.folderName : null
    const canonicalTargetKey = providerProfileTargetKey(profile)

    // Self-heal any pre-0006 Dropbox profile whose non-Latin uppercase path
    // could not be folded by SQLite lower() during migration backfill.
    if (profile.provider === 'dropbox') {
      const existing = await this.db
        .prepare(
          `SELECT profile_id, dropbox_path, target_key
           FROM mcp_provider_profiles
           WHERE provider = 'dropbox' AND provider_account_id = ? AND revoked_at IS NULL`,
        )
        .bind(profile.providerAccountId)
        .all<{ profile_id: string; dropbox_path: string | null; target_key: string }>()
      for (const candidate of existing.results ?? []) {
        if (
          candidate.dropbox_path &&
          candidate.dropbox_path.toLowerCase() === canonicalTargetKey &&
          candidate.target_key !== canonicalTargetKey
        ) {
          await this.db
            .prepare(
              `UPDATE mcp_provider_profiles SET target_key = ? WHERE profile_id = ? AND revoked_at IS NULL`,
            )
            .bind(canonicalTargetKey, candidate.profile_id)
            .run()
        }
      }
    }

    const row = await this.db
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
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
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
          )
        RETURNING ${PROFILE_METADATA_COLUMNS}`,
      )
      .bind(
        this.createId(),
        profile.provider,
        profile.providerAccountId,
        providerProfileTargetKey(profile),
        profile.providerEmail,
        profile.providerName,
        dropboxPath,
        googleFileId,
        googleFolderId,
        googleFileName,
        oneDriveFolderName,
        profile.timeZone,
        encryptedRefreshToken,
        timestamp,
        timestamp,
        profile.dailyFolderId ?? null,
        timestamp,
      )
      .first<ProviderProfileRow>()

    if (!row) {
      throw new ProviderProfileValidationError(
        'Disable Agent access in the browser where it is enabled before selecting a different file or folder. Existing agents must reconnect.',
      )
    }
    return toProfileMetadata(row)
  }

  async setDailyFolder(profile: ProviderProfileMetadata, folder: string): Promise<boolean> {
    const result = await this.db.prepare(
      `UPDATE mcp_provider_profiles SET daily_folder_id = ?, updated_at = ?
       WHERE profile_id = ? AND updated_at = ? AND revoked_at IS NULL AND (daily_folder_id IS NULL OR daily_folder_id = ?)`,
    ).bind(folder, this.now().toISOString(), validateProfileId(profile.profileId), profile.updatedAt, folder).run()
    return (result.meta.changes ?? 0) > 0
  }

  async getMetadata(profileId: string): Promise<ProviderProfileMetadata | null> {
    const row = await this.db
      .prepare(
        `SELECT ${PROFILE_METADATA_COLUMNS}
        FROM mcp_provider_profiles
        WHERE profile_id = ?`,
      )
      .bind(validateProfileId(profileId))
      .first<ProviderProfileRow>()

    return row ? toProfileMetadata(row) : null
  }

  async decryptCredential(profileId: string): Promise<string | null> {
    const row = await this.db
      .prepare(
        `SELECT encrypted_refresh_token
        FROM mcp_provider_profiles
        WHERE profile_id = ? AND revoked_at IS NULL`,
      )
      .bind(validateProfileId(profileId))
      .first<ProviderCredentialRow>()

    if (!row?.encrypted_refresh_token) return null
    return decryptToken(row.encrypted_refresh_token, this.encryptionSecret)
  }

  // Records the refresh in credential_refreshed_at, not updated_at: Settings
  // uses updated_at to detect concurrent profile changes, and a background
  // token refresh is not one.
  async updateCredential(profileId: string, refreshToken: string): Promise<void> {
    const credential = requiredText(refreshToken, 'refreshToken', 8192)
    const encryptedRefreshToken = await encryptToken(
      credential,
      this.encryptionSecret,
    )
    const result = await this.db
      .prepare(
        `UPDATE mcp_provider_profiles
        SET encrypted_refresh_token = ?, credential_refreshed_at = ?
        WHERE profile_id = ? AND revoked_at IS NULL`,
      )
      .bind(
        encryptedRefreshToken,
        this.now().toISOString(),
        validateProfileId(profileId),
      )
      .run()

    if (result.meta.changes !== 1) {
      throw new ProviderProfileValidationError('Profile is not active.')
    }
  }

  async revoke(profileId: string): Promise<boolean> {
    const timestamp = this.now().toISOString()
    const result = await this.db
      .prepare(
        `UPDATE mcp_provider_profiles
        SET encrypted_refresh_token = '', updated_at = ?, revoked_at = ?
        WHERE profile_id = ? AND revoked_at IS NULL`,
      )
      .bind(timestamp, timestamp, validateProfileId(profileId))
      .run()

    return result.meta.changes > 0
  }

  async hasActiveProfile(provider: Provider, providerAccountId: string): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS active
        FROM mcp_provider_profiles
        WHERE provider = ? AND provider_account_id = ? AND revoked_at IS NULL
        LIMIT 1`,
      )
      .bind(provider, providerAccountId)
      .first<{ active: number }>()

    return row !== null
  }
}
