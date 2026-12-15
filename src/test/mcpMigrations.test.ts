// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'

// Owner: migration 0006 rebuilds the profiles table and workspace-connection
// tables. Dropping a parent table cascades into every child table, so a wrong
// rebuild silently revokes every agent's tokens and grants, loses the revoke
// triggers, or fails to preserve legacy single-profile access.
const directory = fileURLToPath(new URL('../../migrations/', import.meta.url))
const migrations = readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()
const apply = (db: DatabaseSync, predicate: (name: string) => boolean) => {
  for (const name of migrations.filter(predicate)) db.exec(readFileSync(`${directory}/${name}`, 'utf8'))
}
const profileId = '11111111-1111-4111-8111-111111111111'
const googleProfileId = '22222222-2222-4222-8222-222222222222'
const count = (db: DatabaseSync, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count

describe('migration 0006', () => {
  it('applies cleanly from scratch and enforces provider targets, partial uniqueness and connection triggers', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    apply(db, () => true)

    const insertProfile = (
      id: string,
      provider: string,
      columns: string,
      values: string,
      targetKey: string,
    ) => db.exec(`
      INSERT INTO mcp_provider_profiles (
        profile_id, provider, provider_account_id, target_key, time_zone,
        encrypted_refresh_token, created_at, updated_at, ${columns}
      ) VALUES ('${id}', '${provider}', 'acct-1', '${targetKey}', 'UTC', 'secret', 'now', 'now', ${values})`)

    insertProfile(
      'dropbox-1',
      'dropbox',
      'dropbox_path',
      "'/Inbox.md'",
      '/inbox.md',
    )
    insertProfile(
      'dropbox-2',
      'dropbox',
      'dropbox_path',
      "'/Work.md'",
      '/work.md',
    )
    insertProfile(
      'drive-1',
      'google-drive',
      'google_file_id, google_file_name',
      "'file-1', 'drive.md'",
      'file-1',
    )

    // Dropbox and Google Drive only; OneDrive is not part of upstream's schema.
    expect(() => insertProfile('ms-1', 'onedrive', 'daily_folder_id', "'/folder'", 'x'))
      .toThrow(/CHECK/)

    // Canonical target identity is case-insensitive for Dropbox paths.
    expect(() =>
      insertProfile('dropbox-dup', 'dropbox', 'dropbox_path', "'/inbox.md'", '/inbox.md'),
    ).toThrow(/UNIQUE/)
    expect(() =>
      insertProfile('drive-dup', 'google-drive', 'google_file_id, google_file_name', "'file-1', 'dup.md'", 'file-1'),
    ).toThrow(/UNIQUE/)

    // A revoked profile with the same target does not block a new active one.
    db.exec(`UPDATE mcp_provider_profiles SET revoked_at = '2026-02-01' WHERE profile_id = 'dropbox-1'`)
    insertProfile('dropbox-reenabled', 'dropbox', 'dropbox_path', "'/inbox.md'", '/inbox.md')

    expect(
      db.prepare('SELECT target_key FROM mcp_provider_profiles WHERE profile_id = ?')
        .get('dropbox-reenabled'),
    ).toEqual({ target_key: '/inbox.md' })
    expect(
      db.prepare('SELECT target_key FROM mcp_provider_profiles WHERE profile_id = ?')
        .get('drive-1'),
    ).toEqual({ target_key: 'file-1' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    // Connection members use generalized workspace keys/labels/order and revoke independently.
    db.exec(`
      INSERT INTO mcp_connections (connection_id, created_at, updated_at)
      VALUES ('conn-1', 'now', 'now');
      INSERT INTO mcp_connection_members (
        connection_id, workspace_key, workspace_label, display_order, profile_id, created_at
      ) VALUES
        ('conn-1', 'journal', 'My Journal', 1, 'dropbox-reenabled', 'now'),
        ('conn-1', 'work', 'Work', 0, 'drive-1', 'now');
      INSERT INTO mcp_personal_tokens (
        token_id, connection_id, name, token_hash, token_prefix, created_at
      ) VALUES ('conn-token', 'conn-1', 'Combined', '${'9'.repeat(64)}', 'rvl_conn', 'now');
      INSERT INTO mcp_oauth_clients (client_id, registration_hash, redirect_uris, created_at)
      VALUES ('client-1', '${'b'.repeat(64)}', '[]', 'now');
      INSERT INTO mcp_oauth_token_families (family_id, connection_id, client_id, resource, created_at)
      VALUES ('conn-family', 'conn-1', 'client-1', 'https://mcp', 'now');
    `)

    db.exec(`UPDATE mcp_provider_profiles SET revoked_at = '2026-03-02' WHERE profile_id = 'drive-1'`)
    expect(
      db.prepare("SELECT revoked_at FROM mcp_connection_members WHERE connection_id = 'conn-1' AND workspace_key = 'work'").get(),
    ).toEqual({ revoked_at: '2026-03-02' })
    expect(db.prepare("SELECT revoked_at FROM mcp_connections WHERE connection_id = 'conn-1'").get())
      .toEqual({ revoked_at: null })
    expect(db.prepare("SELECT revoked_at FROM mcp_personal_tokens WHERE token_id = 'conn-token'").get())
      .toEqual({ revoked_at: null })

    // Re-enabling the profile does not clear the revoked membership row.
    db.exec(`UPDATE mcp_provider_profiles SET revoked_at = NULL WHERE profile_id = 'drive-1'`)
    expect(
      db.prepare("SELECT revoked_at FROM mcp_connection_members WHERE connection_id = 'conn-1' AND workspace_key = 'work'").get(),
    ).toEqual({ revoked_at: '2026-03-02' })

    // Revoking the final active member revokes the connection and connection credentials.
    db.exec(`UPDATE mcp_provider_profiles SET revoked_at = '2026-03-03' WHERE profile_id = 'dropbox-reenabled'`)
    expect(db.prepare("SELECT revoked_at FROM mcp_connections WHERE connection_id = 'conn-1'").get())
      .toEqual({ revoked_at: '2026-03-03' })
    expect(db.prepare("SELECT revoked_at FROM mcp_personal_tokens WHERE token_id = 'conn-token'").get())
      .toEqual({ revoked_at: '2026-03-03' })
    expect(db.prepare("SELECT revoked_at FROM mcp_oauth_token_families WHERE family_id = 'conn-family'").get())
      .toEqual({ revoked_at: '2026-03-03' })
    db.close()
  })

  it('upgrades a populated 0005 database preserving profiles, tokens, OAuth grants and write history', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    apply(db, (name) => name < '0006')
    db.exec(`
      INSERT INTO mcp_provider_profiles (
        profile_id, provider, provider_account_id, dropbox_path, time_zone,
        encrypted_refresh_token, created_at, updated_at, daily_folder_id
      ) VALUES ('${profileId}', 'dropbox', 'dbid:1', '/Inbox.md', 'UTC', 'secret-db',
        '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'id:daily');
      INSERT INTO mcp_provider_profiles (
        profile_id, provider, provider_account_id, google_file_id, google_folder_id,
        google_file_name, time_zone, encrypted_refresh_token, created_at, updated_at
      ) VALUES ('${googleProfileId}', 'google-drive', 'google:1', 'drive-file-1', 'drive-folder-1',
        'notes.md', 'Europe/Rome', 'secret-drive',
        '2026-01-05T00:00:00.000Z', '2026-02-05T00:00:00.000Z');
      INSERT INTO mcp_personal_tokens (token_id, profile_id, name, token_hash, token_prefix, created_at)
      VALUES ('token-1', '${profileId}', 'Laptop', '${'a'.repeat(64)}', 'rvl_abcd', '2026-01-02T00:00:00.000Z');
      INSERT INTO mcp_write_operations (profile_id, operation_id, input_hash, state, result_json, created_at, updated_at)
      VALUES ('${profileId}', 'op-1', '${'f'.repeat(64)}', 'completed', '{}', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
      INSERT INTO mcp_oauth_clients (client_id, registration_hash, redirect_uris, created_at)
      VALUES ('client-1', '${'b'.repeat(64)}', '[]', '2026-01-01T00:00:00.000Z');
      INSERT INTO mcp_oauth_authorization_codes (code_hash, profile_id, client_id, redirect_uri, code_challenge, scopes, resource, created_at, expires_at)
      VALUES ('${'c'.repeat(64)}', '${profileId}', 'client-1', 'https://cb', 'challenge', 'notes:read', 'https://mcp', '2026-01-01T00:00:00.000Z', '2026-01-01T00:05:00.000Z');
      INSERT INTO mcp_oauth_token_families (family_id, profile_id, client_id, resource, created_at)
      VALUES ('family-1', '${profileId}', 'client-1', 'https://mcp', '2026-01-01T00:00:00.000Z');
      INSERT INTO mcp_oauth_token_grants (grant_id, family_id, access_token_hash, refresh_token_hash, scopes, created_at, access_expires_at, refresh_expires_at)
      VALUES ('grant-1', 'family-1', '${'d'.repeat(64)}', '${'e'.repeat(64)}', 'notes:read', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', '2026-01-31T00:00:00.000Z');
    `)

    apply(db, (name) => name >= '0006')

    expect(count(db, 'mcp_provider_profiles')).toBe(2)
    for (const table of [
      'mcp_personal_tokens',
      'mcp_write_operations',
      'mcp_oauth_authorization_codes',
      'mcp_oauth_token_families',
      'mcp_oauth_token_grants',
    ]) {
      expect(count(db, table), table).toBe(1)
    }
    expect(
      db.prepare('SELECT target_key, daily_folder_id, updated_at, credential_refreshed_at FROM mcp_provider_profiles WHERE profile_id = ?').get(profileId),
    ).toEqual({
      target_key: '/inbox.md',
      daily_folder_id: 'id:daily',
      updated_at: '2026-02-01T00:00:00.000Z',
      credential_refreshed_at: '2026-02-01T00:00:00.000Z',
    })
    expect(
      db.prepare('SELECT target_key, credential_refreshed_at FROM mcp_provider_profiles WHERE profile_id = ?').get(googleProfileId),
    ).toEqual({
      target_key: 'drive-file-1',
      credential_refreshed_at: '2026-02-05T00:00:00.000Z',
    })
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'mcp_v6_%' OR name LIKE '%_v6'").all()).toEqual([])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    // Restored legacy child rows stay linked by profile_id and have no connection_id.
    expect(db.prepare('SELECT connection_id FROM mcp_personal_tokens').get())
      .toEqual({ connection_id: null })
    expect(db.prepare('SELECT profile_id, connection_id FROM mcp_oauth_token_families').get())
      .toEqual({ profile_id: profileId, connection_id: null })
    expect(db.prepare('SELECT profile_id, connection_id FROM mcp_write_operations').get())
      .toEqual({ profile_id: profileId, connection_id: null })

    // The rebuilt schema supports connection-scoped tokens and write operations too.
    db.exec(`
      INSERT INTO mcp_connections (connection_id, created_at, updated_at)
      VALUES ('conn-upgraded', 'now', 'now');
      INSERT INTO mcp_write_operations (profile_id, connection_id, operation_id, input_hash, state, result_json, created_at, updated_at)
      VALUES (NULL, 'conn-upgraded', 'conn-op', '${'1'.repeat(64)}', 'completed', '{}', 'now', 'now');
    `)
    expect(() =>
      db.exec(`INSERT INTO mcp_write_operations (profile_id, connection_id, operation_id, input_hash, state, result_json, created_at, updated_at)
        VALUES ('${profileId}', 'conn-upgraded', 'bad-op', '${'2'.repeat(64)}', 'completed', '{}', 'now', 'now')`),
    ).toThrow(/CHECK/)

    // Existing revoke triggers still propagate to restored tokens and grants.
    db.exec(`UPDATE mcp_provider_profiles SET revoked_at = '2026-03-01T00:00:00.000Z', encrypted_refresh_token = '' WHERE profile_id = '${profileId}'`)
    expect(db.prepare('SELECT revoked_at FROM mcp_personal_tokens').get())
      .toEqual({ revoked_at: '2026-03-01T00:00:00.000Z' })
    expect(db.prepare('SELECT revoked_at FROM mcp_oauth_token_families').get())
      .toEqual({ revoked_at: '2026-03-01T00:00:00.000Z' })
    db.exec(`DELETE FROM mcp_provider_profiles WHERE profile_id = '${profileId}'`)
    expect(count(db, 'mcp_personal_tokens') + count(db, 'mcp_oauth_token_grants')).toBe(0)
    db.close()
  })

  it('folds Latin-1 uppercase Dropbox paths consistently during 0006 backfill', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    apply(db, (name) => name < '0006')

    const existingId = '33333333-3333-4333-8333-333333333333'
    db.prepare(`
      INSERT INTO mcp_provider_profiles (
        profile_id, provider, provider_account_id, dropbox_path, time_zone,
        encrypted_refresh_token, created_at, updated_at
      ) VALUES (?, 'dropbox', 'dbid:accent', '/ÉCOLE.md', 'UTC', 'enc', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')
    `).run(existingId)

    apply(db, (name) => name >= '0006')

    expect(
      db.prepare('SELECT target_key FROM mcp_provider_profiles WHERE profile_id = ?').get(existingId),
    ).toEqual({ target_key: '/école.md' })

    expect(() =>
      db.prepare(`
        INSERT INTO mcp_provider_profiles (
          profile_id, provider, provider_account_id, target_key, dropbox_path, time_zone,
          encrypted_refresh_token, created_at, updated_at
        ) VALUES ('44444444-4444-4444-8444-444444444444', 'dropbox', 'dbid:accent', '/école.md', '/école.md', 'UTC', 'enc2', 'now', 'now')
      `).run(),
    ).toThrow(/UNIQUE/)
    db.close()
  })
})
