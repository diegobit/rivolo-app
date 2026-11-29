import {
  exchangeGoogleCode,
  googleAllowedOrigins,
  refreshGoogleAccessToken,
  googleCookieConfig,
  toPublicOAuthError,
  type GoogleOAuthEnv,
} from '../../_lib/googleOAuth'
import {
  clearTokenCookieHeader,
  createTokenCookieHeader,
  jsonResponse,
  readStoredToken,
  validateMutationRequest,
  requestCookieConfig,
} from '../../_lib/tokenCookie'
import { fetchGoogleDriveAccount } from '../../_lib/providerAccess'

// Google omits the refresh token when the account already granted access. The
// stored one is reused only when it belongs to the account that just signed
// in; otherwise the access token and the stored grant would name two accounts.
const storedGrantForSameAccount = async (stored: string, accessToken: string, env: GoogleOAuthEnv) => {
  try {
    const refreshed = await refreshGoogleAccessToken(stored, env)
    const [signedIn, storedAccount] = await Promise.all([
      fetchGoogleDriveAccount(accessToken),
      fetchGoogleDriveAccount(refreshed.access_token),
    ])
    return signedIn.accountId === storedAccount.accountId
  } catch {
    return false
  }
}

export const onRequestPost: PagesFunction<GoogleOAuthEnv> = async ({ request, env }) => {
  const validationError = validateMutationRequest(request, googleAllowedOrigins(env))
  if (validationError) return jsonResponse({ code: 'INVALID_REQUEST', message: validationError }, 403)

  const body = (await request.json().catch(() => null)) as { code?: unknown } | null
  if (typeof body?.code !== 'string' || !body.code) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: 'Missing Google authorization code.' }, 400)
  }

  const config = requestCookieConfig(request, googleCookieConfig(env))
  if (config instanceof Response) return config
  try {
    const token = await exchangeGoogleCode(body.code, new URL(request.url).origin, env)
    const stored = token.refresh_token ? null : await readStoredToken(request, config)
    const refreshToken = token.refresh_token ??
      (stored && await storedGrantForSameAccount(stored, token.access_token, env) ? stored : null)
    if (!refreshToken) {
      return jsonResponse(
        { code: 'CONSENT_REQUIRED', message: 'Google must grant offline access. Try connecting again.' },
        409,
      )
    }
    return jsonResponse(
      {
        accessToken: token.access_token,
        expiresAt: Date.now() + token.expires_in * 1000,
      },
      200,
      { 'Set-Cookie': await createTokenCookieHeader(request, config, refreshToken) },
    )
  } catch (error) {
    const publicError = toPublicOAuthError(error)
    return jsonResponse(publicError, publicError.status, {
      ...(publicError.status === 401
        ? { 'Set-Cookie': clearTokenCookieHeader(request, config) }
        : {}),
    })
  }
}
