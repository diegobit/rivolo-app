import { ProviderProfileRepository, type Provider } from './providerProfiles'

// Some providers expire refresh tokens that sit idle for long periods: Google's
// can lapse after months without use, Microsoft's after 90 days. Agents that
// call the hosted MCP only now and then would otherwise lose access, so the
// scheduled job refreshes stored credentials for notebooks an agent still uses.
//
// Only profiles an agent still uses are kept alive: the stored credential can
// reach the user's whole cloud account, and expiry is what retires abandoned
// ones.

export type CredentialKeepAliveOptions = {
  // Refresh credentials last saved or refreshed before this many days ago.
  refreshAfterDays?: number
  // Keep a profile alive only if a personal token or OAuth grant of it was
  // created or used within this many days.
  activeWithinDays?: number
  // Each refresh is one outgoing request; a scheduled run has a request cap.
  limit?: number
  now?: () => Date
}

export type CredentialKeepAliveStats = {
  due: number
  refreshed: number
  failed: number
}

export type ProviderRefreshResult = { refresh_token?: string }

export type ProviderCredentialRefresher =
  | Partial<Record<Provider, (refreshToken: string) => Promise<ProviderRefreshResult>>>
  | ((
      provider: Provider,
      refreshToken: string,
    ) => Promise<ProviderRefreshResult>)

const DAY_MS = 24 * 60 * 60 * 1000
const SUPPORTED_PROVIDERS: readonly Provider[] = ['dropbox', 'google-drive', 'onedrive']

const refresherFor = (
  refresher: ProviderCredentialRefresher,
): Array<[Provider, (refreshToken: string) => Promise<ProviderRefreshResult>]> => {
  if (typeof refresher === 'function') {
    return SUPPORTED_PROVIDERS.map((provider) => [
      provider,
      (refreshToken: string) => refresher(provider, refreshToken),
    ])
  }
  return SUPPORTED_PROVIDERS.flatMap((provider) => {
    const handler = refresher[provider]
    return handler ? [[provider, handler] as const] : []
  })
}

export async function refreshIdleProviderCredentials(
  db: D1Database,
  encryptionSecret: string,
  refresher: ProviderCredentialRefresher,
  options: CredentialKeepAliveOptions = {},
): Promise<CredentialKeepAliveStats> {
  const refreshers = refresherFor(refresher)
  if (refreshers.length === 0) return { due: 0, refreshed: 0, failed: 0 }
  const handlers = new Map(refreshers)

  const now = (options.now ?? (() => new Date()))()
  const refreshCutoff = new Date(
    now.getTime() - (options.refreshAfterDays ?? 30) * DAY_MS,
  ).toISOString()
  const activeCutoff = new Date(
    now.getTime() - (options.activeWithinDays ?? 90) * DAY_MS,
  ).toISOString()

  const providerPlaceholders = [...handlers.keys()].map(() => '?').join(', ')

  // The stalest credentials come first, so a capped run never starves them.
  const due = await db
    .prepare(
      `SELECT profile.profile_id, profile.provider
      FROM mcp_provider_profiles AS profile
      WHERE profile.provider IN (${providerPlaceholders})
        AND profile.revoked_at IS NULL
        AND profile.encrypted_refresh_token <> ''
        AND COALESCE(profile.credential_refreshed_at, profile.updated_at) < ?
        AND (
          EXISTS (
            SELECT 1 FROM mcp_personal_tokens AS token
            WHERE token.profile_id = profile.profile_id
              AND token.revoked_at IS NULL
              AND COALESCE(token.last_used_at, token.created_at) >= ?
          )
          OR EXISTS (
            SELECT 1 FROM mcp_oauth_token_families AS family
            INNER JOIN mcp_oauth_token_grants AS grant_row
              ON grant_row.family_id = family.family_id
            WHERE family.profile_id = profile.profile_id
              AND family.revoked_at IS NULL
              AND grant_row.created_at >= ?
          )
          OR EXISTS (
            SELECT 1 FROM mcp_connection_members AS member
            INNER JOIN mcp_connections AS conn
              ON conn.connection_id = member.connection_id
            INNER JOIN mcp_personal_tokens AS token
              ON token.connection_id = conn.connection_id
            WHERE member.profile_id = profile.profile_id
              AND member.revoked_at IS NULL
              AND conn.revoked_at IS NULL
              AND token.revoked_at IS NULL
              AND COALESCE(token.last_used_at, token.created_at) >= ?
          )
          OR EXISTS (
            SELECT 1 FROM mcp_connection_members AS member
            INNER JOIN mcp_connections AS conn
              ON conn.connection_id = member.connection_id
            INNER JOIN mcp_oauth_token_families AS family
              ON family.connection_id = conn.connection_id
            INNER JOIN mcp_oauth_token_grants AS grant_row
              ON grant_row.family_id = family.family_id
            WHERE member.profile_id = profile.profile_id
              AND member.revoked_at IS NULL
              AND conn.revoked_at IS NULL
              AND family.revoked_at IS NULL
              AND grant_row.created_at >= ?
          )
        )
      ORDER BY COALESCE(profile.credential_refreshed_at, profile.updated_at) ASC
      LIMIT ?`,
    )
    .bind(...handlers.keys(), refreshCutoff, activeCutoff, activeCutoff, activeCutoff, activeCutoff, options.limit ?? 25)
    .all<{ profile_id: string; provider: Provider }>()

  const dueRows = due.results ?? []
  const repository = new ProviderProfileRepository(db, encryptionSecret, () => now)
  let refreshed = 0
  let failed = 0
  for (const row of dueRows) {
    const handler = handlers.get(row.provider)
    if (!handler) continue
    try {
      const current = await repository.decryptCredential(row.profile_id)
      if (!current) continue
      const token = await handler(current)
      // Saving the same token still records the refresh time.
      await repository.updateCredential(row.profile_id, token.refresh_token ?? current)
      refreshed += 1
    } catch (error) {
      // A revoked consent or reset password needs the user to enable Agent
      // access again; the profile stays as it is until then.
      failed += 1
      const code = (error as { code?: unknown } | null)?.code ?? null
      console.warn('[mcp-credential-keepalive] refresh failed', {
        profileId: row.profile_id,
        provider: row.provider,
        code,
      })
      // A grant the provider rejected stays rejected. Record the attempt so dead
      // credentials do not take every slot ahead of healthy ones each day.
      // Other errors may be transient and keep their place for tomorrow.
      if (code === 'invalid_grant') {
        await db
          .prepare(
            `UPDATE mcp_provider_profiles SET credential_refreshed_at = ?
            WHERE profile_id = ? AND revoked_at IS NULL`,
          )
          .bind(now.toISOString(), row.profile_id)
          .run()
          .catch(() => undefined)
      }
    }
  }
  return { due: dueRows.length, refreshed, failed }
}

export const refreshIdleMcpCredentials = refreshIdleProviderCredentials
