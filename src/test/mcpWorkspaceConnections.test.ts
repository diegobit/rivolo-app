// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dropboxCookieConfig } from '../../functions/_lib/dropboxOAuth'
import { googleCookieConfig } from '../../functions/_lib/googleOAuth'
import {
  createMcpConnectionSessionCookie,
  MCP_PROFILE_SESSION_COOKIE,
  MCP_SETUP_COOKIE,
  type McpAgentAccessEnv,
} from '../../functions/_lib/mcpAgentAccess'
import { runMcpD1Cleanup } from '../../functions/_lib/mcpCleanup'
import {
  McpConnectionRepository,
  McpSetupError,
  McpSetupTransactionRepository,
  normalizeRequestedWorkspaces,
} from '../../functions/_lib/mcpConnections'
import {
  authenticateMcpOAuthBearer,
  type McpOAuthEnv,
} from '../../functions/_lib/mcpOAuth'
import {
  exchangeOAuthToken,
  registerOAuthClient,
  showOAuthConsent,
  submitOAuthConsent,
} from '../../functions/_lib/mcpOAuthHttp'
import { MCP_OAUTH_PENDING_COOKIE } from '../../functions/_lib/mcpOAuthPending'
import {
  authenticateMcpBearer,
  McpPersonalTokenRepository,
} from '../../functions/_lib/mcpPersonalTokens'
import {
  ProviderProfileRepository,
  type ProviderProfileInput,
} from '../../functions/_lib/providerProfiles'
import {
  CONNECTION_HEADER,
  cookieConfigForSlot,
  createTokenCookieHeader,
} from '../../functions/_lib/tokenCookie'
import { onRequestPost as enableDropbox } from '../../functions/api/dropbox/mcp-enable'
import { onRequestPost as enableGoogleDrive } from '../../functions/api/google-drive/mcp-enable'
import { onRequestPost as moveDailyTarget } from '../../functions/api/mcp/daily-target'
import { onRequestPost as disableAgentAccess } from '../../functions/api/mcp/disable'
import { onRequestPost as commitSetup } from '../../functions/api/mcp/setup/commit'
import { onRequestPost as startSetup } from '../../functions/api/mcp/setup/start'
import { onRequestGet as getStatus } from '../../functions/api/mcp/status'
import { onRequestDelete as revokePersonalToken } from '../../functions/api/mcp/tokens/[id]'
import {
  onRequestGet as listPersonalTokens,
  onRequestPost as createPersonalToken,
} from '../../functions/api/mcp/tokens/index'
import { closeTestDatabases, SqliteD1 } from './helpers/d1'

// Owner: generalized multi-workspace Agent access. These tests cover custom
// workspace keys/labels/order, browser-bound setup transactions, duplicate
// target rejection, connection updates preserving credentials, per-workspace
// disable/daily-target updates, and OAuth + personal token authorization.

type FullTestEnv = McpAgentAccessEnv &
  McpOAuthEnv & {
    DROPBOX_CLIENT_ID: string
    DROPBOX_TOKEN_ENCRYPTION_KEY: string
    DROPBOX_ALLOWED_ORIGINS: string
    GOOGLE_CLIENT_ID: string
    GOOGLE_CLIENT_SECRET: string
    GOOGLE_TOKEN_ENCRYPTION_KEY: string
    GOOGLE_ALLOWED_ORIGINS: string
  }

const ORIGIN = 'https://rivolo.app'
const ISSUER = `${ORIGIN}/api/mcp/oauth`
const RESOURCE = 'https://mcp.rivolo.app/mcp'

const createEnv = (db: SqliteD1): FullTestEnv => ({
  MCP_DB: db as unknown as D1Database,
  MCP_PROVIDER_TOKEN_ENCRYPTION_KEY: 'profile-token-secret',
  MCP_PROFILE_SESSION_ENCRYPTION_KEY: 'profile-session-secret',
  MCP_ALLOWED_ORIGINS: ORIGIN,
  MCP_OAUTH_ISSUER_URL: ISSUER,
  MCP_RESOURCE_URL: RESOURCE,
  DROPBOX_CLIENT_ID: 'dropbox-client',
  DROPBOX_TOKEN_ENCRYPTION_KEY: 'dropbox-cookie-secret',
  DROPBOX_ALLOWED_ORIGINS: ORIGIN,
  GOOGLE_CLIENT_ID: 'google-client',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
  GOOGLE_TOKEN_ENCRYPTION_KEY: 'google-cookie-secret',
  GOOGLE_ALLOWED_ORIGINS: ORIGIN,
})

const invoke = <Env>(
  handler: PagesFunction<Env>,
  request: Request,
  env: Env,
  params: Record<string, string> = {},
) =>
  handler({
    request,
    env,
    params,
  } as Parameters<PagesFunction<Env>>[0]) as Promise<Response>

const cookieFromHeader = (header: string, name: string) => {
  const raw = header.split(';', 1)[0]
  if (!raw.startsWith(`${name}=`)) {
    throw new Error(`Missing ${name} cookie in header`)
  }
  return raw
}

const cookiePair = (response: Response, name: string) => {
  const rawHeader = response.headers
    .getSetCookie()
    .find((header) => header.startsWith(`${name}=`))
  if (!rawHeader) throw new Error(`Missing ${name} cookie in response`)
  return cookieFromHeader(rawHeader, name)
}

const mutationRequest = (
  path: string,
  body?: unknown,
  cookies: string[] = [],
  headers: Record<string, string> = {},
) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      Origin: ORIGIN,
      'X-Requested-With': 'XmlHttpRequest',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

const dropboxInput = (
  overrides: Partial<Extract<ProviderProfileInput, { provider: 'dropbox' }>> = {},
): Extract<ProviderProfileInput, { provider: 'dropbox' }> => ({
  provider: 'dropbox',
  providerAccountId: 'dbid:account',
  providerEmail: 'account@example.test',
  providerName: 'Account',
  target: { path: '/inbox.md' },
  timeZone: 'Europe/Rome',
  refreshToken: 'dropbox-refresh',
  ...overrides,
})

const driveInput = (
  overrides: Partial<Extract<ProviderProfileInput, { provider: 'google-drive' }>> = {},
): Extract<ProviderProfileInput, { provider: 'google-drive' }> => ({
  provider: 'google-drive',
  providerAccountId: 'google-account',
  providerEmail: 'drive@example.test',
  providerName: 'Drive',
  target: { fileId: 'drive-file-1', folderId: 'drive-folder-1', fileName: 'drive.md' },
  timeZone: 'Europe/Rome',
  refreshToken: 'google-refresh',
  ...overrides,
})

const setupConnection = async (
  env: FullTestEnv,
  workspaces: Array<{ workspaceKey: string; workspaceLabel: string; displayOrder?: number }>,
  stages: Array<{ workspaceKey: string; input: ProviderProfileInput }>,
  existingConnectionId?: string,
) => {
  const setup = new McpSetupTransactionRepository(
    env.MCP_DB,
    env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
  )
  const tx = await setup.start(workspaces)
  for (const stage of stages) {
    await setup.stageTarget({
      transactionId: tx.transactionId,
      browserToken: tx.browserToken,
      workspaceKey: stage.workspaceKey,
      input: stage.input,
    })
  }
  return setup.commit({
    transactionId: tx.transactionId,
    browserToken: tx.browserToken,
    ...(existingConnectionId ? { existingConnectionId } : {}),
  })
}

const connectionSessionCookie = async (env: FullTestEnv, connectionId: string) =>
  cookieFromHeader(
    await createMcpConnectionSessionCookie(
      new Request(`${ORIGIN}/api/mcp/status`),
      env,
      connectionId,
    ),
    MCP_PROFILE_SESSION_COOKIE,
  )

const oauthClient = async (env: FullTestEnv, redirectUri = 'http://127.0.0.1:4321/cb') => {
  const reg = await registerOAuthClient(
    new Request(`${ISSUER}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Workspace OAuth Client',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      }),
    }),
    env,
  )
  const { client_id: clientId } = (await reg.json()) as { client_id: string }
  return { clientId, redirectUri }
}

const authorizationParams = (clientId: string, redirectUri: string) => {
  const verifier = 'v'.repeat(64)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state: 'st-1',
    scope: 'notes:read notes:write',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  })
  return { verifier, params }
}

const exchangeCode = (env: FullTestEnv, clientId: string, redirectUri: string, code: string, verifier: string) =>
  exchangeOAuthToken(
    new Request(`${ISSUER}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: RESOURCE,
      }),
    }),
    env,
  )

afterEach(() => {
  vi.unstubAllGlobals()
  closeTestDatabases()
})

describe('generalized workspace setup and connections', () => {
  it('validates custom workspace keys, labels and display order', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const setup = new McpSetupTransactionRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )

    for (const invalid of [
      [],
      [{ workspaceKey: 'personal', workspaceLabel: 'Personal' }, { workspaceKey: 'work', workspaceLabel: 'Work' }, { workspaceKey: 'journal', workspaceLabel: 'Journal' }],
      [{ workspaceKey: 'work', workspaceLabel: 'Work' }, { workspaceKey: 'work', workspaceLabel: 'Work 2' }],
      [{ workspaceKey: 'all', workspaceLabel: 'All' }],
      [{ workspaceKey: 'Work', workspaceLabel: 'Work' }],
      [{ workspaceKey: '-work', workspaceLabel: 'Work' }],
      [{ workspaceKey: 'work', workspaceLabel: '' }],
      [{ workspaceKey: 'work', workspaceLabel: 'x'.repeat(41) }],
      [{ workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: -1 }],
      [{ workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: 1.5 }],
    ]) {
      expect(() => normalizeRequestedWorkspaces(invalid)).toThrow(McpSetupError)
      await expect(setup.start(invalid)).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_REQUEST',
      })
    }

    const started = await setup.start([
      { workspaceKey: 'journal', workspaceLabel: ' My Journal ', displayOrder: 5 },
      { workspaceKey: 'work-2', workspaceLabel: 'Work', displayOrder: 1 },
    ])
    expect(started.workspaces).toEqual([
      { workspaceKey: 'work-2', workspaceLabel: 'Work', displayOrder: 1 },
      { workspaceKey: 'journal', workspaceLabel: 'My Journal', displayOrder: 5 },
    ])

    await expect(
      setup.stageTarget({
        transactionId: started.transactionId,
        browserToken: started.browserToken,
        workspaceKey: 'personal',
        input: dropboxInput(),
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST' })
    await expect(
      setup.stageTarget({
        transactionId: started.transactionId,
        browserToken: 'x'.repeat(43),
        workspaceKey: 'work-2',
        input: dropboxInput(),
      }),
    ).rejects.toMatchObject({ status: 401, code: 'SETUP_EXPIRED' })

    vi.stubGlobal('fetch', vi.fn())
    const response = await invoke(
      startSetup,
      mutationRequest('/api/mcp/setup/start', { workspaces: [] }),
      env,
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'INVALID_REQUEST' })
  })

  it('enables mixed providers with custom workspace keys and labels in one transaction and converges on commit retry', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input))
        if (url.href === 'https://api.dropboxapi.com/oauth2/token') {
          return Response.json({
            access_token: 'dbx-access',
            expires_in: 3600,
            refresh_token: 'dbx-refresh-rotated',
          })
        }
        if (url.pathname === '/2/users/get_current_account') {
          return Response.json({
            account_id: 'dbid:journal',
            email: 'journal@example.test',
            name: { display_name: 'Journal User' },
          })
        }
        if (url.pathname === '/2/files/get_metadata') {
          return Response.json({
            '.tag': 'file',
            path_display: '/Journal/inbox.md',
            is_downloadable: true,
          })
        }
        if (url.href === 'https://oauth2.googleapis.com/token') {
          return Response.json({ access_token: 'g-access', expires_in: 3600 })
        }
        if (url.pathname === '/drive/v3/about') {
          return Response.json({
            user: {
              permissionId: 'google-account-1',
              emailAddress: 'work@example.test',
              displayName: 'Work User',
            },
          })
        }
        if (url.pathname === '/drive/v3/files/g-file-1') {
          return Response.json({
            id: 'g-file-1',
            name: 'work.md',
            mimeType: 'text/markdown',
            parents: ['g-parent'],
            capabilities: { canDownload: true, canEdit: true, canModifyContent: true },
          })
        }
        throw new Error(`Unexpected fetch: ${url.href}`)
      }),
    )

    const dropboxCookie = cookieFromHeader(
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/dropbox/mcp-enable`),
        dropboxCookieConfig(env),
        'dbx-refresh',
      ),
      'rivolo_dropbox_refresh',
    )
    const workSlot = 'work-slot-1'
    const googleSlotConfig = cookieConfigForSlot(googleCookieConfig(env), workSlot)
    const googleCookie = cookieFromHeader(
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/google-drive/mcp-enable`),
        googleSlotConfig,
        'google-refresh',
      ),
      googleSlotConfig.name,
    )

    const started = await invoke(
      startSetup,
      mutationRequest('/api/mcp/setup/start', {
        workspaces: [
          { workspaceKey: 'journal', workspaceLabel: 'Journal Notes', displayOrder: 1 },
          { workspaceKey: 'work', workspaceLabel: 'Work Projects', displayOrder: 0 },
        ],
      }),
      env,
    )
    expect(started.status).toBe(200)
    const startedPayload = (await started.json()) as {
      transactionId: string
      workspaces: Array<{ workspaceKey: string; workspaceLabel: string; displayOrder: number }>
    }
    expect(startedPayload.workspaces).toEqual([
      { workspaceKey: 'work', workspaceLabel: 'Work Projects', displayOrder: 0 },
      { workspaceKey: 'journal', workspaceLabel: 'Journal Notes', displayOrder: 1 },
    ])
    const setupCookie = cookiePair(started, MCP_SETUP_COOKIE)

    const stageJournal = await invoke(
      enableDropbox,
      mutationRequest(
        '/api/dropbox/mcp-enable',
        {
          timeZone: 'Europe/Rome',
          target: { path: '/journal/inbox.md' },
          setupTransactionId: startedPayload.transactionId,
          workspaceKey: 'journal',
        },
        [dropboxCookie, setupCookie],
      ),
      env,
    )
    expect(stageJournal.status).toBe(200)
    expect(await stageJournal.json()).toMatchObject({
      staged: true,
      target: {
        workspaceKey: 'journal',
        workspaceLabel: 'Journal Notes',
        displayOrder: 1,
        provider: 'dropbox',
      },
    })

    const stageWork = await invoke(
      enableGoogleDrive,
      mutationRequest(
        '/api/google-drive/mcp-enable',
        {
          timeZone: 'UTC',
          target: { fileId: 'g-file-1' },
          setupTransactionId: startedPayload.transactionId,
          workspaceKey: 'work',
        },
        [googleCookie, setupCookie],
        { [CONNECTION_HEADER]: workSlot },
      ),
      env,
    )
    expect(stageWork.status).toBe(200)

    // Before commit, no profile is active yet.
    expect(db.get('SELECT COUNT(*) AS count FROM mcp_provider_profiles')?.count).toBe(0)

    const commit1 = await invoke(
      commitSetup,
      mutationRequest('/api/mcp/setup/commit', { transactionId: startedPayload.transactionId }, [setupCookie]),
      env,
    )
    expect(commit1.status).toBe(200)
    const payload1 = (await commit1.json()) as {
      enabled: true
      mode: 'connection'
      connectionId: string
      members: Array<{
        workspaceKey: string
        workspaceLabel: string
        displayOrder: number
        profile: { profileId: string; provider: string; target: Record<string, unknown> }
      }>
    }
    expect(
      payload1.members.map((member) => [
        member.workspaceKey,
        member.workspaceLabel,
        member.displayOrder,
        member.profile.provider,
      ]),
    ).toEqual([
      ['work', 'Work Projects', 0, 'google-drive'],
      ['journal', 'Journal Notes', 1, 'dropbox'],
    ])
    const sessionCookie = cookiePair(commit1, MCP_PROFILE_SESSION_COOKIE)

    // Staged secrets were wiped immediately after commit.
    const stagedRows = db.all<{ encrypted_refresh_token: string }>(
      'SELECT encrypted_refresh_token FROM mcp_setup_targets WHERE transaction_id = ?',
      startedPayload.transactionId,
    )
    expect(stagedRows.every((row) => row.encrypted_refresh_token === '')).toBe(true)

    // Retrying commit with the same setup cookie converges on the exact same connection.
    const commitRetry = await invoke(
      commitSetup,
      mutationRequest('/api/mcp/setup/commit', { transactionId: startedPayload.transactionId }, [setupCookie]),
      env,
    )
    expect(commitRetry.status).toBe(200)
    expect(((await commitRetry.json()) as { connectionId: string }).connectionId).toBe(
      payload1.connectionId,
    )

    const status = await invoke(
      getStatus,
      new Request(`${ORIGIN}/api/mcp/status`, { headers: { Cookie: sessionCookie } }),
      env,
    )
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({
      enabled: true,
      mode: 'connection',
      connectionId: payload1.connectionId,
      members: [
        {
          workspaceKey: 'work',
          workspaceLabel: 'Work Projects',
          displayOrder: 0,
          profile: { provider: 'google-drive', target: { fileId: 'g-file-1', fileName: 'work.md' } },
        },
        {
          workspaceKey: 'journal',
          workspaceLabel: 'Journal Notes',
          displayOrder: 1,
          profile: { provider: 'dropbox', target: { path: '/Journal/inbox.md' } },
        },
      ],
    })
    expect(JSON.stringify(await (await invoke(
      getStatus,
      new Request(`${ORIGIN}/api/mcp/status`, { headers: { Cookie: sessionCookie } }),
      env,
    )).json())).not.toContain('dbx-refresh-rotated')

    // One personal token covers both notebooks, in display order.
    const tokenRes = await invoke(
      createPersonalToken,
      mutationRequest('/api/mcp/tokens', { name: 'Combined CLI' }, [sessionCookie]),
      env,
    )
    expect(tokenRes.status).toBe(201)
    const { token } = (await tokenRes.json()) as {
      token: { tokenId: string; token: string; workspaces: string[] }
    }
    expect(token.workspaces).toEqual(['work', 'journal'])
    const auth = await authenticateMcpBearer(
      new Request(RESOURCE, { headers: { Authorization: `Bearer ${token.token}` } }),
      env,
    )
    expect(auth).toMatchObject({
      mode: 'connection',
      connectionId: payload1.connectionId,
      members: [
        { workspaceKey: 'work', workspaceLabel: 'Work Projects' },
        { workspaceKey: 'journal', workspaceLabel: 'Journal Notes' },
      ],
    })

    const listed = await invoke(
      listPersonalTokens,
      new Request(`${ORIGIN}/api/mcp/tokens`, { headers: { Cookie: sessionCookie } }),
      env,
    )
    expect(listed.status).toBe(200)
    expect(await listed.json()).toMatchObject({
      tokens: [{ tokenId: token.tokenId, workspaces: ['work', 'journal'] }],
    })

    // Cleanup purges expired setup transactions and their staged targets.
    const cleanup = await runMcpD1Cleanup(env.MCP_DB, {
      now: new Date(Date.now() + 48 * 60 * 60 * 1000),
    })
    expect(cleanup.deletedSetupTransactions).toBe(1)
    expect(db.get('SELECT COUNT(*) AS count FROM mcp_setup_targets')?.count).toBe(0)
  })

  it('rejects staging the same canonical cloud target twice in one transaction', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const setup = new McpSetupTransactionRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )

    const dropboxTx = await setup.start([
      { workspaceKey: 'journal', workspaceLabel: 'Journal' },
      { workspaceKey: 'work', workspaceLabel: 'Work' },
    ])
    await setup.stageTarget({
      transactionId: dropboxTx.transactionId,
      browserToken: dropboxTx.browserToken,
      workspaceKey: 'journal',
      input: dropboxInput({ providerAccountId: 'dbid:same', target: { path: '/Shared/Inbox.md' } }),
    })
    await expect(
      setup.stageTarget({
        transactionId: dropboxTx.transactionId,
        browserToken: dropboxTx.browserToken,
        workspaceKey: 'work',
        input: dropboxInput({ providerAccountId: 'dbid:same', target: { path: '/shared/inbox.md' } }),
      }),
    ).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_TARGET' })
    // Different provider accounts may use the same path; canonical identity includes account.
    await expect(
      setup.stageTarget({
        transactionId: dropboxTx.transactionId,
        browserToken: dropboxTx.browserToken,
        workspaceKey: 'work',
        input: dropboxInput({ providerAccountId: 'dbid:other', target: { path: '/shared/inbox.md' } }),
      }),
    ).resolves.toMatchObject({ workspaceKey: 'work' })

    const driveTx = await setup.start([
      { workspaceKey: 'journal', workspaceLabel: 'Journal' },
      { workspaceKey: 'work', workspaceLabel: 'Work' },
    ])
    await setup.stageTarget({
      transactionId: driveTx.transactionId,
      browserToken: driveTx.browserToken,
      workspaceKey: 'journal',
      input: driveInput({ providerAccountId: 'google:same', target: { fileId: 'file-1', folderId: 'f', fileName: 'journal.md' } }),
    })
    await expect(
      setup.stageTarget({
        transactionId: driveTx.transactionId,
        browserToken: driveTx.browserToken,
        workspaceKey: 'work',
        input: driveInput({ providerAccountId: 'google:same', target: { fileId: 'file-1', folderId: 'f', fileName: 'work.md' } }),
      }),
    ).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_TARGET' })
  })

  it('supports two Drive targets under one account and updates a single workspace daily target', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const { connection } = await setupConnection(
      env,
      [
        { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
        { workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: 1 },
      ],
      [
        {
          workspaceKey: 'personal',
          input: driveInput({
            providerAccountId: 'google:same',
            target: { fileId: 'drive-file-1', folderId: 'drive-parent', fileName: 'personal.md' },
            refreshToken: 'google-refresh-personal',
          }),
        },
        {
          workspaceKey: 'work',
          input: driveInput({
            providerAccountId: 'google:same',
            target: { fileId: 'drive-file-2', folderId: 'drive-parent', fileName: 'work.md' },
            refreshToken: 'google-refresh-work',
          }),
        },
      ],
    )
    expect(connection.members.map((member) => member.profile.profileId)).toHaveLength(2)
    expect(new Set(connection.members.map((member) => member.profile.profileId)).size).toBe(2)
    expect(db.get('SELECT COUNT(*) AS count FROM mcp_provider_profiles')?.count).toBe(2)

    const sessionCookie = await connectionSessionCookie(env, connection.connectionId)
    const dailyHash = createHash('sha256').update('personal.md').digest('hex')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input))
        if (url.href === 'https://oauth2.googleapis.com/token') {
          return Response.json({ access_token: 'g-access', expires_in: 3600 })
        }
        if (url.pathname === '/drive/v3/files/g-daily-1') {
          return Response.json({
            id: 'g-daily-1',
            name: 'personal.rivolo-daily',
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['drive-parent'],
            appProperties: { rivoloDailySource: dailyHash, rivoloMigrated: 'true' },
            capabilities: { canEdit: true },
          })
        }
        throw new Error(`Unexpected fetch: ${url.href}`)
      }),
    )

    const ambiguous = await invoke(
      moveDailyTarget,
      mutationRequest(
        '/api/mcp/daily-target',
        { provider: 'google-drive', folder: 'g-daily-1' },
        [sessionCookie],
      ),
      env,
    )
    expect(ambiguous.status).toBe(400)

    const moved = await invoke(
      moveDailyTarget,
      mutationRequest(
        '/api/mcp/daily-target',
        { provider: 'google-drive', folder: 'g-daily-1', workspaceKey: 'personal' },
        [sessionCookie],
      ),
      env,
    )
    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({
      enabled: true,
      mode: 'connection',
      profile: { profileId: connection.members[0].profile.profileId, dailyFolderId: 'g-daily-1' },
      members: [
        { workspaceKey: 'personal', profile: { dailyFolderId: 'g-daily-1' } },
        { workspaceKey: 'work', profile: {} },
      ],
    })
    expect(
      db.get(
        'SELECT daily_folder_id FROM mcp_provider_profiles WHERE profile_id = ?',
        connection.members[1].profile.profileId,
      )?.daily_folder_id,
    ).toBeNull()
  })

  it('preserves tokens and OAuth grants across connection updates, isolates revocation, and shows custom labels in consent', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const first = await setupConnection(
      env,
      [
        { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
        { workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: 1 },
      ],
      [
        { workspaceKey: 'personal', input: dropboxInput({ target: { path: '/personal.md' } }) },
        { workspaceKey: 'work', input: driveInput({ target: { fileId: 'drive-file-1', folderId: 'f', fileName: 'work.md' }, providerAccountId: 'google:1' }) },
      ],
    )
    const sessionCookie = await connectionSessionCookie(env, first.connection.connectionId)
    const initialToken = (
      await new McpPersonalTokenRepository(env.MCP_DB).createForConnection(
        first.connection.connectionId,
        'Initial Combined',
      )
    ).token

    const { clientId, redirectUri } = await oauthClient(env)
    const { verifier, params } = await authorizationParams(clientId, redirectUri)
    const consentRes = await showOAuthConsent(
      new Request(`${ISSUER}/authorize?${params}`, { headers: { Cookie: sessionCookie } }),
      env,
    )
    const html = await consentRes.text()
    expect(consentRes.status).toBe(200)
    expect(html).toContain('Personal')
    expect(html).toContain('Work')
    expect(html).toContain('/personal.md')
    expect(html).toContain('work.md')
    expect(html).not.toContain('AI Technologies')
    const pendingCookie = cookiePair(consentRes, MCP_OAUTH_PENDING_COOKIE)
    const txId = html.match(/name="transaction_id" value="([^"]+)"/)?.[1] ?? ''
    const approvalTarget = html.match(/name="profile_id" value="([^"]+)"/)?.[1] ?? ''
    const allowRes = await submitOAuthConsent(
      new Request(`${ISSUER}/authorize`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${sessionCookie}; ${pendingCookie}`,
        },
        body: new URLSearchParams({
          ...Object.fromEntries(params.entries()),
          transaction_id: txId,
          profile_id: approvalTarget,
          decision: 'allow',
        }),
      }),
      env,
    )
    const code = new URL(allowRes.headers.get('Location')!).searchParams.get('code')!
    const exchanged = await exchangeCode(env, clientId, redirectUri, code, verifier)
    const oauthTokens = (await exchanged.json()) as { access_token: string; refresh_token: string }
    expect(
      await authenticateMcpOAuthBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${oauthTokens.access_token}` } }),
        env,
      ),
    ).toMatchObject({
      mode: 'connection',
      members: [{ workspaceKey: 'personal' }, { workspaceKey: 'work' }],
    })

    // Updating labels and display order on the same canonical notebooks converges in place.
    const updated = await setupConnection(
      env,
      [
        { workspaceKey: 'personal', workspaceLabel: 'Personal Notes', displayOrder: 1 },
        { workspaceKey: 'work', workspaceLabel: 'Work Projects', displayOrder: 0 },
      ],
      [
        { workspaceKey: 'personal', input: dropboxInput({ target: { path: '/personal.md' }, refreshToken: 'dropbox-refresh-2' }) },
        { workspaceKey: 'work', input: driveInput({ target: { fileId: 'drive-file-1', folderId: 'f', fileName: 'work.md' }, providerAccountId: 'google:1', refreshToken: 'google-refresh-2' }) },
      ],
      first.connection.connectionId,
    )
    expect(updated.connection.connectionId).toBe(first.connection.connectionId)
    expect(updated.connection.members.map((member) => [member.workspaceKey, member.workspaceLabel, member.displayOrder])).toEqual([
      ['work', 'Work Projects', 0],
      ['personal', 'Personal Notes', 1],
    ])

    // Existing personal token and OAuth access/refresh grants keep working with updated labels.
    expect(
      await authenticateMcpBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${initialToken}` } }),
        env,
      ),
    ).toMatchObject({
      mode: 'connection',
      connectionId: first.connection.connectionId,
      members: [
        { workspaceKey: 'work', workspaceLabel: 'Work Projects' },
        { workspaceKey: 'personal', workspaceLabel: 'Personal Notes' },
      ],
    })
    expect(
      await authenticateMcpOAuthBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${oauthTokens.access_token}` } }),
        env,
      ),
    ).toMatchObject({ mode: 'connection', connectionId: first.connection.connectionId })
    const refreshed = await exchangeOAuthToken(
      new Request(`${ISSUER}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: oauthTokens.refresh_token,
          resource: RESOURCE,
        }),
      }),
      env,
    )
    expect(refreshed.status).toBe(200)
    const refreshedTokens = (await refreshed.json()) as { access_token: string }
    expect(
      await authenticateMcpOAuthBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${refreshedTokens.access_token}` } }),
        env,
      ),
    ).toMatchObject({ mode: 'connection' })

    // Remove the Work workspace: Personal stays usable for existing tokens/grants.
    const removedWork = await invoke(
      disableAgentAccess,
      mutationRequest('/api/mcp/disable', { workspaceKey: 'work' }, [sessionCookie]),
      env,
    )
    expect(removedWork.status).toBe(200)
    expect(await removedWork.json()).toMatchObject({
      ok: true,
      enabled: true,
      mode: 'connection',
      members: [{ workspaceKey: 'personal', workspaceLabel: 'Personal Notes' }],
    })
    expect(
      await authenticateMcpBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${initialToken}` } }),
        env,
      ),
    ).toMatchObject({
      mode: 'connection',
      connectionId: first.connection.connectionId,
      members: [{ workspaceKey: 'personal' }],
    })
    expect(
      await authenticateMcpOAuthBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${oauthTokens.access_token}` } }),
        env,
      ),
    ).toMatchObject({
      mode: 'connection',
      connectionId: first.connection.connectionId,
      members: [{ workspaceKey: 'personal' }],
    })

    // Re-enabling Work creates a new connection; old tokens never regain Work access.
    const second = await setupConnection(
      env,
      [
        { workspaceKey: 'personal', workspaceLabel: 'Personal Notes', displayOrder: 1 },
        { workspaceKey: 'work', workspaceLabel: 'Work Projects', displayOrder: 0 },
      ],
      [
        { workspaceKey: 'personal', input: dropboxInput({ target: { path: '/personal.md' }, refreshToken: 'dropbox-refresh-3' }) },
        { workspaceKey: 'work', input: driveInput({ target: { fileId: 'drive-file-1', folderId: 'f', fileName: 'work.md' }, providerAccountId: 'google:1', refreshToken: 'google-refresh-3' }) },
      ],
      first.connection.connectionId,
    )
    expect(second.connection.connectionId).not.toBe(first.connection.connectionId)
    expect(
      await authenticateMcpBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${initialToken}` } }),
        env,
      ),
    ).toMatchObject({
      mode: 'connection',
      connectionId: first.connection.connectionId,
      members: [{ workspaceKey: 'personal' }],
    })
    expect(
      await authenticateMcpOAuthBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${oauthTokens.access_token}` } }),
        env,
      ),
    ).toMatchObject({
      mode: 'connection',
      connectionId: first.connection.connectionId,
      members: [{ workspaceKey: 'personal' }],
    })

    // The new connection's settings list still shows and can revoke the old personal-only token.
    const secondSessionCookie = await connectionSessionCookie(env, second.connection.connectionId)
    const listed = await invoke(
      listPersonalTokens,
      new Request(`${ORIGIN}/api/mcp/tokens`, { headers: { Cookie: secondSessionCookie } }),
      env,
    )
    const listedTokens = ((await listed.json()) as { tokens: Array<{ tokenId: string; workspaces?: string[] }> }).tokens
    expect(listedTokens).toHaveLength(1)
    expect(listedTokens[0].workspaces).toEqual(['personal'])
    const revokedOld = await invoke(
      revokePersonalToken,
      new Request(`${ORIGIN}/api/mcp/tokens/${listedTokens[0].tokenId}`, {
        method: 'DELETE',
        headers: {
          Origin: ORIGIN,
          'X-Requested-With': 'XmlHttpRequest',
          Cookie: secondSessionCookie,
        },
      }),
      env,
      { id: listedTokens[0].tokenId },
    )
    expect(revokedOld.status).toBe(200)
    expect(
      await authenticateMcpBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${initialToken}` } }),
        env,
      ),
    ).toBeNull()

    // Disabling a connection without a workspace key revokes every workspace and the browser session.
    const disableAll = await invoke(
      disableAgentAccess,
      mutationRequest('/api/mcp/disable', undefined, [secondSessionCookie]),
      env,
    )
    expect(disableAll.status).toBe(200)
    expect(await disableAll.json()).toEqual({ ok: true, enabled: false })
    expect(disableAll.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })

  it('keeps pre-existing access usable when a two-workspace setup fails mid-way', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    let failGoogleRefresh = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input))
        if (url.href === 'https://oauth2.googleapis.com/token') {
          if (failGoogleRefresh) {
            return Response.json(
              { error: 'invalid_grant', error_description: 'Expired' },
              { status: 400 },
            )
          }
          return Response.json({ access_token: 'g-access', expires_in: 3600 })
        }
        if (url.href === 'https://api.dropboxapi.com/oauth2/token') {
          return Response.json({ access_token: 'dbx-access', expires_in: 3600 })
        }
        if (url.pathname === '/2/users/get_current_account') {
          return Response.json({ account_id: 'dbid:p', email: 'p@example.test', name: { display_name: 'P' } })
        }
        if (url.pathname === '/2/files/get_metadata') {
          return Response.json({ '.tag': 'file', path_display: '/inbox.md', is_downloadable: true })
        }
        if (url.pathname === '/drive/v3/about') {
          return Response.json({ user: { permissionId: 'google:1', emailAddress: 'g@example.test' } })
        }
        throw new Error(`Unexpected fetch: ${url.href}`)
      }),
    )

    const dropboxCookie = cookieFromHeader(
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/dropbox/mcp-enable`),
        dropboxCookieConfig(env),
        'dbx-refresh',
      ),
      'rivolo_dropbox_refresh',
    )
    const googleCookie = cookieFromHeader(
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/google-drive/mcp-enable`),
        googleCookieConfig(env),
        'google-refresh',
      ),
      'rivolo_gdrive_refresh',
    )

    // First enable Personal cleanly through the setup API.
    const start1 = await invoke(
      startSetup,
      mutationRequest('/api/mcp/setup/start', {
        workspaces: [{ workspaceKey: 'personal', workspaceLabel: 'Personal' }],
      }),
      env,
    )
    const tx1 = ((await start1.json()) as { transactionId: string }).transactionId
    const sc1 = cookiePair(start1, MCP_SETUP_COOKIE)
    await invoke(
      enableDropbox,
      mutationRequest(
        '/api/dropbox/mcp-enable',
        { timeZone: 'UTC', target: { path: '/inbox.md' }, setupTransactionId: tx1, workspaceKey: 'personal' },
        [dropboxCookie, sc1],
      ),
      env,
    )
    const commit1 = await invoke(
      commitSetup,
      mutationRequest('/api/mcp/setup/commit', { transactionId: tx1 }, [sc1]),
      env,
    )
    const session1 = cookiePair(commit1, MCP_PROFILE_SESSION_COOKIE)
    const tokenRes = await invoke(
      createPersonalToken,
      mutationRequest('/api/mcp/tokens', { name: 'P-only' }, [session1]),
      env,
    )
    const pToken = ((await tokenRes.json()) as { token: { token: string } }).token.token

    // Attempt to enable Personal + Work while Work's Google refresh fails.
    failGoogleRefresh = true
    const start2 = await invoke(
      startSetup,
      mutationRequest('/api/mcp/setup/start', {
        workspaces: [
          { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
          { workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: 1 },
        ],
      }),
      env,
    )
    const tx2 = ((await start2.json()) as { transactionId: string }).transactionId
    const sc2 = cookiePair(start2, MCP_SETUP_COOKIE)
    expect(
      (
        await invoke(
          enableDropbox,
          mutationRequest(
            '/api/dropbox/mcp-enable',
            { timeZone: 'UTC', target: { path: '/inbox.md' }, setupTransactionId: tx2, workspaceKey: 'personal' },
            [dropboxCookie, sc2],
          ),
          env,
        )
      ).status,
    ).toBe(200)
    const failedWork = await invoke(
      enableGoogleDrive,
      mutationRequest(
        '/api/google-drive/mcp-enable',
        { timeZone: 'UTC', target: { fileId: 'drive-file-x' }, setupTransactionId: tx2, workspaceKey: 'work' },
        [googleCookie, sc2],
      ),
      env,
    )
    expect(failedWork.status).toBe(401)

    const incompleteCommit = await invoke(
      commitSetup,
      mutationRequest('/api/mcp/setup/commit', { transactionId: tx2 }, [sc2, session1]),
      env,
    )
    expect(incompleteCommit.status).toBe(409)
    expect(await incompleteCommit.json()).toMatchObject({ code: 'SETUP_INCOMPLETE' })

    // Pre-existing Personal-only token and session remain completely intact.
    expect(
      await authenticateMcpBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${pToken}` } }),
        env,
      ),
    ).toMatchObject({ mode: 'connection', members: [{ workspaceKey: 'personal' }] })
  })
})

describe('workspace setup edge cases', () => {
  it('rolls back an atomic commit on profile conflict and converges concurrent commits', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const profiles = new ProviderProfileRepository(env.MCP_DB, env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY)
    const setup = new McpSetupTransactionRepository(env.MCP_DB, env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY)

    // Active Dropbox daily profile on folder-1 so a conflicting dailyFolderId must fail.
    await profiles.createOrUpdate({
      provider: 'dropbox',
      providerAccountId: 'dbx-conflict',
      target: { path: '/team.md' },
      dailyFolderId: 'id:daily-folder-1',
      timeZone: 'Europe/Rome',
      refreshToken: 'dbx-existing',
    })

    const txFail = await setup.start([
      { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
      { workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: 1 },
    ])
    await setup.stageTarget({
      transactionId: txFail.transactionId,
      browserToken: txFail.browserToken,
      workspaceKey: 'personal',
      input: dropboxInput({ providerAccountId: 'dbx-atomic', target: { path: '/personal-atomic.md' } }),
    })
    await setup.stageTarget({
      transactionId: txFail.transactionId,
      browserToken: txFail.browserToken,
      workspaceKey: 'work',
      input: dropboxInput({
        providerAccountId: 'dbx-conflict',
        target: { path: '/team.md' },
        dailyFolderId: 'id:daily-folder-2',
        refreshToken: 'dbx-new',
      }),
    })

    await expect(
      setup.commit({ transactionId: txFail.transactionId, browserToken: txFail.browserToken }),
    ).rejects.toThrow(/different folder/i)

    // Rollback: profile #1 not inserted, no connection, transaction unconsumed and tokens intact.
    expect(db.get("SELECT profile_id FROM mcp_provider_profiles WHERE dropbox_path = '/personal-atomic.md'")).toBeUndefined()
    expect(db.all('SELECT connection_id FROM mcp_connections')).toHaveLength(0)
    expect(
      db.get('SELECT consumed_at, committed_connection_id FROM mcp_setup_transactions WHERE transaction_id = ?', txFail.transactionId),
    ).toEqual({ consumed_at: null, committed_connection_id: null })

    await setup.stageTarget({
      transactionId: txFail.transactionId,
      browserToken: txFail.browserToken,
      workspaceKey: 'work',
      input: dropboxInput({
        providerAccountId: 'dbx-conflict',
        target: { path: '/team.md' },
        dailyFolderId: 'id:daily-folder-1',
        refreshToken: 'dbx-new',
      }),
    })

    const [first, second] = await Promise.all([
      setup.commit({ transactionId: txFail.transactionId, browserToken: txFail.browserToken }),
      setup.commit({ transactionId: txFail.transactionId, browserToken: txFail.browserToken }),
    ])
    expect(first.connection.connectionId).toBe(second.connection.connectionId)
    expect([first.alreadyCommitted, second.alreadyCommitted].sort()).toEqual([false, true])
    expect(db.all('SELECT connection_id FROM mcp_connections')).toHaveLength(1)

    await expect(
      setup.stageTarget({
        transactionId: txFail.transactionId,
        browserToken: txFail.browserToken,
        workspaceKey: 'personal',
        input: dropboxInput({ providerAccountId: 'dbx-atomic', target: { path: '/personal-atomic.md' }, refreshToken: 'delayed-secret' }),
      }),
    ).rejects.toMatchObject({ code: 'SETUP_CONSUMED', status: 409 })
    const wipedTargets = db.all<{ encrypted_refresh_token: string }>(
      'SELECT encrypted_refresh_token FROM mcp_setup_targets WHERE transaction_id = ?',
      txFail.transactionId,
    )
    expect(wipedTargets).toHaveLength(2)
    expect(wipedTargets.every((row) => row.encrypted_refresh_token === '')).toBe(true)
  })
})


describe('workspace setup commit rollback and Unicode target keys', () => {
  it('rolls back the whole batch when staging changes between preparation and execution', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const first = await setupConnection(
      env,
      [
        { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
        { workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: 1 },
      ],
      [
        {
          workspaceKey: 'personal',
          input: dropboxInput({ target: { path: '/personal.md' }, refreshToken: 'personal-original' }),
        },
        {
          workspaceKey: 'work',
          input: dropboxInput({ target: { path: '/work.md' }, refreshToken: 'work-original' }),
        },
      ],
    )
    const originalConnectionId = first.connection.connectionId
    const originalProfiles = first.connection.members.map((member) => ({
      workspaceKey: member.workspaceKey,
      profileId: member.profile.profileId,
      provider: member.profile.provider,
      target: member.profile.target,
    }))
    const profiles = new ProviderProfileRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    for (const member of first.connection.members) {
      expect(await profiles.decryptCredential(member.profile.profileId)).toBe(
        member.workspaceKey === 'personal' ? 'personal-original' : 'work-original',
      )
    }

    const setup = new McpSetupTransactionRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    const tx = await setup.start([{ workspaceKey: 'personal', workspaceLabel: 'Personal' }])
    await setup.stageTarget({
      transactionId: tx.transactionId,
      browserToken: tx.browserToken,
      workspaceKey: 'personal',
      input: dropboxInput({ target: { path: '/personal-v1.md' }, refreshToken: 'personal-v1' }),
    })

    const originalBatch = db.batch.bind(db)
    let restageCount = 0
    db.batch = async (statements) => {
      restageCount += 1
      await setup.stageTarget({
        transactionId: tx.transactionId,
        browserToken: tx.browserToken,
        workspaceKey: 'personal',
        input: dropboxInput({
          target: { path: `/personal-v${restageCount + 1}.md` },
          refreshToken: `personal-v${restageCount + 1}`,
        }),
      })
      return originalBatch(statements as never)
    }

    await expect(setup.commit({
      transactionId: tx.transactionId,
      browserToken: tx.browserToken,
      existingConnectionId: originalConnectionId,
    })).rejects.toMatchObject({ status: 409, code: 'SETUP_COMMIT_FAILED' })
    expect(restageCount).toBe(2)

    const connections = new McpConnectionRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    const current = await connections.getActive(originalConnectionId)
    expect(current?.members.map((member) => ({
      workspaceKey: member.workspaceKey,
      profileId: member.profile.profileId,
      provider: member.profile.provider,
      target: member.profile.target,
    }))).toEqual(originalProfiles)
    for (const member of first.connection.members) {
      expect(await profiles.decryptCredential(member.profile.profileId)).toBe(
        member.workspaceKey === 'personal' ? 'personal-original' : 'work-original',
      )
    }
    expect(db.get("SELECT profile_id FROM mcp_provider_profiles WHERE dropbox_path LIKE '/personal-v%'"))
      .toBeUndefined()
    const transaction = db.get<{
      consumed_at: string | null
      committed_connection_id: string | null
      requested_workspaces: string
    }>(
      'SELECT consumed_at, committed_connection_id, requested_workspaces FROM mcp_setup_transactions WHERE transaction_id = ?',
      tx.transactionId,
    )
    expect(transaction).toMatchObject({ consumed_at: null, committed_connection_id: null })
    expect(JSON.parse(transaction!.requested_workspaces)).toEqual([
      { workspaceKey: 'personal', workspaceLabel: 'Personal', displayOrder: 0 },
    ])
  })

  it('normalizes non-ASCII Dropbox target keys consistently across lookups and uniqueness', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const profiles = new ProviderProfileRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    const first = await profiles.createOrUpdate(dropboxInput({
      providerAccountId: 'dbid:unicode',
      target: { path: '/École.md' },
      refreshToken: 'unicode-first',
    }))
    expect(db.get(
      'SELECT target_key FROM mcp_provider_profiles WHERE profile_id = ?',
      first.profileId,
    )).toEqual({ target_key: '/école.md' })

    const second = await profiles.createOrUpdate(dropboxInput({
      providerAccountId: 'dbid:unicode',
      target: { path: '/école.md' },
      refreshToken: 'unicode-second',
    }))
    expect(second.profileId).toBe(first.profileId)
    expect(await profiles.decryptCredential(first.profileId)).toBe('unicode-second')
    expect(db.get('SELECT COUNT(*) AS count FROM mcp_provider_profiles')?.count).toBe(1)

    expect(() => db.database.prepare(`
      INSERT INTO mcp_provider_profiles (
        profile_id, provider, provider_account_id, target_key, dropbox_path,
        time_zone, encrypted_refresh_token, created_at, updated_at
      ) VALUES (?, 'dropbox', 'dbid:unicode', '/école.md', '/ÉCOLE.md', 'UTC', 'secret', 'now', 'now')
    `).run('99999999-9999-4999-8999-999999999999')).toThrow(/UNIQUE/)

    const setup = new McpSetupTransactionRepository(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    const tx = await setup.start([
      { workspaceKey: 'journal', workspaceLabel: 'Journal', displayOrder: 0 },
      { workspaceKey: 'work', workspaceLabel: 'Work', displayOrder: 1 },
    ])
    await setup.stageTarget({
      transactionId: tx.transactionId,
      browserToken: tx.browserToken,
      workspaceKey: 'journal',
      input: dropboxInput({
        providerAccountId: 'dbid:unicode-setup',
        target: { path: '/École.md' },
      }),
    })
    await expect(setup.stageTarget({
      transactionId: tx.transactionId,
      browserToken: tx.browserToken,
      workspaceKey: 'work',
      input: dropboxInput({
        providerAccountId: 'dbid:unicode-setup',
        target: { path: '/école.md' },
      }),
    })).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_TARGET' })
  })
})
