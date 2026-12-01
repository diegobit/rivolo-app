// @vitest-environment node
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dropboxCookieConfig } from '../../functions/_lib/dropboxOAuth'
import { googleCookieConfig } from '../../functions/_lib/googleOAuth'
import {
  MCP_PROFILE_SESSION_COOKIE,
  MCP_SETUP_COOKIE,
  type McpAgentAccessEnv,
} from '../../functions/_lib/mcpAgentAccess'
import { runMcpD1Cleanup } from '../../functions/_lib/mcpCleanup'
import { refreshIdleOneDriveCredentials } from '../../functions/_lib/mcpCredentialKeepAlive'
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
import { McpSetupTransactionRepository } from '../../functions/_lib/mcpConnections'
import {
  authenticateMcpBearer,
  McpPersonalTokenRepository,
} from '../../functions/_lib/mcpPersonalTokens'
import { oneDriveCookieConfig } from '../../functions/_lib/oneDriveOAuth'
import { ProviderProfileRepository } from '../../functions/_lib/providerProfiles'
import {
  CONNECTION_HEADER,
  cookieConfigForSlot,
  createTokenCookieHeader,
} from '../../functions/_lib/tokenCookie'
import { onRequestPost as enableDropbox } from '../../functions/api/dropbox/mcp-enable'
import { onRequestPost as disconnectGoogleDrive } from '../../functions/api/google-drive/disconnect'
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
import { onRequestPost as enableOneDrive } from '../../functions/api/onedrive/mcp-enable'
import { closeTestDatabases, SqliteD1 } from './helpers/d1'

type FullTestEnv = McpAgentAccessEnv &
  McpOAuthEnv & {
    DROPBOX_CLIENT_ID: string
    DROPBOX_TOKEN_ENCRYPTION_KEY: string
    DROPBOX_ALLOWED_ORIGINS: string
    GOOGLE_CLIENT_ID: string
    GOOGLE_CLIENT_SECRET: string
    GOOGLE_TOKEN_ENCRYPTION_KEY: string
    GOOGLE_ALLOWED_ORIGINS: string
    ONEDRIVE_CLIENT_ID: string
    ONEDRIVE_CLIENT_SECRET: string
    ONEDRIVE_TOKEN_ENCRYPTION_KEY: string
    ONEDRIVE_ALLOWED_ORIGINS: string
  }

const ORIGIN = 'https://rivolo.aitlab.it'
const ISSUER = `${ORIGIN}/api/mcp/oauth`
const RESOURCE = 'https://mcp.aitlab.it/mcp'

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
  ONEDRIVE_CLIENT_ID: 'onedrive-client',
  ONEDRIVE_CLIENT_SECRET: 'onedrive-client-secret',
  ONEDRIVE_TOKEN_ENCRYPTION_KEY: 'onedrive-cookie-secret',
  ONEDRIVE_ALLOWED_ORIGINS: ORIGIN,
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

const cookiePair = (response: Response, name: string) => {
  const raw = response.headers
    .getSetCookie()
    .map((header) => header.split(';', 1)[0])
    .find((pair) => pair.startsWith(`${name}=`))
  if (!raw) throw new Error(`Missing ${name} cookie in response`)
  return raw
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

const oneDriveFolder = (drive: string, item: string) => `/drives/${drive}/items/${item}`

afterEach(() => {
  vi.unstubAllGlobals()
  closeTestDatabases()
})

describe('Two-workspace Agent access setup, OAuth, personal tokens and revocation', () => {
  it('enables mixed providers (Personal Dropbox + Team OneDrive) in one transaction and converges on commit retry', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const teamFolder = oneDriveFolder('team-drive', 'team-folder')

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === 'https://api.dropboxapi.com/oauth2/token') {
          return Response.json({ access_token: 'dbx-access', expires_in: 3600 })
        }
        if (url === 'https://api.dropboxapi.com/2/users/get_current_account') {
          return Response.json({
            account_id: 'dbid:personal-1',
            email: 'personal@example.test',
            name: { display_name: 'Personal User' },
          })
        }
        if (url === 'https://api.dropboxapi.com/2/files/get_metadata') {
          return Response.json({
            '.tag': 'file',
            path_display: '/Personal/inbox.md',
            is_downloadable: true,
          })
        }
        if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
          return Response.json({
            access_token: 'ms-access',
            expires_in: 3600,
            refresh_token: 'ms-refresh-rotated',
          })
        }
        if (url.startsWith('https://graph.microsoft.com/v1.0/me?')) {
          return Response.json({
            id: 'ms-team-account',
            displayName: 'Ari Team',
            mail: 'ari@aitechnologies.it',
          })
        }
        if (url.startsWith(`https://graph.microsoft.com/v1.0${teamFolder}?`)) {
          return Response.json({
            id: 'team-folder',
            name: 'AIT Team Notes',
            folder: {},
            parentReference: { driveId: 'team-drive' },
          })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      }),
    )

    const dropboxCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/dropbox/mcp-enable`),
        dropboxCookieConfig(env),
        'dbx-refresh',
      )
    ).split(';', 1)[0]
    const teamSlot = 'team-slot-1'
    const oneDriveCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/onedrive/mcp-enable`),
        cookieConfigForSlot(oneDriveCookieConfig(env), teamSlot),
        'ms-refresh',
      )
    ).split(';', 1)[0]

    const started = await invoke(
      startSetup,
      mutationRequest('/api/mcp/setup/start', { roles: ['personal', 'team'] }),
      env,
    )
    expect(started.status).toBe(200)
    const { transactionId } = (await started.json()) as { transactionId: string }
    const setupCookie = cookiePair(started, MCP_SETUP_COOKIE)

    const stagePersonal = await invoke(
      enableDropbox,
      mutationRequest(
        '/api/dropbox/mcp-enable',
        {
          timeZone: 'Europe/Rome',
          target: { path: '/Personal/inbox.md' },
          setupTransactionId: transactionId,
          workspaceRole: 'personal',
        },
        [dropboxCookie, setupCookie],
      ),
      env,
    )
    expect(stagePersonal.status).toBe(200)
    expect(await stagePersonal.json()).toMatchObject({ staged: true, target: { workspaceRole: 'personal' } })

    const stageTeam = await invoke(
      enableOneDrive,
      mutationRequest(
        '/api/onedrive/mcp-enable',
        {
          timeZone: 'Europe/Rome',
          target: { folder: teamFolder },
          setupTransactionId: transactionId,
          workspaceRole: 'team',
        },
        [oneDriveCookie, setupCookie],
        { [CONNECTION_HEADER]: teamSlot },
      ),
      env,
    )
    expect(stageTeam.status).toBe(200)

    // Before commit, no profile is active yet.
    expect(db.get('SELECT COUNT(*) AS count FROM mcp_provider_profiles')?.count).toBe(0)

    const commit1 = await invoke(
      commitSetup,
      mutationRequest('/api/mcp/setup/commit', { transactionId }, [setupCookie]),
      env,
    )
    expect(commit1.status).toBe(200)
    const payload1 = (await commit1.json()) as {
      enabled: true
      mode: 'connection'
      connectionId: string
      members: Array<{ role: string; profile: { profileId: string; provider: string } }>
    }
    expect(payload1.members.map((m) => [m.role, m.profile.provider])).toEqual([
      ['personal', 'dropbox'],
      ['team', 'onedrive'],
    ])
    const sessionCookie = cookiePair(commit1, MCP_PROFILE_SESSION_COOKIE)

    // Staged secret was wiped immediately after commit.
    const stagedRows = db.all<{ encrypted_refresh_token: string }>(
      'SELECT encrypted_refresh_token FROM mcp_setup_targets WHERE transaction_id = ?',
      transactionId,
    )
    expect(stagedRows.every((row) => row.encrypted_refresh_token === '')).toBe(true)

    // Retrying commit with the same setup cookie converges on the exact same connection.
    const commitRetry = await invoke(
      commitSetup,
      mutationRequest('/api/mcp/setup/commit', { transactionId }, [setupCookie]),
      env,
    )
    expect(commitRetry.status).toBe(200)
    expect(((await commitRetry.json()) as { connectionId: string }).connectionId).toBe(
      payload1.connectionId,
    )

    // Status reports both members.
    const status = await invoke(
      getStatus,
      new Request(`${ORIGIN}/api/mcp/status`, { headers: { Cookie: sessionCookie } }),
      env,
    )
    expect(await status.json()).toMatchObject({
      enabled: true,
      mode: 'connection',
      connectionId: payload1.connectionId,
      members: [
        { role: 'personal', profile: { provider: 'dropbox', target: { path: '/Personal/inbox.md' } } },
        { role: 'team', profile: { provider: 'onedrive', target: { folder: teamFolder, folderName: 'AIT Team Notes' } } },
      ],
    })

    // One personal token covers both notebooks.
    const tokenRes = await invoke(
      createPersonalToken,
      mutationRequest('/api/mcp/tokens', { name: 'Combined CLI' }, [sessionCookie]),
      env,
    )
    expect(tokenRes.status).toBe(201)
    const { token } = (await tokenRes.json()) as {
      token: { tokenId: string; token: string; workspaces: string[] }
    }
    expect(token.workspaces).toEqual(['personal', 'team'])
    const auth = await authenticateMcpBearer(
      new Request(RESOURCE, { headers: { Authorization: `Bearer ${token.token}` } }),
      env,
    )
    expect(auth).toMatchObject({
      mode: 'connection',
      connectionId: payload1.connectionId,
      members: [{ role: 'personal' }, { role: 'team' }],
    })
  })

  it('supports two OneDrive folders under one Microsoft account, isolates revocation, and never revives old access on re-enable', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const personalFolder = oneDriveFolder('shared-ms-drive', 'personal-folder')
    const teamFolder = oneDriveFolder('shared-ms-drive', 'team-folder')

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
          return Response.json({
            access_token: 'ms-access',
            expires_in: 3600,
            refresh_token: 'ms-refresh-next',
          })
        }
        if (url.startsWith('https://graph.microsoft.com/v1.0/me?')) {
          return Response.json({
            id: 'same-ms-account',
            displayName: 'Ada SameAccount',
            mail: 'ada@aitechnologies.it',
          })
        }
        if (url.startsWith(`https://graph.microsoft.com/v1.0${personalFolder}?`)) {
          return Response.json({
            id: 'personal-folder',
            name: 'Personal Notes',
            folder: {},
            parentReference: { driveId: 'shared-ms-drive' },
          })
        }
        if (url.startsWith(`https://graph.microsoft.com/v1.0${teamFolder}?`)) {
          return Response.json({
            id: 'team-folder',
            name: 'Team Notes',
            folder: {},
            parentReference: { driveId: 'shared-ms-drive' },
          })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      }),
    )

    const personalCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/onedrive/mcp-enable`),
        oneDriveCookieConfig(env),
        'ms-personal-refresh',
      )
    ).split(';', 1)[0]
    const teamSlot = 'team-onedrive-slot'
    const teamCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/onedrive/mcp-enable`),
        cookieConfigForSlot(oneDriveCookieConfig(env), teamSlot),
        'ms-team-refresh',
      )
    ).split(';', 1)[0]

    const runTwoOneDriveSetup = async (existingSessionCookie?: string) => {
      const started = await invoke(
        startSetup,
        mutationRequest('/api/mcp/setup/start', { roles: ['personal', 'team'] }),
        env,
      )
      const { transactionId } = (await started.json()) as { transactionId: string }
      const setupCookie = cookiePair(started, MCP_SETUP_COOKIE)
      expect(
        (
          await invoke(
            enableOneDrive,
            mutationRequest(
              '/api/onedrive/mcp-enable',
              {
                timeZone: 'Europe/Rome',
                target: { folder: personalFolder },
                setupTransactionId: transactionId,
                workspaceRole: 'personal',
              },
              [personalCookie, setupCookie],
            ),
            env,
          )
        ).status,
      ).toBe(200)
      expect(
        (
          await invoke(
            enableOneDrive,
            mutationRequest(
              '/api/onedrive/mcp-enable',
              {
                timeZone: 'Europe/Rome',
                target: { folder: teamFolder },
                setupTransactionId: transactionId,
                workspaceRole: 'team',
              },
              [teamCookie, setupCookie],
              { [CONNECTION_HEADER]: teamSlot },
            ),
            env,
          )
        ).status,
      ).toBe(200)
      const committed = await invoke(
        commitSetup,
        mutationRequest(
          '/api/mcp/setup/commit',
          { transactionId },
          existingSessionCookie ? [setupCookie, existingSessionCookie] : [setupCookie],
        ),
        env,
      )
      expect(committed.status).toBe(200)
      return {
        payload: (await committed.json()) as {
          connectionId: string
          members: Array<{ role: string; profile: { profileId: string } }>
        },
        sessionCookie: cookiePair(committed, MCP_PROFILE_SESSION_COOKIE),
      }
    }

    const first = await runTwoOneDriveSetup()
    expect(first.payload.members).toHaveLength(2)
    expect(first.payload.members[0].profile.profileId).not.toBe(
      first.payload.members[1].profile.profileId,
    )

    // Create a personal token AND authorize an OAuth grant on the combined connection.
    const tokenRes = await invoke(
      createPersonalToken,
      mutationRequest('/api/mcp/tokens', { name: 'Initial Combined' }, [first.sessionCookie]),
      env,
    )
    const initialToken = ((await tokenRes.json()) as { token: { token: string } }).token.token

    const redirectUri = 'http://127.0.0.1:4321/cb'
    const reg = await registerOAuthClient(
      new Request(`${ISSUER}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Combined OAuth Client',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
        }),
      }),
      env,
    )
    const { client_id: clientId } = (await reg.json()) as { client_id: string }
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
    const consentRes = await showOAuthConsent(
      new Request(`${ISSUER}/authorize?${params}`, { headers: { Cookie: first.sessionCookie } }),
      env,
    )
    const html = await consentRes.text()
    expect(consentRes.status).toBe(200)
    expect(html).toContain('Personal')
    expect(html).toContain('Team')
    expect(html).toContain('Personal Notes')
    expect(html).toContain('Team Notes')

    const pendingCookie = cookiePair(consentRes, MCP_OAUTH_PENDING_COOKIE)
    const txId = html.match(/name="transaction_id" value="([^"]+)"/)?.[1] ?? ''
    const approvalTarget = html.match(/name="profile_id" value="([^"]+)"/)?.[1] ?? ''

    // Start a SECOND consent page before revoking Team to verify stale consent rejection.
    const staleConsentRes = await showOAuthConsent(
      new Request(`${ISSUER}/authorize?${params}`, { headers: { Cookie: first.sessionCookie } }),
      env,
    )
    const staleHtml = await staleConsentRes.text()
    const stalePendingCookie = cookiePair(staleConsentRes, MCP_OAUTH_PENDING_COOKIE)
    const staleTxId = staleHtml.match(/name="transaction_id" value="([^"]+)"/)?.[1] ?? ''
    const staleApprovalTarget = staleHtml.match(/name="profile_id" value="([^"]+)"/)?.[1] ?? ''

    // Approve first consent -> exchange code -> verify OAuth bearer sees both.
    const approveForm = new URLSearchParams({
      ...Object.fromEntries(params.entries()),
      transaction_id: txId,
      profile_id: approvalTarget,
      decision: 'allow',
    })
    const allowRes = await submitOAuthConsent(
      new Request(`${ISSUER}/authorize`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${first.sessionCookie}; ${pendingCookie}`,
        },
        body: approveForm,
      }),
      env,
    )
    const code = new URL(allowRes.headers.get('Location')!).searchParams.get('code')!
    const exchanged = await exchangeOAuthToken(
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
    const oauthTokens = (await exchanged.json()) as { access_token: string; refresh_token: string }
    const oauthBefore = await authenticateMcpOAuthBearer(
      new Request(RESOURCE, { headers: { Authorization: `Bearer ${oauthTokens.access_token}` } }),
      env,
    )
    expect(oauthBefore).toMatchObject({
      mode: 'connection',
      members: [{ role: 'personal' }, { role: 'team' }],
    })

    // Remove Team independently -> Personal remains usable!
    const removedTeam = await invoke(
      disableAgentAccess,
      mutationRequest('/api/mcp/disable', { role: 'team' }, [first.sessionCookie]),
      env,
    )
    expect(removedTeam.status).toBe(200)
    expect(await removedTeam.json()).toMatchObject({
      ok: true,
      enabled: true,
      mode: 'connection',
      members: [{ role: 'personal' }],
    })

    // Existing personal token and OAuth access token now see ONLY Personal on their next request.
    const personalAfterRemove = await authenticateMcpBearer(
      new Request(RESOURCE, { headers: { Authorization: `Bearer ${initialToken}` } }),
      env,
    )
    expect(personalAfterRemove).toMatchObject({
      mode: 'connection',
      members: [{ role: 'personal' }],
    })
    const oauthAfterRemove = await authenticateMcpOAuthBearer(
      new Request(RESOURCE, { headers: { Authorization: `Bearer ${oauthTokens.access_token}` } }),
      env,
    )
    expect(oauthAfterRemove).toMatchObject({
      mode: 'connection',
      members: [{ role: 'personal' }],
    })

    // Stale consent rendered before Team removal is rejected!
    const staleSubmit = await submitOAuthConsent(
      new Request(`${ISSUER}/authorize`, {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${first.sessionCookie}; ${stalePendingCookie}`,
        },
        body: new URLSearchParams({
          ...Object.fromEntries(params.entries()),
          transaction_id: staleTxId,
          profile_id: staleApprovalTarget,
          decision: 'allow',
        }),
      }),
      env,
    )
    const staleRedirect = new URL(staleSubmit.headers.get('Location')!)
    expect(staleRedirect.searchParams.get('error')).toBe('invalid_request')
    expect(staleRedirect.searchParams.get('error_description')).toContain('profile changed')

    // Re-enable BOTH Personal and Team -> creates a NEW connection ID.
    const second = await runTwoOneDriveSetup(first.sessionCookie)
    expect(second.payload.connectionId).not.toBe(first.payload.connectionId)

    // CRITICAL: old personal token and old OAuth token NEVER regain access to Team!
    const oldTokenAfterReenable = await authenticateMcpBearer(
      new Request(RESOURCE, { headers: { Authorization: `Bearer ${initialToken}` } }),
      env,
    )
    expect(oldTokenAfterReenable).toMatchObject({
      mode: 'connection',
      connectionId: first.payload.connectionId,
      members: [{ role: 'personal' }],
    })
    const oldOAuthAfterReenable = await authenticateMcpOAuthBearer(
      new Request(RESOURCE, { headers: { Authorization: `Bearer ${oauthTokens.access_token}` } }),
      env,
    )
    expect(oldOAuthAfterReenable).toMatchObject({
      mode: 'connection',
      connectionId: first.payload.connectionId,
      members: [{ role: 'personal' }],
    })

    // Settings token list on the new connection still shows the active Personal-only token and can revoke it.
    const listed = await invoke(
      listPersonalTokens,
      new Request(`${ORIGIN}/api/mcp/tokens`, { headers: { Cookie: second.sessionCookie } }),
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
          Cookie: second.sessionCookie,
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
  })

  it('keeps pre-existing access usable when a two-workspace setup fails mid-way', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const teamFolder = oneDriveFolder('drive-fail', 'team-folder')

    let failOneDrive = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === 'https://api.dropboxapi.com/oauth2/token') {
          return Response.json({ access_token: 'dbx-access', expires_in: 3600 })
        }
        if (url === 'https://api.dropboxapi.com/2/users/get_current_account') {
          return Response.json({ account_id: 'dbid:p', email: 'p@example.test', name: { display_name: 'P' } })
        }
        if (url === 'https://api.dropboxapi.com/2/files/get_metadata') {
          return Response.json({ '.tag': 'file', path_display: '/inbox.md', is_downloadable: true })
        }
        if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
          if (failOneDrive) {
            return Response.json({ error: 'invalid_grant', error_description: 'Expired' }, { status: 400 })
          }
          return Response.json({ access_token: 'ms-access', expires_in: 3600, refresh_token: 'ms-rot' })
        }
        throw new Error(`Unexpected fetch: ${url}`)
      }),
    )

    const dropboxCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/dropbox/mcp-enable`),
        dropboxCookieConfig(env),
        'dbx-refresh',
      )
    ).split(';', 1)[0]
    const oneDriveCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/onedrive/mcp-enable`),
        oneDriveCookieConfig(env),
        'ms-refresh',
      )
    ).split(';', 1)[0]

    // First enable Personal-only cleanly.
    const start1 = await invoke(startSetup, mutationRequest('/api/mcp/setup/start', { roles: ['personal'] }), env)
    const tx1 = ((await start1.json()) as { transactionId: string }).transactionId
    const sc1 = cookiePair(start1, MCP_SETUP_COOKIE)
    await invoke(
      enableDropbox,
      mutationRequest(
        '/api/dropbox/mcp-enable',
        { timeZone: 'UTC', target: { path: '/inbox.md' }, setupTransactionId: tx1, workspaceRole: 'personal' },
        [dropboxCookie, sc1],
      ),
      env,
    )
    const commit1 = await invoke(commitSetup, mutationRequest('/api/mcp/setup/commit', { transactionId: tx1 }, [sc1]), env)
    const session1 = cookiePair(commit1, MCP_PROFILE_SESSION_COOKIE)
    const tokRes = await invoke(createPersonalToken, mutationRequest('/api/mcp/tokens', { name: 'P-only' }, [session1]), env)
    const pToken = ((await tokRes.json()) as { token: { token: string } }).token.token

    // Now attempt to enable Personal + Team while Team's OneDrive refresh fails.
    failOneDrive = true
    const start2 = await invoke(
      startSetup,
      mutationRequest('/api/mcp/setup/start', { roles: ['personal', 'team'] }),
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
            { timeZone: 'UTC', target: { path: '/inbox.md' }, setupTransactionId: tx2, workspaceRole: 'personal' },
            [dropboxCookie, sc2],
          ),
          env,
        )
      ).status,
    ).toBe(200)
    const failedTeam = await invoke(
      enableOneDrive,
      mutationRequest(
        '/api/onedrive/mcp-enable',
        { timeZone: 'UTC', target: { folder: teamFolder }, setupTransactionId: tx2, workspaceRole: 'team' },
        [oneDriveCookie, sc2],
      ),
      env,
    )
    expect(failedTeam.status).toBe(401)

    // Attempting to commit an incomplete transaction fails with 409 SETUP_INCOMPLETE.
    const incompleteCommit = await invoke(
      commitSetup,
      mutationRequest('/api/mcp/setup/commit', { transactionId: tx2 }, [sc2, session1]),
      env,
    )
    expect(incompleteCommit.status).toBe(409)

    // Pre-existing Personal-only token and session remain completely intact and usable!
    expect(
      await authenticateMcpBearer(
        new Request(RESOURCE, { headers: { Authorization: `Bearer ${pToken}` } }),
        env,
      ),
    ).toMatchObject({ mode: 'connection', members: [{ role: 'personal' }] })
  })

  it('preserves shared Google grant on disconnect while another workspace profile stays active, supports daily-target upgrade, keep-alive, and setup cleanup', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const revokedGoogleTokens: string[] = []
    const teamFolder = oneDriveFolder('drive-k', 'team-k')

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input))
        if (url.href === 'https://oauth2.googleapis.com/token') {
          return Response.json({ access_token: 'g-access', expires_in: 3600 })
        }
        if (url.pathname === '/drive/v3/about') {
          return Response.json({ user: { permissionId: 'g-acct-1', emailAddress: 'g@example.test', displayName: 'G' } })
        }
        if (url.pathname === '/drive/v3/files/g-file-1') {
          return Response.json({
            id: 'g-file-1',
            name: 'personal.md',
            mimeType: 'text/markdown',
            parents: ['g-parent'],
            capabilities: { canDownload: true, canEdit: true, canModifyContent: true },
          })
        }
        if (url.pathname === '/drive/v3/files/g-daily-folder') {
          const hash = createHash('sha256').update('personal.md').digest('hex')
          return Response.json({
            id: 'g-daily-folder',
            name: 'personal.rivolo-daily',
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['g-parent'],
            appProperties: { rivoloDailySource: hash, rivoloMigrated: 'true' },
            capabilities: { canEdit: true },
          })
        }
        if (url.href.startsWith('https://oauth2.googleapis.com/revoke')) {
          revokedGoogleTokens.push(url.searchParams.get('token') ?? '')
          return Response.json({})
        }
        if (url.href === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
          return Response.json({ access_token: 'ms-access', expires_in: 3600, refresh_token: 'ms-ref' })
        }
        if (url.pathname === '/v1.0/me') {
          return Response.json({ id: 'ms-k', displayName: 'K', mail: 'k@aitechnologies.it' })
        }
        if (url.pathname === `/v1.0${teamFolder}`) {
          return Response.json({ id: 'team-k', name: 'Team K', folder: {}, parentReference: { driveId: 'drive-k' } })
        }
        throw new Error(`Unexpected fetch: ${url.href}`)
      }),
    )

    const gCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/google-drive/mcp-enable`),
        googleCookieConfig(env),
        'g-refresh',
      )
    ).split(';', 1)[0]
    const msCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/onedrive/mcp-enable`),
        oneDriveCookieConfig(env),
        'ms-ref',
      )
    ).split(';', 1)[0]

    const start = await invoke(startSetup, mutationRequest('/api/mcp/setup/start', { roles: ['personal', 'team'] }), env)
    const txId = ((await start.json()) as { transactionId: string }).transactionId
    const sc = cookiePair(start, MCP_SETUP_COOKIE)

    expect(
      (
        await invoke(
          enableGoogleDrive,
          mutationRequest(
            '/api/google-drive/mcp-enable',
            { timeZone: 'UTC', target: { fileId: 'g-file-1' }, setupTransactionId: txId, workspaceRole: 'personal' },
            [gCookie, sc],
          ),
          env,
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await invoke(
          enableOneDrive,
          mutationRequest(
            '/api/onedrive/mcp-enable',
            { timeZone: 'UTC', target: { folder: teamFolder }, setupTransactionId: txId, workspaceRole: 'team' },
            [msCookie, sc],
          ),
          env,
        )
      ).status,
    ).toBe(200)
    const commit = await invoke(commitSetup, mutationRequest('/api/mcp/setup/commit', { transactionId: txId }, [sc]), env)
    const session = cookiePair(commit, MCP_PROFILE_SESSION_COOKIE)

    // Move Personal Google Drive profile inside the connection to daily sync.
    const moved = await invoke(
      moveDailyTarget,
      mutationRequest(
        '/api/mcp/daily-target',
        { provider: 'google-drive', folder: 'g-daily-folder', role: 'personal' },
        [session],
      ),
      env,
    )
    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({
      enabled: true,
      mode: 'connection',
      profile: { dailyFolderId: 'g-daily-folder' },
    })

    // Disconnecting Google Drive from another slot keeps Google grant while Personal profile is active.
    const gOtherCookie = (
      await createTokenCookieHeader(
        new Request(`${ORIGIN}/api/google-drive/disconnect`),
        cookieConfigForSlot(googleCookieConfig(env), 'other-slot'),
        'g-refresh-2',
      )
    ).split(';', 1)[0]
    const disconnected = await invoke(
      disconnectGoogleDrive,
      mutationRequest('/api/google-drive/disconnect', undefined, [gOtherCookie], {
        [CONNECTION_HEADER]: 'other-slot',
      }),
      env,
    )
    expect(disconnected.status).toBe(200)
    expect(revokedGoogleTokens).toEqual([])

    // Create a personal token on the connection and verify OneDrive keep-alive picks up the Team member!
    await invoke(createPersonalToken, mutationRequest('/api/mcp/tokens', { name: 'KeepAlive' }, [session]), env)
    const oldDate = '2026-01-01T00:00:00.000Z'
    db.database
      .prepare(`UPDATE mcp_provider_profiles SET credential_refreshed_at = ?, updated_at = ? WHERE provider = 'onedrive'`)
      .run(oldDate, oldDate)
    const refreshMock = vi.fn(async () => ({ refresh_token: 'ms-keepalive-rotated' }))
    const stats = await refreshIdleOneDriveCredentials(
      env.MCP_DB,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
      refreshMock,
      { now: () => new Date() },
    )
    expect(stats).toEqual({ due: 1, refreshed: 1, failed: 0 })

    // Cleanup purges old expired setup transactions.
    const cleanup = await runMcpD1Cleanup(env.MCP_DB, {
      now: new Date(Date.now() + 48 * 60 * 60 * 1000),
    })
    expect(cleanup.deletedSetupTransactions).toBe(1)
  })

  it('S1: unchecking a notebook and committing revokes removed and replaced memberships on the previous connection', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const setup = new McpSetupTransactionRepository(env.MCP_DB, env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY)
    const tokens = new McpPersonalTokenRepository(env.MCP_DB)

    // Initial two-workspace connection: Personal (Dropbox) + Team (OneDrive folder A).
    const tx1 = await setup.start(['personal', 'team'])
    await setup.stageTarget({
      transactionId: tx1.transactionId,
      browserToken: tx1.browserToken,
      role: 'personal',
      input: {
        provider: 'dropbox',
        providerAccountId: 'dbx-s1',
        providerEmail: 'me@example.com',
        providerName: 'Me',
        target: { path: '/rivolo/personal.md' },
        timeZone: 'Europe/Rome',
        refreshToken: 'dbx-refresh-s1',
      },
    })
    await setup.stageTarget({
      transactionId: tx1.transactionId,
      browserToken: tx1.browserToken,
      role: 'team',
      input: {
        provider: 'onedrive',
        providerAccountId: 'ms-s1',
        providerEmail: 'me@aitechnologies.it',
        providerName: 'Me',
        target: { folder: '/drives/d/items/team-a', folderName: 'Team A' },
        dailyFolderId: '/drives/d/items/team-a',
        timeZone: 'Europe/Rome',
        refreshToken: 'ms-refresh-s1-a',
      },
    })
    const { connection: c1 } = await setup.commit({
      transactionId: tx1.transactionId,
      browserToken: tx1.browserToken,
    })
    const pat1 = await tokens.createForConnection(c1.connectionId, 'Before uncheck')

    // Uncheck Team and commit Personal-only selection against existingConnectionId = c1.
    const tx2 = await setup.start(['personal'])
    await setup.stageTarget({
      transactionId: tx2.transactionId,
      browserToken: tx2.browserToken,
      role: 'personal',
      input: {
        provider: 'dropbox',
        providerAccountId: 'dbx-s1',
        providerEmail: 'me@example.com',
        providerName: 'Me',
        target: { path: '/rivolo/personal.md' },
        timeZone: 'Europe/Rome',
        refreshToken: 'dbx-refresh-s1',
      },
    })
    const { connection: c2 } = await setup.commit({
      transactionId: tx2.transactionId,
      browserToken: tx2.browserToken,
      existingConnectionId: c1.connectionId,
    })
    expect(c2.connectionId).not.toBe(c1.connectionId)
    expect(c2.members.map((m) => m.role)).toEqual(['personal'])

    // Previously issued PAT immediately loses Team access while keeping Personal access.
    const authAfterUncheck = await authenticateMcpBearer(
      new Request('https://mcp.aitlab.it/mcp', {
        headers: { Authorization: `Bearer ${pat1.token}` },
      }),
      env,
    )
    expect(authAfterUncheck?.mode).toBe('connection')
    if (authAfterUncheck?.mode === 'connection') {
      expect(authAfterUncheck.members.map((m) => m.role)).toEqual(['personal'])
    }
    const teamRow = db.get<{ revoked_at: string | null; encrypted_refresh_token: string }>(
      `SELECT revoked_at, encrypted_refresh_token FROM mcp_provider_profiles WHERE daily_folder_id = '/drives/d/items/team-a'`,
    )
    expect(teamRow?.revoked_at).toBeTruthy()
    expect(teamRow?.encrypted_refresh_token).toBe('')

    // Replace Personal's target path with a new path while committing against c2: old Personal is revoked.
    const pat2 = await tokens.createForConnection(c2.connectionId, 'Before target swap')
    const tx3 = await setup.start(['personal'])
    await setup.stageTarget({
      transactionId: tx3.transactionId,
      browserToken: tx3.browserToken,
      role: 'personal',
      input: {
        provider: 'dropbox',
        providerAccountId: 'dbx-s1',
        providerEmail: 'me@example.com',
        providerName: 'Me',
        target: { path: '/rivolo/personal-v2.md' },
        timeZone: 'Europe/Rome',
        refreshToken: 'dbx-refresh-s1',
      },
    })
    await setup.commit({
      transactionId: tx3.transactionId,
      browserToken: tx3.browserToken,
      existingConnectionId: c2.connectionId,
    })
    expect(
      await authenticateMcpBearer(
        new Request('https://mcp.aitlab.it/mcp', {
          headers: { Authorization: `Bearer ${pat2.token}` },
        }),
        env,
      ),
    ).toBeNull()
  })

  it('S2 & S3: atomic commit rolls back on second-profile failure, converges concurrent commits, and rejects delayed duplicate stage', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const profiles = new ProviderProfileRepository(env.MCP_DB, env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY)
    const setup = new McpSetupTransactionRepository(env.MCP_DB, env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY)

    // Pre-existing active Dropbox daily profile on folder-1 so a conflicting dailyFolderId on profile #2 must fail.
    await profiles.createOrUpdate({
      provider: 'dropbox',
      providerAccountId: 'dbx-conflict',
      providerEmail: 'conflict@example.com',
      providerName: 'Conflict',
      target: { path: '/rivolo/team.md' },
      dailyFolderId: 'id:daily-folder-1',
      timeZone: 'Europe/Rome',
      refreshToken: 'dbx-existing',
    })

    const txFail = await setup.start(['personal', 'team'])
    await setup.stageTarget({
      transactionId: txFail.transactionId,
      browserToken: txFail.browserToken,
      role: 'personal',
      input: {
        provider: 'onedrive',
        providerAccountId: 'ms-atomic',
        providerEmail: 'atomic@example.com',
        providerName: 'Atomic',
        target: { folder: '/drives/d/items/personal-atomic', folderName: 'Personal Atomic' },
        dailyFolderId: '/drives/d/items/personal-atomic',
        timeZone: 'Europe/Rome',
        refreshToken: 'ms-atomic-refresh',
      },
    })
    await setup.stageTarget({
      transactionId: txFail.transactionId,
      browserToken: txFail.browserToken,
      role: 'team',
      input: {
        provider: 'dropbox',
        providerAccountId: 'dbx-conflict',
        providerEmail: 'conflict@example.com',
        providerName: 'Conflict',
        target: { path: '/rivolo/team.md' },
        dailyFolderId: 'id:daily-folder-2',
        timeZone: 'Europe/Rome',
        refreshToken: 'dbx-new',
      },
    })

    await expect(
      setup.commit({ transactionId: txFail.transactionId, browserToken: txFail.browserToken }),
    ).rejects.toThrow(/different folder/i)

    // Rollback check: profile #1 was NOT inserted, no connection created, tx remains unconsumed & staged tokens intact.
    expect(
      db.get(`SELECT profile_id FROM mcp_provider_profiles WHERE daily_folder_id = '/drives/d/items/personal-atomic'`),
    ).toBeUndefined()
    expect(db.all('SELECT connection_id FROM mcp_connections')).toHaveLength(0)
    const txFailRow = db.get<{ consumed_at: string | null; committed_connection_id: string | null }>(
      'SELECT consumed_at, committed_connection_id FROM mcp_setup_transactions WHERE transaction_id = ?',
      txFail.transactionId,
    )
    expect(txFailRow).toEqual({ consumed_at: null, committed_connection_id: null })

    // Fixing the second target on the same unconsumed transaction succeeds on retry.
    await setup.stageTarget({
      transactionId: txFail.transactionId,
      browserToken: txFail.browserToken,
      role: 'team',
      input: {
        provider: 'dropbox',
        providerAccountId: 'dbx-conflict',
        providerEmail: 'conflict@example.com',
        providerName: 'Conflict',
        target: { path: '/rivolo/team.md' },
        dailyFolderId: 'id:daily-folder-1',
        timeZone: 'Europe/Rome',
        refreshToken: 'dbx-new',
      },
    })

    // Concurrent commits converge onto one connection.
    const [first, second] = await Promise.all([
      setup.commit({ transactionId: txFail.transactionId, browserToken: txFail.browserToken }),
      setup.commit({ transactionId: txFail.transactionId, browserToken: txFail.browserToken }),
    ])
    expect(first.connection.connectionId).toBe(second.connection.connectionId)
    expect([first.alreadyCommitted, second.alreadyCommitted].sort()).toEqual([false, true])
    expect(db.all('SELECT connection_id FROM mcp_connections')).toHaveLength(1)

    // S3: delayed duplicate stage against a committed transaction fails and NEVER restores encrypted_refresh_token.
    await expect(
      setup.stageTarget({
        transactionId: txFail.transactionId,
        browserToken: txFail.browserToken,
        role: 'personal',
        input: {
          provider: 'onedrive',
          providerAccountId: 'ms-atomic',
          providerEmail: 'atomic@example.com',
          providerName: 'Atomic',
          target: { folder: '/drives/d/items/personal-atomic', folderName: 'Personal Atomic' },
          dailyFolderId: '/drives/d/items/personal-atomic',
          timeZone: 'Europe/Rome',
          refreshToken: 'delayed-secret',
        },
      }),
    ).rejects.toMatchObject({ code: 'SETUP_CONSUMED', status: 409 })

    const wipedTargets = db.all<{ encrypted_refresh_token: string }>(
      'SELECT encrypted_refresh_token FROM mcp_setup_targets WHERE transaction_id = ?',
      txFail.transactionId,
    )
    expect(wipedTargets).toHaveLength(2)
    expect(wipedTargets.every((row) => row.encrypted_refresh_token === '')).toBe(true)
  })

  it('S2 & S5: commit converges when targets are wiped mid-read and retries cleanly if a role is restaged before batch execution', async () => {
    const db = new SqliteD1()
    const env = createEnv(db)
    const setup = new McpSetupTransactionRepository(env.MCP_DB, env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY)

    // S2 deterministic interleaving: caller B reads unconsumed tx, caller A commits + wipes targets,
    // then caller B reads the wiped targets and MUST still return caller A's committed connection.
    const txRace = await setup.start(['personal'])
    await setup.stageTarget({
      transactionId: txRace.transactionId,
      browserToken: txRace.browserToken,
      role: 'personal',
      input: {
        provider: 'dropbox',
        providerAccountId: 'dbx-race',
        providerEmail: 'race@example.com',
        providerName: 'Race',
        target: { path: '/rivolo/race.md' },
        timeZone: 'UTC',
        refreshToken: 'dbx-race-token',
      },
    })

    let firstCommittedId: string | null = null
    let injectedCommit = false
    const raceDb = {
      prepare(sql: string) {
        const stmt = db.prepare(sql)
        if (sql.includes('FROM mcp_setup_targets') && !injectedCommit) {
          return {
            bind(...values: unknown[]) {
              const bound = stmt.bind(...(values as never[]))
              return {
                ...bound,
                async all<Row>() {
                  if (!injectedCommit) {
                    injectedCommit = true
                    const committed = await setup.commit({
                      transactionId: txRace.transactionId,
                      browserToken: txRace.browserToken,
                    })
                    firstCommittedId = committed.connection.connectionId
                  }
                  return bound.all<Row>()
                },
              }
            },
          }
        }
        return stmt
      },
      batch: (statements: Parameters<SqliteD1['batch']>[0]) => db.batch(statements),
    } as unknown as D1Database

    const racedSetup = new McpSetupTransactionRepository(
      raceDb,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    const secondResult = await racedSetup.commit({
      transactionId: txRace.transactionId,
      browserToken: txRace.browserToken,
    })
    expect(injectedCommit).toBe(true)
    expect(secondResult.alreadyCommitted).toBe(true)
    expect(secondResult.connection.connectionId).toBe(firstCommittedId)

    // S5 deterministic interleaving: commit reads Folder A, then stageTarget replaces it with Folder B
    // right before db.batch runs -> stale batch rolls back, commit retries, and activates Folder B only!
    const txRestage = await setup.start(['team'])
    await setup.stageTarget({
      transactionId: txRestage.transactionId,
      browserToken: txRestage.browserToken,
      role: 'team',
      input: {
        provider: 'onedrive',
        providerAccountId: 'ms-restage',
        providerEmail: 'restage@aitechnologies.it',
        providerName: 'Restage',
        target: { folder: '/drives/d/items/folder-a', folderName: 'Folder A' },
        dailyFolderId: '/drives/d/items/folder-a',
        timeZone: 'UTC',
        refreshToken: 'ms-folder-a',
      },
    })

    let injectedRestage = false
    const restageDb = {
      prepare: (sql: string) => db.prepare(sql),
      async batch(statements: Parameters<SqliteD1['batch']>[0]) {
        if (!injectedRestage) {
          injectedRestage = true
          await setup.stageTarget({
            transactionId: txRestage.transactionId,
            browserToken: txRestage.browserToken,
            role: 'team',
            input: {
              provider: 'onedrive',
              providerAccountId: 'ms-restage',
              providerEmail: 'restage@aitechnologies.it',
              providerName: 'Restage',
              target: { folder: '/drives/d/items/folder-b', folderName: 'Folder B' },
              dailyFolderId: '/drives/d/items/folder-b',
              timeZone: 'UTC',
              refreshToken: 'ms-folder-b',
            },
          })
        }
        return db.batch(statements)
      },
    } as unknown as D1Database

    const restageSetup = new McpSetupTransactionRepository(
      restageDb,
      env.MCP_PROVIDER_TOKEN_ENCRYPTION_KEY,
    )
    const finalResult = await restageSetup.commit({
      transactionId: txRestage.transactionId,
      browserToken: txRestage.browserToken,
    })
    expect(injectedRestage).toBe(true)
    expect(finalResult.alreadyCommitted).toBe(false)
    expect(finalResult.connection.members).toHaveLength(1)
    expect(finalResult.connection.members[0].profile).toMatchObject({
      provider: 'onedrive',
      target: { folder: '/drives/d/items/folder-b', folderName: 'Folder B' },
    })
    // Stale Folder A was rolled back and never persisted!
    expect(
      db.get(`SELECT profile_id FROM mcp_provider_profiles WHERE daily_folder_id = '/drives/d/items/folder-a'`),
    ).toBeUndefined()
  })
})
