// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { refreshIdleProviderCredentials } from '../../functions/_lib/mcpCredentialKeepAlive'
import { ProviderProfileRepository, type ProviderProfileInput } from '../../functions/_lib/providerProfiles'
import { SqliteD1, closeTestDatabases } from './helpers/d1'

// Owner: Agent access credentials for every provider must refresh
// before providers expire idle tokens while agents still use them, and
// abandoned profiles must still lapse.
const SECRET = 'keepalive-secret'
const NOW = new Date('2026-06-01T03:00:00.000Z')
const daysBefore = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000)

const setup = async () => {
  const db = new SqliteD1()
  const create = async (
    account: string,
    created: Date,
    provider: 'dropbox' | 'google-drive' | 'onedrive' = 'dropbox',
    input: Partial<ProviderProfileInput> = {},
  ) => {
    const profiles = new ProviderProfileRepository(db as unknown as D1Database, SECRET, () => created)
    const base = {
      providerAccountId: account,
      timeZone: 'UTC',
      refreshToken: `${account}-refresh`,
      ...input,
    }
    return profiles.createOrUpdate(
      provider === 'dropbox'
        ? { ...base, provider, target: { path: `/${account}.md` } }
        : provider === 'onedrive'
          ? { ...base, provider, target: { folder: `/drives/d/items/${account}`, folderName: account } }
          : { ...base, provider, target: { fileId: `${account}-file`, fileName: `${account}.md` }, folderId: `${account}-folder` },
    )
  }
  const personalToken = (profileId: string, lastUsed: Date | null, created = daysBefore(200)) =>
    db.database.prepare(`
      INSERT INTO mcp_personal_tokens (token_id, profile_id, name, token_hash, token_prefix, created_at, last_used_at)
      VALUES (?, ?, 'Agent', ?, 'rvl_test', ?, ?)`)
      .run(
        crypto.randomUUID(),
        profileId,
        crypto.randomUUID().replace(/-/g, '').padEnd(64, '0'),
        created.toISOString(),
        lastUsed?.toISOString() ?? null,
      )
  const connectionToken = (profileId: string, lastUsed: Date, created = daysBefore(200)) => {
    const connectionId = crypto.randomUUID()
    db.database.prepare(`
      INSERT INTO mcp_connections (connection_id, created_at, updated_at)
      VALUES (?, ?, ?)`)
      .run(connectionId, created.toISOString(), created.toISOString())
    db.database.prepare(`
      INSERT INTO mcp_connection_members (connection_id, workspace_key, workspace_label, display_order, profile_id, created_at)
      VALUES (?, 'work', 'Work', 0, ?, ?)`)
      .run(connectionId, profileId, created.toISOString())
    db.database.prepare(`
      INSERT INTO mcp_personal_tokens (token_id, connection_id, name, token_hash, token_prefix, created_at, last_used_at)
      VALUES (?, ?, 'Connection Agent', ?, 'rvl_test', ?, ?)`)
      .run(
        crypto.randomUUID(),
        connectionId,
        crypto.randomUUID().replace(/-/g, '').padEnd(64, '1'),
        created.toISOString(),
        lastUsed.toISOString(),
      )
  }
  const oauthGrant = (profileId: string, created: Date) => {
    const family = crypto.randomUUID()
    db.database.prepare(`INSERT OR IGNORE INTO mcp_oauth_clients (client_id, registration_hash, redirect_uris, created_at)
      VALUES ('client', '${'f'.repeat(64)}', '[]', '2026-01-01T00:00:00.000Z')`).run()
    db.database.prepare(`INSERT INTO mcp_oauth_token_families (family_id, profile_id, client_id, resource, created_at)
      VALUES (?, ?, 'client', 'https://mcp', ?)`).run(family, profileId, created.toISOString())
    db.database.prepare(`INSERT INTO mcp_oauth_token_grants (grant_id, family_id, access_token_hash, refresh_token_hash, scopes, created_at, access_expires_at, refresh_expires_at)
      VALUES (?, ?, ?, ?, 'notes:read', ?, ?, ?)`).run(
      crypto.randomUUID(),
      family,
      crypto.randomUUID().replace(/-/g, '').padEnd(64, 'a'),
      crypto.randomUUID().replace(/-/g, '').padEnd(64, 'b'),
      created.toISOString(),
      created.toISOString(),
      created.toISOString(),
    )
  }
  const credential = (profileId: string) =>
    new ProviderProfileRepository(db as unknown as D1Database, SECRET).decryptCredential(profileId)
  return { db, create, personalToken, connectionToken, oauthGrant, credential }
}

afterEach(() => {
  vi.restoreAllMocks()
  closeTestDatabases()
})

describe('provider credential keep-alive', () => {
  it('refreshes stale credentials of profiles an agent still uses, and leaves the rest to expire', async () => {
    const { db, create, personalToken, connectionToken, oauthGrant, credential } = await setup()
    const dropbox = await create('dropbox', daysBefore(45), 'dropbox')
    personalToken(dropbox.profileId, daysBefore(60))
    const googleOauth = await create('google-oauth', daysBefore(45), 'google-drive')
    oauthGrant(googleOauth.profileId, daysBefore(10))
    const googleConnection = await create('google-connection', daysBefore(45), 'google-drive', { providerAccountId: 'same-account' })
    connectionToken(googleConnection.profileId, daysBefore(20))
    const oneDrive = await create('onedrive', daysBefore(45), 'onedrive')
    connectionToken(oneDrive.profileId, daysBefore(20))
    const abandoned = await create('abandoned', daysBefore(45), 'dropbox')
    personalToken(abandoned.profileId, daysBefore(120))
    const fresh = await create('fresh', daysBefore(5), 'google-drive')
    personalToken(fresh.profileId, daysBefore(1))
    const revoked = await create('revoked', daysBefore(45), 'dropbox')
    personalToken(revoked.profileId, daysBefore(1))
    await new ProviderProfileRepository(db as unknown as D1Database, SECRET, () => daysBefore(40)).revoke(revoked.profileId)

    const refreshDropbox = vi.fn(async (token: string) => ({ refresh_token: `${token}-next` }))
    const refreshGoogle = vi.fn(async (token: string) => ({ refresh_token: `${token}-next` }))
    const refreshOneDrive = vi.fn(async (token: string) => ({ refresh_token: `${token}-next` }))
    const stats = await refreshIdleProviderCredentials(
      db as unknown as D1Database,
      SECRET,
      { dropbox: refreshDropbox, 'google-drive': refreshGoogle, onedrive: refreshOneDrive },
      { now: () => NOW },
    )

    expect(stats).toEqual({ due: 4, refreshed: 4, failed: 0 })
    expect(refreshDropbox.mock.calls.map(([token]) => token)).toEqual(['dropbox-refresh'])
    expect(refreshGoogle.mock.calls.map(([token]) => token).sort()).toEqual([
      'google-connection-refresh',
      'google-oauth-refresh',
    ])
    expect(await credential(dropbox.profileId)).toBe('dropbox-refresh-next')
    expect(await credential(googleOauth.profileId)).toBe('google-oauth-refresh-next')
    expect(await credential(googleConnection.profileId)).toBe('google-connection-refresh-next')
    expect(await credential(oneDrive.profileId)).toBe('onedrive-refresh-next')
    expect(await credential(abandoned.profileId)).toBe('abandoned-refresh')
    expect(await credential(fresh.profileId)).toBe('fresh-refresh')
    // Refreshing is not a Settings change.
    expect(
      db.get('SELECT updated_at, credential_refreshed_at FROM mcp_provider_profiles WHERE profile_id = ?', dropbox.profileId),
    ).toEqual({
      updated_at: daysBefore(45).toISOString(),
      credential_refreshed_at: NOW.toISOString(),
    })

    // The next run finds nothing due.
    refreshDropbox.mockClear()
    refreshGoogle.mockClear()
    expect(
      await refreshIdleProviderCredentials(
        db as unknown as D1Database,
        SECRET,
        { dropbox: refreshDropbox, 'google-drive': refreshGoogle, onedrive: refreshOneDrive },
        { now: () => NOW },
      ),
    ).toEqual({ due: 0, refreshed: 0, failed: 0 })
  })

  it('takes the stalest profiles first within the per-run limit and survives a failed refresh', async () => {
    const { db, create, personalToken, credential } = await setup()
    const older = await create('older', daysBefore(80), 'dropbox')
    const middle = await create('middle', daysBefore(60), 'dropbox')
    const newer = await create('newer', daysBefore(40), 'dropbox')
    for (const profile of [older, middle, newer]) personalToken(profile.profileId, null, daysBefore(70))
    const refreshDropbox = vi.fn(async (token: string) => {
      if (token === 'older-refresh') {
        throw Object.assign(new Error('expired'), { code: 'invalid_grant' })
      }
      return {}
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const stats = await refreshIdleProviderCredentials(
      db as unknown as D1Database,
      SECRET,
      { dropbox: refreshDropbox },
      { now: () => NOW, limit: 2 },
    )

    expect(stats).toEqual({ due: 2, refreshed: 1, failed: 1 })
    expect(refreshDropbox.mock.calls.map(([token]) => token)).toEqual([
      'older-refresh',
      'middle-refresh',
    ])
    // A response without a new token still records the refresh.
    expect(await credential(middle.profileId)).toBe('middle-refresh')
    expect(
      db.get('SELECT credential_refreshed_at FROM mcp_provider_profiles WHERE profile_id = ?', middle.profileId)?.credential_refreshed_at,
    ).toBe(NOW.toISOString())
    expect(await credential(older.profileId)).toBe('older-refresh')
  })

  it('does not let a rejected grant hold its slot ahead of healthy credentials on later runs', async () => {
    const { db, create, personalToken, credential } = await setup()
    const dead = await create('dead', daysBefore(80), 'google-drive')
    const healthy = await create('healthy', daysBefore(60), 'google-drive')
    for (const profile of [dead, healthy]) personalToken(profile.profileId, daysBefore(10))
    const refreshGoogle = vi.fn(async (token: string) => {
      if (token === 'dead-refresh') {
        throw Object.assign(new Error('expired'), { code: 'invalid_grant' })
      }
      return { refresh_token: `${token}-next` }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const run = (now: Date) =>
      refreshIdleProviderCredentials(
        db as unknown as D1Database,
        SECRET,
        { 'google-drive': refreshGoogle },
        { now: () => now, limit: 1 },
      )

    expect(await run(NOW)).toEqual({ due: 1, refreshed: 0, failed: 1 })
    expect(await run(new Date(NOW.getTime() + 24 * 60 * 60 * 1000))).toEqual({
      due: 1,
      refreshed: 1,
      failed: 0,
    })
    expect(refreshGoogle.mock.calls.map(([token]) => token)).toEqual([
      'dead-refresh',
      'healthy-refresh',
    ])
    expect(await credential(healthy.profileId)).toBe('healthy-refresh-next')
  })
})
