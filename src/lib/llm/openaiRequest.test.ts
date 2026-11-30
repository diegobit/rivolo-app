import { afterEach, expect, it, vi } from 'vitest'
import { chat } from './index'

afterEach(() => vi.unstubAllGlobals())

it.each([
  ['gpt-6.1-terra', 'low', false],
  ['gpt-6.1-terra', 'default', false],
  ['gpt-6.2-sol', 'low', false],
  ['gpt-6.2-sol', 'default', false],
  ['gpt-5.4-mini', 'low', false],
  ['gpt-4.1', 'default', true],
] as const)('sends a valid %s Responses request with %s effort', async (model, effort, supportsTemperature) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body))
    if (!supportsTemperature && 'temperature' in body) {
      return Response.json({
        error: {
          message: "Unsupported parameter: 'temperature' is not supported with this model.",
          type: 'invalid_request_error',
          param: 'temperature',
          code: 'unsupported_parameter',
        },
      }, { status: 400 })
    }
    return Response.json({
      id: 'resp_test', created_at: 1_790_000_000, model,
      output: [{
        type: 'message', id: 'msg_test', role: 'assistant',
        content: [{ type: 'output_text', text: 'Hello', annotations: [] }],
      }],
      usage: { input_tokens: 8, output_tokens: 2 },
    })
  })
  vi.stubGlobal('fetch', fetch)

  await expect(chat({
    config: { provider: 'openai', model, apiKey: 'test-key', reasoning: { effort } },
    messages: [{ role: 'user', content: 'Say hello' }],
    allowWebSearch: true,
    temperature: 0,
  })).resolves.toMatchObject({ text: 'Hello' })

  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, request] = fetch.mock.calls[0]
  expect(url).toBe('https://api.openai.com/v1/responses')
  const body = JSON.parse(String(request?.body))
  expect(body).toMatchObject({ model, tools: [{ type: 'web_search' }] })
  if (supportsTemperature) expect(body.temperature).toBe(0)
  else expect(body).not.toHaveProperty('temperature')
  if (effort === 'low') expect(body.reasoning).toEqual({ effort: 'low' })
  else expect(body).not.toHaveProperty('reasoning')
})
