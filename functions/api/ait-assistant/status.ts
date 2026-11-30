import { aitAssistantConfig, readAssistantSession, type AitAssistantEnv } from '../../_lib/aitAssistant'
import { jsonResponse } from '../../_lib/tokenCookie'

export const onRequestGet: PagesFunction<AitAssistantEnv> = async ({ request, env }) => {
  const config = aitAssistantConfig(request, env)
  if (!config) return jsonResponse({ model: null, models: [], expiresAt: null })
  const session = await readAssistantSession(request, config)
  return jsonResponse({ model: config.model, models: config.models, expiresAt: session?.expiresAt ?? null })
}
