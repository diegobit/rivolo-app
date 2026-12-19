import assert from 'node:assert/strict'
import { randomBytes, webcrypto } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Smoke the shipped Worker and migrations under workerd/local D1. Never use a
// remote database or a connected provider account; tools/list needs no provider.
const cwd = fileURLToPath(new URL('../', import.meta.url))
const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))
const persistence = await mkdtemp(join(tmpdir(), 'rivolo-mcp-runtime-'))
const encryptionSecret = 'isolated-runtime-fixture-secret'
const profileId = '11111111-1111-4111-8111-111111111111'
const personalProfileId = '33333333-3333-4333-8333-333333333333'
const workProfileId = '44444444-4444-4444-8444-444444444444'
const connectionId = '55555555-5555-4555-8555-555555555555'
const token = `rvl_${randomBytes(32).toString('base64url')}`
const combinedToken = `rvl_${randomBytes(32).toString('base64url')}`
let server

const runD1With = (config, ...args) => {
  const result = spawnSync(process.execPath, [wrangler, 'd1', ...args, '--local', '--config', config, '--persist-to', persistence], { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout
}
const runD1 = (...args) => runD1With('wrangler.mcp.toml', ...args)
const query = (sql) => JSON.parse(runD1('execute', 'MCP_DB', '--json', '--command', sql))[0].results
const sqlFile = async (name, sql) => {
  const path = join(persistence, name)
  await writeFile(path, sql)
  runD1('execute', 'MCP_DB', '--file', path)
}

// Migrates the database as it was before OneDrive, for rows to be upgraded.
const migrateTo = async (last) => {
  const migrations = join(persistence, 'earlier-migrations')
  await mkdir(migrations)
  for (const name of (await readdir(join(cwd, 'migrations'))).filter((name) => name.endsWith('.sql') && name.slice(0, 4) <= last)) {
    await copyFile(join(cwd, 'migrations', name), join(migrations, name))
  }
  const config = join(persistence, 'wrangler.earlier.toml')
  const databaseId = (await readFile(join(cwd, 'wrangler.mcp.toml'), 'utf8')).match(/database_id = "([^"]+)"/)[1]
  await writeFile(config, `name = "earlier"\ncompatibility_date = "2026-06-21"\n[[d1_databases]]\nbinding = "MCP_DB"\ndatabase_name = "rivolo-mcp"\ndatabase_id = "${databaseId}"\nmigrations_dir = "earlier-migrations"\n`)
  runD1With(config, 'migrations', 'apply', 'MCP_DB')
}

try {
  await migrateTo('0006')
  const encoder = new TextEncoder()
  const key = await webcrypto.subtle.importKey('raw', await webcrypto.subtle.digest('SHA-256', encoder.encode(encryptionSecret)), 'AES-GCM', false, ['encrypt'])
  const iv = randomBytes(12)
  const encrypted = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify({ version: 1, token: 'not-a-live-provider-credential' })))
  const credential = `${iv.toString('base64url')}.${Buffer.from(encrypted).toString('base64url')}`
  const hash = Buffer.from(await webcrypto.subtle.digest('SHA-256', encoder.encode(token))).toString('hex')
  const combinedHash = Buffer.from(await webcrypto.subtle.digest('SHA-256', encoder.encode(combinedToken))).toString('hex')
  await sqlFile('fixture.sql', `
    INSERT INTO mcp_provider_profiles (profile_id, provider, provider_account_id, target_key, dropbox_path, time_zone, encrypted_refresh_token, created_at, updated_at)
    VALUES
      ('${profileId}', 'dropbox', 'runtime-fixture-account', '/isolated-fixture.md', '/isolated-fixture.md', 'UTC', '${credential}', '2026-01-01', '2026-01-01'),
      ('${personalProfileId}', 'dropbox', 'runtime-shared-account', '/personal-runtime.md', '/personal-runtime.md', 'Europe/Rome', '${credential}', '2026-01-01', '2026-01-01'),
      ('${workProfileId}', 'dropbox', 'runtime-shared-account', '/work-runtime.md', '/work-runtime.md', 'Europe/Rome', '${credential}', '2026-01-01', '2026-01-01');
    INSERT INTO mcp_connections (connection_id, created_at, updated_at)
    VALUES ('${connectionId}', '2026-01-01', '2026-01-01');
    INSERT INTO mcp_connection_members (connection_id, workspace_key, workspace_label, display_order, profile_id, created_at)
    VALUES
      ('${connectionId}', 'personal', 'Personal', 0, '${personalProfileId}', '2026-01-01'),
      ('${connectionId}', 'work', 'Work', 1, '${workProfileId}', '2026-01-01');
    INSERT INTO mcp_personal_tokens (token_id, profile_id, connection_id, name, token_hash, token_prefix, scopes, created_at)
    VALUES
      ('22222222-2222-4222-8222-222222222222', '${profileId}', NULL, 'Runtime fixture', '${hash}', '${token.slice(0, 12)}', 'notes:read notes:write', '2026-01-01'),
      ('66666666-6666-4666-8666-666666666666', NULL, '${connectionId}', 'Combined fixture', '${combinedHash}', '${combinedToken.slice(0, 12)}', 'notes:read notes:write', '2026-01-01');
  `)

  // D1 enforces foreign keys while it migrates, unlike plain SQLite, so the
  // rebuild in 0007 must keep every connection, member and token here too.
  const rows = () => ['mcp_provider_profiles', 'mcp_connections', 'mcp_connection_members', 'mcp_personal_tokens']
    .map((table) => query(`SELECT * FROM ${table} ORDER BY 1, 2`).map(({ onedrive_folder_name: _added, ...row }) => row))
  const before = rows()
  assert.deepEqual(before.map(({ length }) => length), [3, 1, 2, 2])
  runD1('migrations', 'apply', 'MCP_DB')
  assert.deepEqual(rows(), before)
  assert.deepEqual(query('PRAGMA foreign_key_check'), [])
  const oneDriveToken = `rvl_${randomBytes(32).toString('base64url')}`
  const oneDriveHash = Buffer.from(await webcrypto.subtle.digest('SHA-256', encoder.encode(oneDriveToken))).toString('hex')
  await sqlFile('onedrive.sql', `
    INSERT INTO mcp_provider_profiles (profile_id, provider, provider_account_id, target_key, onedrive_folder_name, daily_folder_id, time_zone, encrypted_refresh_token, created_at, updated_at)
    VALUES ('77777777-7777-4777-8777-777777777777', 'onedrive', 'runtime-fixture-account', '/drives/b!d/items/folder', 'Rivolo', '/drives/b!D/items/folder', 'UTC', '${credential}', '2026-01-01', '2026-01-01');
    INSERT INTO mcp_personal_tokens (token_id, profile_id, name, token_hash, token_prefix, scopes, created_at)
    VALUES ('88888888-8888-4888-8888-888888888888', '77777777-7777-4777-8777-777777777777', 'OneDrive fixture', '${oneDriveHash}', '${oneDriveToken.slice(0, 12)}', 'notes:read notes:write', '2026-01-01');
  `)

  server = spawn(process.execPath, [wrangler, 'dev', '--local', '--config', 'wrangler.mcp.toml', '--persist-to', persistence, '--port', '0', '--var', `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY:${encryptionSecret}`, '--var', 'GOOGLE_CLIENT_SECRET:isolated-runtime-fixture'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  const origin = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Worker startup timed out: ${logs}`)), 30_000)
    const capture = chunk => {
      logs += chunk.toString()
      const match = logs.match(/Ready on (http:\/\/localhost:\d+)/)
      if (match) { clearTimeout(timeout); resolve(match[1]) }
    }
    server.stdout.on('data', capture)
    server.stderr.on('data', capture)
    server.once('exit', code => { clearTimeout(timeout); reject(new Error(`Worker exited ${code}: ${logs}`)) })
  })
  const call = (method, auth = token, params = undefined) => fetch(`${origin}/mcp`, {
    method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(method === 'initialize' ? { params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'runtime-smoke', version: '1.0.0' } } } : params ? { params } : {}) }),
  })
  const unauthenticated = await call('tools/list', null)
  assert.equal(unauthenticated.status, 401)
  assert.match(unauthenticated.headers.get('WWW-Authenticate'), /oauth-protected-resource\/mcp/)
  const metadata = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json()
  assert.equal(metadata.resource, 'https://mcp.rivolo.app/mcp')
  const initialized = await call('initialize')
  assert.equal(initialized.status, 200)
  const { serverInfo, instructions } = (await initialized.json()).result
  assert.deepEqual(serverInfo, {
    name: 'rivolo',
    title: 'Rivolo',
    version: '0.2.1',
    description: 'Rivolo is the no-notes notes app, a daily stream for thoughts, ideas, notes, and todos.',
  })
  assert.equal(instructions, 'Use Rivolo to find notes, ideas, and open todos in the connected daily notebook. When the user asks to save something, append it to the relevant day.')
  const listed = await call('tools/list')
  assert.equal(listed.status, 200)
  const names = (await listed.json()).result.tools.map(tool => tool.name)
  assert(names.includes('list_days') && names.includes('add_to_day') && names.includes('add_to_today'))
  assert.equal((await fetch(`${origin}/mcp`, { headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` } })).status, 405)

  // A Worker without OneDrive credentials keeps serving the other notebooks and
  // says so for this one, before contacting Microsoft.
  assert.equal((await call('tools/list', oneDriveToken)).status, 200)
  const closed = (await (await call('tools/call', oneDriveToken, { name: 'get_day', arguments: { day_id: '2026-10-05' } })).json()).result
  assert.equal(closed.isError, true)
  assert.match(closed.content[0].text, /OneDrive Agent access is temporarily unavailable/)

  await sqlFile('revoke.sql', `UPDATE mcp_provider_profiles SET encrypted_refresh_token = '', revoked_at = '2026-10-11' WHERE profile_id = '${profileId}';`)
  assert.equal((await call('tools/list')).status, 401)
  await sqlFile('reenable.sql', `UPDATE mcp_provider_profiles SET encrypted_refresh_token = '${credential}', revoked_at = NULL WHERE profile_id = '${profileId}';`)
  assert.equal((await call('tools/list')).status, 401, 'profile re-enable must not resurrect the old token')

  // Exercise a generalized two-workspace connection (two Dropbox targets under one account).
  const combinedInit = await call('initialize', combinedToken)
  assert.equal(combinedInit.status, 200)
  const combinedInitResult = (await combinedInit.json()).result
  assert.equal(combinedInitResult.serverInfo.name, 'rivolo')
  assert.match(combinedInitResult.instructions, /Personal/)
  assert.match(combinedInitResult.instructions, /Work/)
  assert.match(combinedInitResult.instructions, /"personal"/)
  assert.match(combinedInitResult.instructions, /"work"/)
  assert.doesNotMatch(combinedInitResult.instructions, /AI Technologies/)
  const combinedTools = (await (await call('tools/list', combinedToken)).json()).result.tools.map(t => t.name)
  assert(combinedTools.includes('list_workspaces') && combinedTools.includes('add_to_day'))
  const workspacesCall = await call('tools/call', combinedToken, { name: 'list_workspaces', arguments: {} })
  const workspacesPayload = JSON.parse((await workspacesCall.json()).result.content[0].text)
  assert.deepEqual(workspacesPayload, {
    workspaces: [
      { workspace: 'personal', label: 'Personal', provider: 'dropbox', daily: false, time_zone: 'Europe/Rome' },
      { workspace: 'work', label: 'Work', provider: 'dropbox', daily: false, time_zone: 'Europe/Rome' },
    ],
  })
  const missingWsWrite = await call('tools/call', combinedToken, { name: 'add_to_day', arguments: { day_id: '2026-10-05', content_md: 'No dest', operation_id: 'runtime-op-1' } })
  assert.equal((await missingWsWrite.json()).result.isError, true)

  // Revoking Work independently leaves Personal active on the combined token; re-enabling Work does not revive it.
  await sqlFile('revoke-work.sql', `UPDATE mcp_provider_profiles SET encrypted_refresh_token = '', revoked_at = '2026-10-12' WHERE profile_id = '${workProfileId}';`)
  const afterWorkRevoke = JSON.parse((await (await call('tools/call', combinedToken, { name: 'list_workspaces', arguments: {} })).json()).result.content[0].text)
  assert.deepEqual(afterWorkRevoke.workspaces.map(w => w.workspace), ['personal'])
  await sqlFile('reenable-work.sql', `UPDATE mcp_provider_profiles SET encrypted_refresh_token = '${credential}', revoked_at = NULL WHERE profile_id = '${workProfileId}';`)
  const afterWorkReenable = JSON.parse((await (await call('tools/call', combinedToken, { name: 'list_workspaces', arguments: {} })).json()).result.content[0].text)
  assert.deepEqual(afterWorkReenable.workspaces.map(w => w.workspace), ['personal'], 're-enabling Work must not revive Work on an old connection')
  console.log('MCP local runtime: migrations, upgrade with existing connections, OneDrive without credentials, metadata, legacy + customizable-workspace initialize/list/workspaces, auth, GET 405, and revocation isolation passed.')
} finally {
  if (server && server.exitCode === null) {
    const exited = new Promise(resolve => server.once('exit', resolve))
    server.kill('SIGTERM')
    await exited
  }
  await rm(persistence, { recursive: true, force: true })
}
