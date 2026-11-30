// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { onRequestPost as refresh } from '../../functions/api/onedrive/token'
import { onRequestPost as respond } from '../../functions/api/ait-assistant/responses'
import { onRequestGet as status } from '../../functions/api/ait-assistant/status'
import { oneDriveCookieConfig } from '../../functions/_lib/oneDriveOAuth'
import { createTokenCookieHeader } from '../../functions/_lib/tokenCookie'
import { reserveAssistantRequest } from '../../functions/_lib/aitAssistant'
import { SqliteD1, closeTestDatabases } from './helpers/d1'

const origin = 'https://rivolo.aitlab.test'
const key = 'fixture-cloudflare-key'
const account = 'approved-microsoft-account'
const domain = 'aitechnologies.it'
const environment = (db = new SqliteD1()) => ({
  MCP_DB: db, AIT_OPENAI_API_KEY: key, AIT_OPENAI_MODEL: 'gpt-6.1-terra',
  AIT_ASSISTANT_ORIGINS: origin, AIT_ASSISTANT_EMAIL_DOMAIN: domain, ONEDRIVE_TOKEN_ENCRYPTION_KEY: 'test-encryption-key',
  ONEDRIVE_CLIENT_ID: 'fixture-client', ONEDRIVE_CLIENT_SECRET: 'fixture-client-secret',
})
const request = (path: string, { cookie = '', token = '', body, from = origin, host = origin }:
  { cookie?: string; token?: string; body?: object; from?: string; host?: string } = {}) =>
  new Request(`${host}/api/${path}`, { method: 'POST', headers: {
    Origin: from, 'X-Requested-With': 'XmlHttpRequest', Cookie: cookie,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }, body: body && JSON.stringify(body) })

const talk = { input: [{ role: 'developer', content: 'Be brief.' }, { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }] }
const attach = (request: Request, env: ReturnType<typeof environment>, promises: Promise<unknown>[] = []) =>
  ({ request, env, waitUntil: (promise: Promise<unknown>) => promises.push(promise) }) as never
const refreshFixture = async (env: ReturnType<typeof environment>, grant: string) => {
  const cookie = (await createTokenCookieHeader(request('onedrive/token'), oneDriveCookieConfig(env), grant)).split(';')[0]
  return await refresh(attach(request('onedrive/token', { cookie }), env)) as Response
}
const microsoftToken = (init: RequestInit | undefined) => {
  const grant = new URLSearchParams(String(init?.body)).get('refresh_token')
  return Response.json({ access_token: grant, refresh_token: grant, expires_in: 3600 })
}
const makeSession = async (env: ReturnType<typeof environment>, grant = 'verified-graph-token') => {
  const response = await refreshFixture(env, grant)
  expect(response.status).toBe(200)
  const header = response.headers.getSetCookie().find(value => value.startsWith('rivolo_ait_assistant='))!
  expect(header).toContain('Path=/api/ait-assistant; HttpOnly; SameSite=Strict; Secure')
  expect(await response.text()).not.toContain(key)
  return header.split(';')[0]
}

afterEach(() => { vi.unstubAllGlobals(); closeTestDatabases() })

it('gives sessions to company email addresses in a tenant that verified the domain', async () => {
  const env = environment()
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return microsoftToken(init)
    const graph = new URL(url)
    const token = new Headers(init?.headers).get('Authorization')?.slice('Bearer '.length)
    expect(graph.origin).toBe('https://graph.microsoft.com')
    if (graph.pathname === '/v1.0/organization') {
      expect(graph.searchParams.get('$select')).toBe('verifiedDomains')
      if (token === 'denied-organization-token') return Response.json({}, { status: 403 })
      return Response.json({ value: [{ verifiedDomains: [{ name: token === 'unverified-domain-token' ? 'other.example' : domain }] }] })
    }
    expect(graph.pathname).toBe('/v1.0/me')
    return Response.json({
      id: token === 'verified-graph-token' ? account : 'another-account',
      mail: token === 'outside-email-token' ? `same-name@${domain}.example` : 'Same-Name@AITechnologies.it',
    })
  })
  vi.stubGlobal('fetch', fetch)
  expect((await refresh(attach(request('onedrive/token', { token: 'verified-graph-token' }), env)) as Response).status).toBe(401)
  for (const grant of ['outside-email-token', 'unverified-domain-token', 'denied-organization-token']) {
    const rejected = await refreshFixture(env, grant)
    expect(rejected.status).toBe(200)
    expect(rejected.headers.getSetCookie().some(value => value.startsWith('rivolo_ait_assistant='))).toBe(false)
  }
  const cookie = await makeSession(env)
  await makeSession(env, 'another-company-user-token')
  const ready = await status(attach(new Request(`${origin}/api/ait-assistant/status`, { headers: { Cookie: cookie } }), env)) as Response
  expect(await ready.json()).toMatchObject({
    model: 'gpt-6.1-terra',
    models: [{ id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' }, { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }],
    expiresAt: expect.any(Number),
  })
  const revoked = await respond(attach(request('ait-assistant/responses', { cookie, body: talk }), {
    ...env, AIT_ASSISTANT_EMAIL_DOMAIN: 'different-company.example',
  })) as Response
  expect(revoked.status).toBe(401)
  expect(fetch.mock.calls.filter(([url]) => url.includes('/v1.0/organization'))).toHaveLength(4)
})

it('forwards custom model IDs and supported thinking with server-owned credentials and limits', async () => {
  const env = environment()
  let upstreamBody: unknown
  let upstreamCalls = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return microsoftToken(init)
    if (url.startsWith('https://graph.microsoft.com/v1.0/me?')) return Response.json({ id: account, mail: `user@${domain}` })
    if (url.startsWith('https://graph.microsoft.com/v1.0/organization?')) return Response.json({ value: [{ verifiedDomains: [{ name: domain }] }] })
    expect(url).toBe('https://api.openai.com/v1/responses')
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${key}`)
    upstreamCalls++
    const body = JSON.parse(String(init?.body))
    upstreamBody = body
    if (body.model === 'gpt-unavailable') {
      return Response.json({ error: { code: 'model_not_found', message: key } }, { status: 404 })
    }
    // Let the test hold the response open to exercise the per-account lease.
    return body.stream
      ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: fixture\n\n')) } }))
      : Response.json({ output: [] })
  }))
  const cookie = await makeSession(env)
  const run = async (args: Parameters<typeof request>[1], promises?: Promise<unknown>[]) =>
    await respond(attach(request('ait-assistant/responses', { body: talk, ...args }), env, promises)) as Response
  expect((await run({})).status).toBe(401)
  expect((await run({ cookie, from: 'https://other.example' })).status).toBe(403)
  expect((await run({ cookie, host: 'https://unlisted.example' })).status).toBe(404)
  expect((await run({ cookie, body: { input: [{ role: 'user', content: 'x'.repeat(200_000) }] } })).status).toBe(400)
  expect((await run({ cookie, body: { ...talk, model: 'https://other.example/model' } })).status).toBe(422)
  expect((await run({ cookie, body: { ...talk, model: 'gpt-6.2-sol', reasoning: { effort: 'none' } } })).status).toBe(422)
  expect(upstreamCalls).toBe(0)
  expect(env.MCP_DB.get('SELECT requests FROM ait_assistant_usage')).toBeUndefined()
  const tasks: Promise<unknown>[] = []
  const answer = await run({ cookie, body: { ...talk, model: 'gpt-6.2-sol', reasoning: { effort: 'low', mode: 'pro' },
    max_output_tokens: 50000, stream: true,
    tools: [{ type: 'web_search' }, { type: 'computer_use' }] } }, tasks)
  expect(answer.status).toBe(200)
  expect(answer.headers.get('Cache-Control')).toBe('no-store')
  expect(upstreamBody).toMatchObject({ model: 'gpt-6.2-sol', max_output_tokens: 2048, store: false, stream: true,
    tools: [{ type: 'web_search' }], input: [{ role: 'developer', content: 'Be brief.' }, { role: 'user', content: 'Hello' }] })
  expect(upstreamBody).toHaveProperty('reasoning', { effort: 'low' })
  expect((await run({ cookie })).status).toBe(429)
  expect(upstreamCalls).toBe(1)
  await answer.body?.cancel()
  await Promise.all(tasks)
  expect(env.MCP_DB.get('SELECT requests, lease FROM ait_assistant_usage')).toEqual({ requests: 1, lease: null })
  const unavailable = await run({ cookie, body: { ...talk, model: 'gpt-unavailable' } })
  expect(unavailable.status).toBe(404)
  expect(await unavailable.text()).not.toContain(key)
  const custom = await run({ cookie, body: { ...talk, model: 'ft:gpt-4.1-mini:fixture::version' } }, tasks)
  expect(custom.status).toBe(200)
  expect(upstreamBody).toMatchObject({ model: 'ft:gpt-4.1-mini:fixture::version' })
  expect(upstreamBody).not.toHaveProperty('reasoning')
  await custom.text()
  await Promise.all(tasks)
  const defaults = await run({ cookie }, tasks)
  expect(defaults.status).toBe(200)
  expect(upstreamBody).toMatchObject({ model: 'gpt-6.1-terra' })
  expect(upstreamBody).not.toHaveProperty('reasoning')
  await defaults.text()
  await Promise.all(tasks)
})

it('reserves the last allowed request atomically and enforces the deployment limit', async () => {
  const db = new SqliteD1()
  const day = new Date().toISOString().slice(0, 10)
  const seed = db.prepare('INSERT INTO ait_assistant_usage (day, account_id, requests, lease_until) VALUES (?, ?, ?, 0)')
  await seed.bind(day, account, 49).run()
  const quotaDb = db as never
  const results = await Promise.all([reserveAssistantRequest(quotaDb, account), reserveAssistantRequest(quotaDb, account)])
  expect(results.filter(Boolean)).toHaveLength(1)
  await results.find(Boolean)?.()
  expect(await reserveAssistantRequest(quotaDb, account)).toBeNull()
  await seed.bind(day, 'other-members', 450).run()
  expect(await reserveAssistantRequest(quotaDb, 'additional-member')).toBeNull()
})
