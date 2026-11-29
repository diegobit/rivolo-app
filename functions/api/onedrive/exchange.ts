import {
  oneDriveAllowedOrigins,
  oneDriveCookieConfig,
  exchangeOneDriveCode,
  toPublicOneDriveError,
  type OneDriveOAuthEnv,
} from '../../_lib/oneDriveOAuth'
import {
  clearTokenCookieHeader,
  cookieConfigForSlot,
  createTokenCookieHeader,
  isConnectionSlot,
  jsonResponse,
  validateMutationRequest,
  requestCookieConfig,
} from '../../_lib/tokenCookie'

export const onRequestPost: PagesFunction<OneDriveOAuthEnv> = async ({ request, env }) => {
  const validationError = validateMutationRequest(request, oneDriveAllowedOrigins(env))
  if (validationError) return jsonResponse({ code: 'INVALID_REQUEST', message: validationError }, 403)

  const body = (await request.json().catch(() => null)) as
    | { code?: unknown; codeVerifier?: unknown; alsoConnect?: unknown }
    | null
  if (typeof body?.code !== 'string' || !body.code) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: 'Missing OneDrive authorization code.' }, 400)
  }
  if (typeof body?.codeVerifier !== 'string' || !body.codeVerifier) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: 'Missing OneDrive code verifier.' }, 400)
  }

  // First-run setup connects a second workspace with the same sign-in. Each
  // slot then refreshes on its own.
  const alsoConnect = body.alsoConnect ?? []
  if (!Array.isArray(alsoConnect) || alsoConnect.length > 2 || !alsoConnect.every(isConnectionSlot)) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: 'Invalid sync connection.' }, 400)
  }

  const redirectUri = `${new URL(request.url).origin}/auth/onedrive/callback`
  const config = requestCookieConfig(request, oneDriveCookieConfig(env))
  if (config instanceof Response) return config
  const slotConfigs = [config, ...alsoConnect.map((slot) => cookieConfigForSlot(oneDriveCookieConfig(env), slot))]
    .filter((candidate, index, all) => all.findIndex((other) => other.name === candidate.name) === index)
  try {
    const token = await exchangeOneDriveCode(body.code, body.codeVerifier, redirectUri, env)
    if (!token.refresh_token) {
      return jsonResponse(
        { code: 'CONSENT_REQUIRED', message: 'OneDrive must grant offline access. Try connecting again.' },
        409,
      )
    }
    return jsonResponse(
      {
        accessToken: token.access_token,
        expiresAt: Date.now() + token.expires_in * 1000,
      },
      200,
      await Promise.all(slotConfigs.map(async (slotConfig): Promise<[string, string]> =>
        ['Set-Cookie', await createTokenCookieHeader(request, slotConfig, token.refresh_token!)])),
    )
  } catch (error) {
    const publicError = toPublicOneDriveError(error)
    return jsonResponse(publicError, publicError.status, {
      ...(publicError.status === 401 ? { 'Set-Cookie': clearTokenCookieHeader(request, config) } : {}),
    })
  }
}
