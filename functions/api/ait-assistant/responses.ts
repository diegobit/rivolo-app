import { aitAssistantConfig, ASSISTANT_REQUEST_MS, assistantError, readAssistantRequest,
  readAssistantSession, reserveAssistantRequest, type AitAssistantEnv } from '../../_lib/aitAssistant'
import { validateMutationRequest } from '../../_lib/tokenCookie'
import { describeAitAssistantModel, isValidAitModelId, supportsAitReasoningEffort } from '../../../src/lib/llm/aitAssistantModels'

export const onRequestPost: PagesFunction<AitAssistantEnv> = async (context) => {
  const { request, env } = context
  const config = aitAssistantConfig(request, env)
  if (!config) return assistantError(404, 'AIT Assistant is unavailable on this deployment.')
  if (validateMutationRequest(request, [])) return assistantError(403, 'Origin is not allowed.')
  const session = await readAssistantSession(request, config)
  if (!session) return assistantError(401, 'Connect OneDrive with your AIT work email.')
  const input = await readAssistantRequest(request).catch(() => null)
  if (!input) return assistantError(400, 'The request is invalid or too large. Try starting a new chat.')
  const modelId = input.model === undefined ? config.model : input.model
  if (!isValidAitModelId(modelId)) return assistantError(422, 'Enter a valid OpenAI model ID in Settings.')
  const model = describeAitAssistantModel(modelId)
  const effort = input.reasoningEffort
  if (effort !== undefined && !supportsAitReasoningEffort(model, effort)) {
    return assistantError(422, 'That thinking level is unavailable for the selected AIT Assistant model.')
  }
  const release = await reserveAssistantRequest(config.db, session.id).catch((error: unknown) => {
    console.error('AIT Assistant could not reserve quota', error)
  })
  if (release === undefined) return assistantError(503, 'AIT Assistant is temporarily unavailable.')
  if (!release) return assistantError(429, 'AIT Assistant is busy or has reached its daily limit.')
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(ASSISTANT_REQUEST_MS)])
  try {
    const upstream = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', signal,
      headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model.id, input: input.input, stream: input.stream, store: false, max_output_tokens: 2048,
        ...(effort === undefined ? {} : { reasoning: { effort } }),
        ...(input.search ? { tools: [{ type: 'web_search' }], max_tool_calls: 2, include: ['web_search_call.action.sources'] } : {}),
      }),
    })
    if (!upstream.ok || !upstream.body) {
      const error = [400, 403, 404].includes(upstream.status)
        ? await upstream.json().catch(() => null) as { error?: { code?: string; param?: string } } | null
        : null
      if (!upstream.bodyUsed) await upstream.body?.cancel()
      await release().catch(() => undefined)
      if (upstream.status === 404 || error?.error?.code === 'model_not_found' ||
          error?.error?.code === 'unsupported_model' || error?.error?.param === 'model') {
        return assistantError(404, 'The selected model is unavailable to AIT’s OpenAI project.')
      }
      return assistantError(upstream.status === 429 ? 429 : 502, 'The configured OpenAI service could not complete the request.')
    }
    const { readable, writable } = new TransformStream()
    context.waitUntil(upstream.body.pipeTo(writable, { signal }).catch(() => undefined)
      .then(() => release()).catch(() => undefined))
    return new Response(readable, { headers: {
      'Cache-Control': 'no-store', 'Content-Type': input.stream ? 'text/event-stream' : 'application/json',
    } })
  } catch {
    await release().catch(() => undefined)
    return assistantError(signal.aborted ? 408 : 502, 'AIT Assistant could not complete the request.')
  }
}
