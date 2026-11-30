import { createTokenCookieHeader, jsonResponse, readStoredToken, type CookieConfig } from './tokenCookie'
import { fetchOneDriveAccount } from './providerAccess'
import { DEFAULT_AIT_ASSISTANT_MODEL, describeAitAssistantModel } from '../../src/lib/llm/aitAssistantModels'

export type AitAssistantEnv = {
  AIT_OPENAI_API_KEY?: string
  AIT_OPENAI_MODEL?: string
  AIT_OPENAI_MODELS?: string
  AIT_ASSISTANT_ORIGINS?: string
  AIT_ASSISTANT_EMAIL_DOMAIN?: string
  ONEDRIVE_TOKEN_ENCRYPTION_KEY?: string
  MCP_DB?: D1Database
}

const split = (value: string | undefined) => (value ?? '').split(',').map((item) => item.trim()).filter(Boolean)
const ASSISTANT_SESSION_SECONDS = 15 * 60

export const aitAssistantConfig = (request: Request, env: AitAssistantEnv) => {
  const { origin, protocol } = new URL(request.url)
  const key = env.AIT_OPENAI_API_KEY?.trim()
  const encryptionKey = env.ONEDRIVE_TOKEN_ENCRYPTION_KEY
  const domain = env.AIT_ASSISTANT_EMAIL_DOMAIN?.trim().toLowerCase()
  if ((!key || !encryptionKey || !env.MCP_DB || !domain) ||
      !split(env.AIT_ASSISTANT_ORIGINS).includes(origin) ||
      (protocol !== 'https:' && new URL(origin).hostname !== 'localhost')) return null
  const cookie: CookieConfig = {
    name: 'rivolo_ait_assistant', path: '/api/ait-assistant',
    secret: `${encryptionKey}\nait-assistant-session-v2`, maxAgeSeconds: ASSISTANT_SESSION_SECONDS,
  }
  const model = env.AIT_OPENAI_MODEL?.trim() || DEFAULT_AIT_ASSISTANT_MODEL
  const models = [...new Set([model, ...split(env.AIT_OPENAI_MODELS)])].map(describeAitAssistantModel)
  return { key, model, models, domain, cookie, db: env.MCP_DB, origin }
}

type Config = NonNullable<ReturnType<typeof aitAssistantConfig>>
type Session = { id: string; expiresAt: number; origin: string; domain: string }

export const authorizeAitAssistant = async (request: Request, env: AitAssistantEnv, accessToken: string) => {
  const config = aitAssistantConfig(request, env)
  if (!config) return null
  const signal = AbortSignal.timeout(4_000)
  const { accountId, email } = await fetchOneDriveAccount(accessToken, signal)
  if (email?.split('@')[1]?.toLowerCase() !== config.domain) return null

  // Graph supplies the email and identifies the domains verified in the
  // tenant for this same access token. A matching mail field alone is mutable.
  const organization = await fetch('https://graph.microsoft.com/v1.0/organization?$select=verifiedDomains', {
    headers: { Authorization: `Bearer ${accessToken}` }, signal,
  })
  if (!organization.ok) return null
  const { value } = await organization.json() as { value?: { verifiedDomains?: { name?: string }[] }[] }
  const verified = value?.some((entry) => entry.verifiedDomains?.some((domain) => domain.name?.toLowerCase() === config.domain))
  if (!verified) return null
  const expiresAt = Date.now() + ASSISTANT_SESSION_SECONDS * 1000
  return createTokenCookieHeader(request, config.cookie, JSON.stringify({ id: accountId, expiresAt, origin: config.origin, domain: config.domain }))
}

export const assistantError = (status: number, message: string) =>
  jsonResponse({ error: { message, type: 'ait_assistant_error' } }, status)

export const readAssistantSession = async (request: Request, config: Config): Promise<Session | null> => {
  const sealed = await readStoredToken(request, config.cookie)
  if (!sealed) return null
  try {
    const session = JSON.parse(sealed) as Partial<Session>
    if (typeof session.id !== 'string' || typeof session.expiresAt !== 'number' ||
        session.expiresAt <= Date.now() || session.origin !== config.origin || session.domain !== config.domain) return null
    return { id: session.id, expiresAt: session.expiresAt, origin: config.origin, domain: config.domain }
  } catch {
    return null
  }
}

const MAX_BODY_BYTES = 192 * 1024
const roles = new Set(['developer', 'system', 'user', 'assistant'])

export const readAssistantRequest = async (request: Request) => {
  if (!request.body || Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return null
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let length = 0
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.byteLength
    if (length > MAX_BODY_BYTES) {
      await reader.cancel()
      return null
    }
    text += decoder.decode(value, { stream: true })
  }
  const payload = JSON.parse(text + decoder.decode())
  if (!Array.isArray(payload?.input) || !payload.input.length || payload.input.length > 64) return null
  const input: { role: string; content: string }[] = []
  for (const message of payload.input) {
    if (!roles.has(message?.role)) return null
    if (typeof message.content === 'string') {
      input.push({ role: message.role, content: message.content })
      continue
    }
    if (!Array.isArray(message.content) || !message.content.length) return null
    const parts: string[] = []
    for (const part of message.content) {
      if ((part?.type !== 'input_text' && part?.type !== 'output_text') || typeof part.text !== 'string') return null
      parts.push(part.text)
    }
    input.push({ role: message.role, content: parts.join('\n') })
  }
  return {
    input,
    model: payload.model as unknown,
    reasoningEffort: payload.reasoning?.effort as unknown,
    stream: payload.stream === true,
    search: Array.isArray(payload.tools) && payload.tools.some((tool: { type?: string } | null) => tool?.type === 'web_search'),
  }
}

export const ASSISTANT_REQUEST_MS = 60_000
const USER_DAILY_LIMIT = 50
const DEPLOYMENT_DAILY_LIMIT = 500

export const reserveAssistantRequest = async (db: D1Database, account: string) => {
  const now = Date.now()
  const day = new Date(now).toISOString().slice(0, 10)
  const lease = crypto.randomUUID()
  const result = await db.prepare(`
    INSERT INTO ait_assistant_usage (day, account_id, requests, lease, lease_until)
    SELECT ?, ?, 1, ?, ?
    WHERE (SELECT COALESCE(SUM(requests), 0) FROM ait_assistant_usage WHERE day = ?) < ?
      AND NOT EXISTS (SELECT 1 FROM ait_assistant_usage WHERE account_id = ? AND lease_until > ?)
    ON CONFLICT(day, account_id) DO UPDATE SET
      requests = requests + 1, lease = excluded.lease, lease_until = excluded.lease_until
    WHERE requests < ?
  `).bind(day, account, lease, now + ASSISTANT_REQUEST_MS + 5_000, day, DEPLOYMENT_DAILY_LIMIT,
    account, now, USER_DAILY_LIMIT).run()
  if (!result.meta.changes) return null
  return () => db.prepare(`
    UPDATE ait_assistant_usage SET lease = NULL, lease_until = 0
    WHERE day = ? AND account_id = ? AND lease = ?
  `).bind(day, account, lease).run()
}
