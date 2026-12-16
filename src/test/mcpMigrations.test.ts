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

// Owner: migration 0007 rebuilds the profiles table again to allow OneDrive. A
// wrong rebuild cascades into every membership, token, grant and write record,
// drops a revoke trigger, or cancels a setup in progress.
describe('migration 0007', () => {
  const rows = (db: DatabaseSync, table: string) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[]
  const tables = (db: DatabaseSync) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(({ name }) => name)
  const REBUILT = ['mcp_provider_profiles', 'mcp_setup_targets']

  const populated0006 = () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    apply(db, (name) => name < '0007')
    db.exec(`
      INSERT INTO mcp_provider_profiles (
        profile_id, provider, provider_account_id, target_key, provider_email, provider_name, dropbox_path,
        google_file_id, google_folder_id, google_file_name, time_zone, encrypted_refresh_token,
        created_at, updated_at, revoked_at, daily_folder_id, credential_refreshed_at
      ) VALUES
        ('legacy', 'dropbox', 'dbid:1', '/inbox.md', 'a@example.test', 'A', '/Inbox.md', NULL, NULL, NULL, 'UTC', 'secret-1', 'c1', 'u1', NULL, 'id:daily', 'r1'),
        ('home', 'dropbox', 'dbid:1', '/home.md', NULL, NULL, '/Home.md', NULL, NULL, NULL, 'UTC', 'secret-2', 'c2', 'u2', NULL, NULL, 'r2'),
        ('work', 'google-drive', 'google:1', 'file-1', 'b@example.test', 'B', NULL, 'file-1', 'folder-1', 'work.md', 'Europe/Rome', 'secret-3', 'c3', 'u3', NULL, 'daily-1', 'r3'),
        ('old', 'google-drive', 'google:1', 'file-1', NULL, NULL, NULL, 'file-1', NULL, 'work.md', 'UTC', '', 'c4', 'u4', 'x4', NULL, NULL);
      INSERT INTO mcp_connections VALUES ('both', 'c', 'u', NULL), ('ended', 'c', 'u', 'x4');
      INSERT INTO mcp_connection_members VALUES
        ('both', 'work', 'Work', 0, 'work', 'c', NULL), ('both', 'home', 'Home', 1, 'home', 'c', NULL), ('ended', 'work', 'Old work', 0, 'old', 'c', 'x4');
      INSERT INTO mcp_personal_tokens (token_id, profile_id, connection_id, name, token_hash, token_prefix, created_at, last_used_at, revoked_at) VALUES
        ('t1', 'legacy', NULL, 'Laptop', '${'a'.repeat(64)}', 'rvl_aaaa', 'c', 'l', NULL),
        ('t2', NULL, 'both', 'Desk', '${'b'.repeat(64)}', 'rvl_bbbb', 'c', NULL, NULL),
        ('t3', NULL, 'ended', 'Old', '${'c'.repeat(64)}', 'rvl_cccc', 'c', NULL, 'x4');
      INSERT INTO mcp_oauth_clients (client_id, registration_hash, redirect_uris, created_at) VALUES ('client', '${'d'.repeat(64)}', '[]', 'c');
      INSERT INTO mcp_oauth_authorization_codes (code_hash, profile_id, connection_id, client_id, redirect_uri, code_challenge, scopes, resource, created_at, expires_at) VALUES
        ('${'e'.repeat(64)}', NULL, 'both', 'client', 'https://cb', 'challenge', 'notes:read', 'https://mcp', 'c', 'e');
      INSERT INTO mcp_oauth_token_families (family_id, profile_id, connection_id, client_id, resource, created_at, revoked_at) VALUES
        ('f1', 'legacy', NULL, 'client', 'https://mcp', 'c', NULL), ('f2', NULL, 'both', 'client', 'https://mcp', 'c', NULL), ('f3', NULL, 'ended', 'client', 'https://mcp', 'c', 'x4');
      INSERT INTO mcp_oauth_token_grants (grant_id, family_id, access_token_hash, refresh_token_hash, scopes, created_at, access_expires_at, refresh_expires_at, access_revoked_at, refresh_used_at) VALUES
        ('g1', 'f1', '${'1'.repeat(64)}', '${'2'.repeat(64)}', 'notes:read', 'c', 'a', 'r', NULL, NULL),
        ('g2', 'f2', '${'3'.repeat(64)}', '${'4'.repeat(64)}', 'notes:read notes:write', 'c', 'a', 'r', NULL, 'used');
      INSERT INTO mcp_write_operations (profile_id, connection_id, operation_id, input_hash, state, result_json, created_at, updated_at) VALUES
        ('legacy', NULL, 'op-1', 'h1', 'completed', '{}', 'c', 'u'), ('work', NULL, 'op-1', 'h2', 'pending', NULL, 'c', 'u'), (NULL, 'both', 'op-2', 'h3', 'completed', '{}', 'c', 'u');
      INSERT INTO mcp_setup_transactions (transaction_id, browser_token_hash, requested_workspaces, created_at, expires_at) VALUES ('setup', '${'5'.repeat(64)}', '[]', 'c', 'e');
      INSERT INTO mcp_setup_targets (transaction_id, workspace_key, workspace_label, display_order, provider, provider_account_id, target_key, dropbox_path, time_zone, encrypted_refresh_token, verified_at)
        VALUES ('setup', 'home', 'Home', 1, 'dropbox', 'dbid:1', '/home.md', '/Home.md', 'UTC', 'staged', 'v');
    `)
    return db
  }

  it('keeps every row, index and trigger of a populated 0006 database', () => {
    const db = populated0006()
    const names = tables(db)
    const before = new Map(names.map((name) => [name, rows(db, name)]))
    const schema = () => db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT IN ('mcp_provider_profiles', 'mcp_setup_targets') ORDER BY type, name`).all()
    const schemaBefore = schema()
    for (const name of names) expect(before.get(name)!.length, name).toBeGreaterThan(0)

    apply(db, (name) => name >= '0007')

    expect(tables(db)).toEqual(names)
    expect(schema()).toEqual(schemaBefore)
    for (const name of names) {
      const added = REBUILT.includes(name) ? { onedrive_folder_name: null } : {}
      expect(rows(db, name), name).toEqual(before.get(name)!.map((row) => ({ ...row, ...added })))
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })

    // The recreated triggers and cascades still reach only the revoked profile.
    db.exec("UPDATE mcp_provider_profiles SET revoked_at = 'now' WHERE profile_id = 'legacy'")
    expect(db.prepare("SELECT token_id FROM mcp_personal_tokens WHERE revoked_at = 'now'").all()).toEqual([{ token_id: 't1' }])
    expect(db.prepare("SELECT family_id FROM mcp_oauth_token_families WHERE revoked_at = 'now'").all()).toEqual([{ family_id: 'f1' }])
    db.exec("UPDATE mcp_provider_profiles SET revoked_at = 'now' WHERE profile_id IN ('home', 'work')")
    expect(db.prepare("SELECT revoked_at FROM mcp_connections WHERE connection_id = 'both'").get()).toEqual({ revoked_at: 'now' })
    expect(db.prepare("SELECT revoked_at FROM mcp_personal_tokens WHERE token_id = 't2'").get()).toEqual({ revoked_at: 'now' })
    db.exec("DELETE FROM mcp_provider_profiles WHERE profile_id = 'work'")
    expect(db.prepare("SELECT COUNT(*) AS count FROM mcp_write_operations WHERE operation_id = 'op-1'").get()).toEqual({ count: 1 })
    db.close()
  })

  it('accepts a OneDrive profile only with its folder address, and one active profile per account and folder', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    apply(db, () => true)
    const folder = '/drives/ABC/items/ABC!1'
    const insert = (id: string, values: Record<string, string>) => {
      const row: Record<string, string> = { profile_id: id, provider: 'onedrive', provider_account_id: 'ms-1', target_key: folder.toLowerCase(),
        daily_folder_id: folder, onedrive_folder_name: 'Team', time_zone: 'UTC', encrypted_refresh_token: 's', created_at: 'c', updated_at: 'u', ...values }
      const columns = Object.keys(row).filter((key) => row[key] !== '')
      db.prepare(`INSERT INTO mcp_provider_profiles (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((key) => row[key]))
    }
    insert('one', {})
    expect(() => insert('same', { daily_folder_id: '/drives/abc/items/ABC!1' })).toThrow(/UNIQUE/)
    insert('colleague', { provider_account_id: 'ms-2' })
    for (const broken of [
      { daily_folder_id: '' }, { onedrive_folder_name: '' }, { target_key: '/drives/other/items/1' },
      { dropbox_path: '/Inbox.md' }, { google_file_id: 'file' },
    ]) expect(() => insert('broken', { provider_account_id: 'ms-3', ...broken }), JSON.stringify(broken)).toThrow(/CHECK/)
    expect(() => insert('mixed', { provider: 'dropbox', dropbox_path: '/Inbox.md', target_key: '/inbox.md' })).toThrow(/CHECK/)
    db.close()
  })
})
