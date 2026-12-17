import {
  clearMcpSetupCookie,
  createMcpConnectionSessionCookie,
  mcpAllowedOrigins,
  mcpSetupTransactionRepository,
  readMcpSession,
  readMcpSetupCookie,
  setCookieHeaders,
  type McpAgentAccessEnv,
} from '../../../_lib/mcpAgentAccess'
import { McpSetupError } from '../../../_lib/mcpConnections'
import { oneDriveAgentAccessEnabled, type OneDriveOAuthEnv } from '../../../_lib/oneDriveOAuth'
import { ProviderProfileValidationError } from '../../../_lib/providerProfiles'
import { jsonResponse, validateMutationRequest } from '../../../_lib/tokenCookie'

type Env = McpAgentAccessEnv & Pick<OneDriveOAuthEnv, 'ONEDRIVE_AGENT_ACCESS'>

export const onRequestPost: PagesFunction<Env> = async ({
  request,
  env,
}) => {
  const validationError = validateMutationRequest(request, mcpAllowedOrigins(env))
  if (validationError) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: validationError }, 403)
  }

  const body = (await request.json().catch(() => null)) as { transactionId?: unknown } | null
  const setupCookie = await readMcpSetupCookie(request, env)
  if (
    !setupCookie ||
    (typeof body?.transactionId === 'string' && body.transactionId !== setupCookie.transactionId)
  ) {
    return jsonResponse(
      { code: 'SETUP_EXPIRED', message: 'Agent access setup expired. Start again.' },
      401,
      { 'Set-Cookie': clearMcpSetupCookie(request, env) },
    )
  }

  try {
    const existingSession = await readMcpSession(request, env)
    const existingConnectionId =
      existingSession?.kind === 'connection' ? existingSession.connectionId : null
    const existingProfileId =
      existingSession?.kind === 'profile' ? existingSession.profileId : null
    const { connection } = await mcpSetupTransactionRepository(env).commit({
      transactionId: setupCookie.transactionId,
      browserToken: setupCookie.browserToken,
      existingConnectionId,
      existingProfileId,
      allowOneDrive: oneDriveAgentAccessEnabled(env),
    })
    return jsonResponse(
      {
        enabled: true,
        mode: 'connection',
        connectionId: connection.connectionId,
        members: connection.members,
        ...(connection.members.length === 1 ? { profile: connection.members[0].profile } : {}),
      },
      200,
      setCookieHeaders(
        await createMcpConnectionSessionCookie(request, env, connection.connectionId),
        clearMcpSetupCookie(request, env),
      ),
    )
  } catch (error) {
    if (error instanceof McpSetupError) {
      return jsonResponse(
        { code: error.code, message: error.message },
        error.status,
        error.status === 401
          ? { 'Set-Cookie': clearMcpSetupCookie(request, env) }
          : {},
      )
    }
    if (error instanceof ProviderProfileValidationError) {
      return jsonResponse({ code: 'INVALID_REQUEST', message: error.message }, 400)
    }
    return jsonResponse(
      { code: 'SETUP_COMMIT_FAILED', message: 'Agent access setup could not be completed.' },
      500,
    )
  }
}
