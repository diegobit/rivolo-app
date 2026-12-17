import {
  oneDriveAllowedOrigins,
  oneDriveCookieConfig,
  refreshOneDriveAccessToken,
  toPublicOneDriveError,
  oneDriveAgentAccessEnabled,
  type OneDriveOAuthEnv,
} from '../../_lib/oneDriveOAuth'
import {
  createMcpProfileSessionCookie,
  mcpProfileRepository,
  mcpSetupTransactionRepository,
  parseOneDriveEnableBody,
  readMcpSetupCookie,
  setCookieHeaders,
  type McpAgentAccessEnv,
} from '../../_lib/mcpAgentAccess'
import { McpSetupError } from '../../_lib/mcpConnections'
import {
  fetchOneDriveAccount,
  ProviderAccessError,
  verifyOneDriveDailyTarget,
} from '../../_lib/providerAccess'
import { ProviderProfileValidationError } from '../../_lib/providerProfiles'
import {
  clearTokenCookieHeader,
  createTokenCookieHeader,
  jsonResponse,
  readStoredToken,
  validateMutationRequest,
  requestCookieConfig,
} from '../../_lib/tokenCookie'

type Env = OneDriveOAuthEnv & McpAgentAccessEnv

// Lives under /api/onedrive because the OneDrive refresh cookie is scoped there.
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const validationError = validateMutationRequest(
    request,
    oneDriveAllowedOrigins(env),
  )
  if (validationError) {
    return jsonResponse(
      { code: 'INVALID_REQUEST', message: validationError },
      403,
    )
  }

  if (!oneDriveAgentAccessEnabled(env)) {
    return jsonResponse(
      { code: 'NOT_CONFIGURED', message: 'Agent access to OneDrive is not available on this deployment.' },
      503,
    )
  }

  let input: ReturnType<typeof parseOneDriveEnableBody>
  try {
    input = parseOneDriveEnableBody(await request.json().catch(() => null))
  } catch (error) {
    const message =
      error instanceof ProviderProfileValidationError
        ? error.message
        : 'Invalid Agent access request.'
    return jsonResponse({ code: 'INVALID_REQUEST', message }, 400)
  }

  let setupCookie: { transactionId: string; browserToken: string } | null = null
  if (input.setupTransactionId) {
    setupCookie = await readMcpSetupCookie(request, env)
    if (!setupCookie || setupCookie.transactionId !== input.setupTransactionId) {
      return jsonResponse(
        { code: 'SETUP_EXPIRED', message: 'Agent access setup expired. Start again.' },
        401,
      )
    }
  }

  const providerCookie = requestCookieConfig(request, oneDriveCookieConfig(env))
  if (providerCookie instanceof Response) return providerCookie
  const refreshToken = await readStoredToken(request, providerCookie)
  if (!refreshToken) {
    return jsonResponse(
      { code: 'AUTH_REQUIRED', message: 'Connect OneDrive to sync.' },
      401,
      { 'Set-Cookie': clearTokenCookieHeader(request, providerCookie) },
    )
  }

  let token: Awaited<ReturnType<typeof refreshOneDriveAccessToken>>
  try {
    token = await refreshOneDriveAccessToken(refreshToken, env)
  } catch (error) {
    const publicError = toPublicOneDriveError(error)
    return jsonResponse(publicError, publicError.status, {
      ...(publicError.status === 401
        ? { 'Set-Cookie': clearTokenCookieHeader(request, providerCookie) }
        : {}),
    })
  }

  // Microsoft may rotate the refresh token. The browser keeps the replacement
  // even when the checks below fail, and Agent access stores its own copy. The
  // two are refreshed separately from then on.
  const nextRefreshToken = token.refresh_token ?? refreshToken
  const browserCookie = await createTokenCookieHeader(request, providerCookie, nextRefreshToken)
  try {
    // Another account may open the same shared folder. Without this check the
    // agent would act as someone other than the account Settings shows.
    const account = await fetchOneDriveAccount(token.access_token)
    if (account.accountId !== input.accountId) {
      throw new ProviderAccessError(
        409,
        'AUTH_RECONNECT',
        'OneDrive is signed in to a different account than this workspace uses. Reconnect OneDrive with this workspace\'s account.',
      )
    }
    const target = await verifyOneDriveDailyTarget(token.access_token, input.target.folder)
    const profileInput = {
      provider: 'onedrive' as const,
      providerAccountId: account.accountId,
      providerEmail: account.email,
      providerName: account.name,
      target,
      timeZone: input.timeZone,
      refreshToken: nextRefreshToken,
    }
    if (setupCookie && input.workspaceKey) {
      const staged = await mcpSetupTransactionRepository(env).stageTarget({
        transactionId: setupCookie.transactionId,
        browserToken: setupCookie.browserToken,
        workspaceKey: input.workspaceKey,
        input: profileInput,
      })
      return jsonResponse(
        { staged: true, target: staged },
        200,
        { 'Set-Cookie': browserCookie },
      )
    }
    const profile = await mcpProfileRepository(env).createOrUpdate(profileInput)
    return jsonResponse(
      { enabled: true, profile },
      200,
      setCookieHeaders(
        browserCookie,
        await createMcpProfileSessionCookie(request, env, profile.profileId),
      ),
    )
  } catch (error) {
    if (error instanceof McpSetupError) {
      return jsonResponse(
        { code: error.code, message: error.message },
        error.status,
        { 'Set-Cookie': browserCookie },
      )
    }
    if (error instanceof ProviderAccessError) {
      return jsonResponse(
        { code: error.code, message: error.message },
        error.status,
        { 'Set-Cookie': browserCookie },
      )
    }
    if (error instanceof ProviderProfileValidationError) {
      return jsonResponse(
        { code: 'INVALID_REQUEST', message: error.message },
        400,
        { 'Set-Cookie': browserCookie },
      )
    }
    return jsonResponse(
      {
        code: 'ENABLE_FAILED',
        message: 'OneDrive Agent access could not be enabled.',
      },
      500,
      { 'Set-Cookie': browserCookie },
    )
  }
}
