import {
  oneDriveAllowedOrigins,
  oneDriveCookieConfig,
  refreshOneDriveAccessToken,
  toPublicOneDriveError,
  type OneDriveOAuthEnv,
} from '../../_lib/oneDriveOAuth'
import {
  clearTokenCookieHeader,
  createTokenCookieHeader,
  jsonResponse,
  readStoredToken,
  validateMutationRequest,
  requestCookieConfig,
} from '../../_lib/tokenCookie'
import { authorizeAitAssistant, type AitAssistantEnv } from '../../_lib/aitAssistant'

export const onRequestPost: PagesFunction<OneDriveOAuthEnv & AitAssistantEnv> = async ({ request, env }) => {
  const validationError = validateMutationRequest(request, oneDriveAllowedOrigins(env))
  if (validationError) return jsonResponse({ code: 'INVALID_REQUEST', message: validationError }, 403)

  const config = requestCookieConfig(request, oneDriveCookieConfig(env))
  if (config instanceof Response) return config
  const refreshToken = await readStoredToken(request, config)
  if (!refreshToken) {
    return jsonResponse({ code: 'AUTH_REQUIRED', message: 'Connect OneDrive to sync.' }, 401, {
      'Set-Cookie': clearTokenCookieHeader(request, config),
    })
  }

  try {
    const token = await refreshOneDriveAccessToken(refreshToken, env)
    // Microsoft rotates refresh tokens. Persist the replacement in the encrypted cookie.
    const nextRefreshToken = token.refresh_token ?? refreshToken
    const headers = new Headers()
    headers.append('Set-Cookie', await createTokenCookieHeader(request, config, nextRefreshToken))
    // Managed AI is optional. Its membership check must not interrupt sync.
    const assistant = await authorizeAitAssistant(request, env, token.access_token).catch(() => null)
    if (assistant) headers.append('Set-Cookie', assistant)
    return jsonResponse(
      {
        accessToken: token.access_token,
        expiresAt: Date.now() + token.expires_in * 1000,
      },
      200,
      headers,
    )
  } catch (error) {
    const publicError = toPublicOneDriveError(error)
    return jsonResponse(publicError, publicError.status, {
      ...(publicError.status === 401 ? { 'Set-Cookie': clearTokenCookieHeader(request, config) } : {}),
    })
  }
}
