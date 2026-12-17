import { refreshDropboxAccessToken, type DropboxOAuthEnv } from '../../_lib/dropboxOAuth'
import { refreshGoogleAccessToken, type GoogleOAuthEnv } from '../../_lib/googleOAuth'
import {
  mcpAllowedOrigins,
  mcpConnectionRepository,
  mcpProfileRepository,
  readActiveMcpSession,
  type McpAgentAccessEnv,
} from '../../_lib/mcpAgentAccess'
import { isWorkspaceKey } from '../../_lib/mcpConnections'
import { jsonResponse, validateMutationRequest } from '../../_lib/tokenCookie'
import { ProviderAccessError, verifyDropboxDailyTarget, verifyGoogleDailyTarget } from '../../_lib/providerAccess'

type Env = DropboxOAuthEnv & GoogleOAuthEnv & McpAgentAccessEnv

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const invalid = validateMutationRequest(request, mcpAllowedOrigins(env))
  if (invalid) return jsonResponse({ message: invalid }, 403)
  const body = (await request.json().catch(() => null)) as {
    provider?: unknown
    folder?: unknown
    workspaceKey?: unknown
  } | null
  const folder = body?.folder
  if (typeof folder !== 'string' || folder.length > 512 || !/^(?:id:)?[A-Za-z0-9_-]+$/.test(folder)) {
    return jsonResponse({ message: 'A daily notebook folder is required.' }, 400)
  }
  if (body?.workspaceKey !== undefined && !isWorkspaceKey(body.workspaceKey)) {
    return jsonResponse({ message: 'Invalid workspace key.' }, 400)
  }
  try {
    const session = await readActiveMcpSession(request, env)
    if (!session) return jsonResponse({ message: 'Agent access is not enabled for this provider.' }, 403)

    let profile = session.kind === 'profile' ? session.profile : null
    if (session.kind === 'connection') {
      if (body?.workspaceKey) {
        const matched = session.connection.members.find(
          (member) => member.workspaceKey === body.workspaceKey,
        )
        profile = matched?.profile ?? null
      } else {
        const matched = session.connection.members.filter((member) => member.profile.provider === body?.provider)
        if (matched.length > 1) {
          return jsonResponse({ message: 'Specify which notebook should move to daily sync.' }, 400)
        }
        profile = matched[0]?.profile ?? null
      }
    }

    if (!profile || profile.revokedAt || profile.provider !== body?.provider) {
      return jsonResponse({ message: 'Agent access is not enabled for this provider.' }, 403)
    }
    const respondWithUpdated = async (updatedProfile: typeof profile) => {
      if (session.kind === 'connection') {
        const updatedConnection = await mcpConnectionRepository(env).getActive(session.connection.connectionId)
        if (updatedConnection) {
          return jsonResponse({
            enabled: true,
            mode: 'connection',
            connectionId: updatedConnection.connectionId,
            members: updatedConnection.members,
            profile: updatedProfile,
          })
        }
      }
      return jsonResponse({ enabled: true, mode: 'profile', profile: updatedProfile })
    }

    // A OneDrive profile is created on its daily folder and never moves.
    if (profile.provider === 'onedrive') {
      return jsonResponse({ message: 'Agent access is not enabled for this provider.' }, 403)
    }
    if (profile.dailyFolderId === folder) return respondWithUpdated(profile)
    const repository = mcpProfileRepository(env)
    const refreshToken = await repository.decryptCredential(profile.profileId)
    if (!refreshToken) return jsonResponse({ message: 'Agent access is not connected.' }, 401)
    if (profile.provider === 'dropbox') {
      const token = await refreshDropboxAccessToken(refreshToken, env)
      await verifyDropboxDailyTarget(token.access_token, folder, profile.target.path)
    } else {
      const token = await refreshGoogleAccessToken(refreshToken, env)
      await verifyGoogleDailyTarget(token.access_token, folder, profile.target)
    }
    if (!(await repository.setDailyFolder(profile, folder))) {
      return jsonResponse({ message: 'Agent access was changed in another session. Refresh its settings before retrying.' }, 409)
    }
    return respondWithUpdated({ ...profile, dailyFolderId: folder })
  } catch (error) {
    if (error instanceof ProviderAccessError) return jsonResponse({ message: error.message }, error.status)
    return jsonResponse({ message: 'Could not move Agent access to the daily notebook. Retry from sync settings.' }, 503)
  }
}
