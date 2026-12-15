import {
  clearMcpProfileSessionCookie,
  mcpAllowedOrigins,
  mcpConnectionRepository,
  mcpProfileRepository,
  readActiveMcpSession,
  type McpAgentAccessEnv,
} from '../../_lib/mcpAgentAccess'
import { isWorkspaceKey } from '../../_lib/mcpConnections'
import { ProviderProfileValidationError } from '../../_lib/providerProfiles'
import { jsonResponse, validateMutationRequest } from '../../_lib/tokenCookie'

const unauthorizedResponse = (request: Request, env: McpAgentAccessEnv) =>
  jsonResponse(
    { code: 'AUTH_REQUIRED', message: 'Agent access is not enabled.' },
    401,
    { 'Set-Cookie': clearMcpProfileSessionCookie(request, env) },
  )

export const onRequestPost: PagesFunction<McpAgentAccessEnv> = async ({
  request,
  env,
}) => {
  const validationError = validateMutationRequest(
    request,
    mcpAllowedOrigins(env),
  )
  if (validationError) {
    return jsonResponse(
      { code: 'INVALID_REQUEST', message: validationError },
      403,
    )
  }

  const body = (await request.json().catch(() => null)) as { workspaceKey?: unknown } | null
  if (body?.workspaceKey !== undefined && !isWorkspaceKey(body.workspaceKey)) {
    return jsonResponse(
      { code: 'INVALID_REQUEST', message: 'Invalid workspace key.' },
      400,
    )
  }
  const workspaceKey = body?.workspaceKey

  try {
    const session = await readActiveMcpSession(request, env)
    if (!session) return unauthorizedResponse(request, env)

    if (session.kind === 'connection') {
      const connections = mcpConnectionRepository(env)
      if (workspaceKey) {
        const { removed, remaining } = await connections.revokeMember(
          session.connection.connectionId,
          workspaceKey,
        )
        if (!removed) {
          return jsonResponse(
            { code: 'MEMBER_NOT_FOUND', message: 'That notebook is not enabled for Agent access.' },
            404,
          )
        }
        if (!remaining) {
          return jsonResponse(
            { ok: true, enabled: false },
            200,
            { 'Set-Cookie': clearMcpProfileSessionCookie(request, env) },
          )
        }
        return jsonResponse({
          ok: true,
          enabled: true,
          mode: 'connection',
          connectionId: remaining.connectionId,
          members: remaining.members,
          ...(remaining.members.length === 1 ? { profile: remaining.members[0].profile } : {}),
        })
      }

      await connections.revokeConnection(session.connection.connectionId)
      return jsonResponse(
        { ok: true, enabled: false },
        200,
        { 'Set-Cookie': clearMcpProfileSessionCookie(request, env) },
      )
    }

    await mcpProfileRepository(env).revoke(session.profileId)
    return jsonResponse(
      { ok: true, enabled: false },
      200,
      { 'Set-Cookie': clearMcpProfileSessionCookie(request, env) },
    )
  } catch (error) {
    if (error instanceof ProviderProfileValidationError) {
      return unauthorizedResponse(request, env)
    }
    return jsonResponse(
      { code: 'DISABLE_FAILED', message: 'Agent access could not be disabled.' },
      500,
    )
  }
}
