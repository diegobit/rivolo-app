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
const environment = (db = new SqliteD1()) => ({
  MCP_DB: db, AIT_OPENAI_API_KEY: key, AIT_OPENAI_MODEL: 'gpt-6.1-terra',
  AIT_ASSISTANT_ORIGINS: origin, AIT_ASSISTANT_ACCOUNT_IDS: account, ONEDRIVE_TOKEN_ENCRYPTION_KEY: 'test-encryption-key',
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
const makeSession = async (env: ReturnType<typeof environment>) => {
  const response = await refreshFixture(env, 'verified-graph-token')
  expect(response.status).toBe(200)
  const header = response.headers.getSetCookie().find(value => value.startsWith('rivolo_ait_assistant='))!
  expect(header).toContain('Path=/api/ait-assistant; HttpOnly; SameSite=Strict; Secure')
  expect(await response.text()).not.toContain(key)
  return header.split(';')[0]
}

afterEach(() => { vi.unstubAllGlobals(); closeTestDatabases() })

it('gives a session only to the approved account verified by Microsoft', async () => {
  const env = environment()
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return microsoftToken(init)
    expect(url).toContain('https://graph.microsoft.com/v1.0/me?')
    return Response.json({
      id: new Headers(init?.headers).get('Authorization') === 'Bearer verified-graph-token' ? account : 'another-account',
      mail: 'same-name@aitlab.test',
    })
  })
  vi.stubGlobal('fetch', fetch)
  expect((await refresh(attach(request('onedrive/token', { token: 'verified-graph-token' }), env)) as Response).status).toBe(401)
  const rejected = await refreshFixture(env, 'other-graph-token')
  expect(rejected.status).toBe(200)
  expect(rejected.headers.getSetCookie().some(value => value.startsWith('rivolo_ait_assistant='))).toBe(false)
  const cookie = await makeSession(env)
  const ready = await status(attach(new Request(`${origin}/api/ait-assistant/status`, { headers: { Cookie: cookie } }), env)) as Response
  expect(await ready.json()).toMatchObject({ model: 'gpt-6.1-terra', expiresAt: expect.any(Number) })
  const revoked = await respond(attach(request('ait-assistant/responses', { cookie, body: talk }), {
    ...env, AIT_ASSISTANT_ACCOUNT_IDS: 'different-approved-account',
  })) as Response
  expect(revoked.status).toBe(401)
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('pins the upstream request and rejects unapproved origins, inputs and simultaneous requests', async () => {
  const env = environment()
  let upstreamBody: unknown
  let upstreamCalls = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return microsoftToken(init)
    if (url.startsWith('https://graph.microsoft.com/')) return Response.json({ id: account })
    expect(url).toBe('https://api.openai.com/v1/responses')
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${key}`)
    upstreamCalls++
    upstreamBody = JSON.parse(String(init?.body))
    // Let the test hold the response open to exercise the per-account lease.
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('data: fixture\n\n')) } }))
  }))
  const cookie = await makeSession(env)
  const run = async (args: Parameters<typeof request>[1], promises?: Promise<unknown>[]) =>
    await respond(attach(request('ait-assistant/responses', { body: talk, ...args }), env, promises)) as Response
  expect((await run({})).status).toBe(401)
  expect((await run({ cookie, from: 'https://other.example' })).status).toBe(403)
  expect((await run({ cookie, host: 'https://unlisted.example' })).status).toBe(404)
  expect((await run({ cookie, body: { input: [{ role: 'user', content: 'x'.repeat(200_000) }] } })).status).toBe(400)
  expect(upstreamCalls).toBe(0)
  const tasks: Promise<unknown>[] = []
  const answer = await run({ cookie, body: { ...talk, model: 'different', max_output_tokens: 50000, stream: true,
    tools: [{ type: 'web_search' }, { type: 'computer_use' }] } }, tasks)
  expect(answer.status).toBe(200)
  expect(answer.headers.get('Cache-Control')).toBe('no-store')
  expect(upstreamBody).toMatchObject({ model: 'gpt-6.1-terra', max_output_tokens: 2048, store: false, stream: true,
    tools: [{ type: 'web_search' }], input: [{ role: 'developer', content: 'Be brief.' }, { role: 'user', content: 'Hello' }] })
  expect((await run({ cookie })).status).toBe(429)
  expect(upstreamCalls).toBe(1)
  await answer.body?.cancel()
  await Promise.all(tasks)
  expect(env.MCP_DB.get('SELECT requests, lease FROM ait_assistant_usage')).toEqual({ requests: 1, lease: null })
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
