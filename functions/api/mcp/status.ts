import {
  clearMcpProfileSessionCookie,
  readActiveMcpSession,
  type McpAgentAccessEnv,
} from '../../_lib/mcpAgentAccess'
import { ProviderProfileValidationError } from '../../_lib/providerProfiles'
import { jsonResponse } from '../../_lib/tokenCookie'

const disabledResponse = (request: Request, env: McpAgentAccessEnv) =>
  jsonResponse(
    { enabled: false },
    200,
    { 'Set-Cookie': clearMcpProfileSessionCookie(request, env) },
  )

export const onRequestGet: PagesFunction<McpAgentAccessEnv> = async ({
  request,
  env,
}) => {
  try {
    const session = await readActiveMcpSession(request, env)
    if (!session) return disabledResponse(request, env)
    if (session.kind === 'connection') {
      const { connection } = session
      return jsonResponse({
        enabled: true,
        mode: 'connection',
        connectionId: connection.connectionId,
        members: connection.members,
        ...(connection.members.length === 1 ? { profile: connection.members[0].profile } : {}),
      })
    }
    return jsonResponse({ enabled: true, mode: 'profile', profile: session.profile })
  } catch (error) {
    if (error instanceof ProviderProfileValidationError) {
      return disabledResponse(request, env)
    }
    return jsonResponse(
      { code: 'STATUS_FAILED', message: 'Agent access status could not be loaded.' },
      500,
    )
  }
}
