import {
  createMcpSetupCookie,
  mcpAllowedOrigins,
  mcpSetupTransactionRepository,
  type McpAgentAccessEnv,
} from '../../../_lib/mcpAgentAccess'
import { McpSetupError } from '../../../_lib/mcpConnections'
import { jsonResponse, validateMutationRequest } from '../../../_lib/tokenCookie'

export const onRequestPost: PagesFunction<McpAgentAccessEnv> = async ({
  request,
  env,
}) => {
  const validationError = validateMutationRequest(request, mcpAllowedOrigins(env))
  if (validationError) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: validationError }, 403)
  }

  try {
    const body = (await request.json().catch(() => null)) as { workspaces?: unknown } | null
    const started = await mcpSetupTransactionRepository(env).start(body?.workspaces)
    return jsonResponse(
      {
        transactionId: started.transactionId,
        workspaces: started.workspaces,
        expiresAt: started.expiresAt,
      },
      200,
      {
        'Set-Cookie': await createMcpSetupCookie(
          request,
          env,
          started.transactionId,
          started.browserToken,
        ),
      },
    )
  } catch (error) {
    if (error instanceof McpSetupError) {
      return jsonResponse({ code: error.code, message: error.message }, error.status)
    }
    return jsonResponse(
      { code: 'SETUP_START_FAILED', message: 'Agent access setup could not be started.' },
      500,
    )
  }
}
