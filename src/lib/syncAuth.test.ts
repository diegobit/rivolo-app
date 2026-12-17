import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccessTokenCache, createAuthorizedFetch, parseApiError } from './syncAuth'

describe('parseApiError', () => {
  it('uses the JSON message and carries the optional code on the error', async () => {
    const response = new Response(JSON.stringify({ message: 'Token expired.', code: 'auth/expired' }))
    const error = await parseApiError(response, 'Fallback text.')
    expect(error.message).toBe('Token expired.')
    expect((error as Error & { code?: string }).code).toBe('auth/expired')
  })

  it('omits the code when the payload has none', async () => {
    const response = new Response(JSON.stringify({ message: 'Nope.' }))
    const error = await parseApiError(response, 'Fallback text.')
    expect(error.message).toBe('Nope.')
    expect((error as Error & { code?: string }).code).toBeUndefined()
  })

  it('falls back to the caller text for a non-JSON body', async () => {
    const response = new Response('<html>gateway error</html>')
    const error = await parseApiError(response, 'Dropbox connect failed.')
    expect(error.message).toBe('Dropbox connect failed.')
    expect((error as Error & { code?: string }).code).toBeUndefined()
  })

  it('falls back to the caller text when the JSON has no message', async () => {
    const response = new Response(JSON.stringify({ code: 'auth/unknown' }))
    const error = await parseApiError(response, 'Google Drive connect failed.')
    expect(error.message).toBe('Google Drive connect failed.')
    expect((error as Error & { code?: string }).code).toBe('auth/unknown')
  })
})

describe('createAuthorizedFetch', () => {
  it('attaches the bearer token to every request', async () => {
    const getAccessToken = vi.fn().mockResolvedValue('token-1')
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)

    const authorizedFetch = createAuthorizedFetch(getAccessToken)
    await authorizedFetch('https://example.com/data', { method: 'POST' })

    expect(getAccessToken).toHaveBeenCalledWith()
    const [, init] = fetchMock.mock.calls[0]
    expect((init.headers as Headers).get('Authorization')).toBe('Bearer token-1')
    vi.unstubAllGlobals()
  })

  it('retries exactly once with a refreshed token after a 401', async () => {
    const getAccessToken = vi.fn().mockResolvedValueOnce('stale').mockResolvedValueOnce('fresh')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)

    const authorizedFetch = createAuthorizedFetch(getAccessToken)
    const response = await authorizedFetch('https://example.com/data')

    expect(response.status).toBe(200)
    expect(getAccessToken).toHaveBeenCalledTimes(2)
    expect(getAccessToken).toHaveBeenNthCalledWith(2, true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect((fetchMock.mock.calls[1][1].headers as Headers).get('Authorization')).toBe('Bearer fresh')
    vi.unstubAllGlobals()
  })

  it('does not retry a second time when retry is disabled', async () => {
    const getAccessToken = vi.fn().mockResolvedValue('token')
    const fetchMock = vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)

    const authorizedFetch = createAuthorizedFetch(getAccessToken)
    const response = await authorizedFetch('https://example.com/data', {}, false)

    expect(response.status).toBe(401)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(getAccessToken).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })
})

describe('createAccessTokenCache', () => {
  afterEach(() => vi.unstubAllGlobals())
  const token = (accessToken: string) => ({ accessToken, expiresAt: Date.now() + 3600_000 })
  const account = (options: { accountOf?: () => Promise<string> } = {}) => ({
    label: 'Dropbox', recordedAccount: async () => options.accountOf ? 'alice' : null,
    accountOf: options.accountOf ?? (async () => null), disconnect: vi.fn(async () => undefined),
  })

  it.each([
    ['succeeds', () => Response.json(token('late refresh'))],
    ['is refused', () => Response.json({ message: 'Expired.' }, { status: 401 })],
  ])('keeps a new sign-in when an earlier refresh %s late', async (_outcome, reply) => {
    const owner = account()
    const cache = createAccessTokenCache('dropbox', undefined, owner)
    vi.stubGlobal('fetch', async () => reply())
    const late = cache.getAccessToken()
    cache.setToken(token('new sign-in'))
    await expect(late).rejects.toThrow('sign-in changed')
    expect(owner.disconnect).not.toHaveBeenCalled()
    expect(await cache.getAccessToken()).toBe('new sign-in')
  })

  it.each(['alice', 'bob'])('ignores an account check for %s that finishes after the sign-in changes', async (checked) => {
    let answer!: (id: string) => void
    const asked = Promise.withResolvers<void>()
    const owner = account({ accountOf: () => { asked.resolve(); return new Promise((resolve) => { answer = resolve }) } })
    const cache = createAccessTokenCache('dropbox', undefined, owner)
    vi.stubGlobal('fetch', async () => Response.json(token('late refresh')))
    const late = cache.getAccessToken()
    await asked.promise
    cache.setToken(token('new sign-in'))
    answer(checked)
    await expect(late).rejects.toThrow('sign-in changed')
    expect(owner.disconnect).not.toHaveBeenCalled()
    expect(await cache.getAccessToken()).toBe('new sign-in')
  })

  it('disconnects only the workspace whose refresh is refused', async () => {
    const refused = account(), working = account()
    const first = createAccessTokenCache('dropbox', 'first', refused)
    const other = createAccessTokenCache('dropbox', 'other', working)
    const slots: (string | null)[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const slot = new Headers(init.headers).get('X-Rivolo-Connection')
      slots.push(slot)
      return slot === 'first' ? Response.json({ message: 'Expired.' }, { status: 401 }) : Response.json(token(`${slot} token`))
    })
    const results = await Promise.allSettled([first.getAccessToken(), other.getAccessToken(), first.getAccessToken(), other.getAccessToken()])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'rejected', 'fulfilled'])
    expect(slots).toEqual(['first', 'other'])
    expect(refused.disconnect).toHaveBeenCalledOnce()
    expect(working.disconnect).not.toHaveBeenCalled()
    expect(await other.getAccessToken()).toBe('other token')
    expect(slots).toHaveLength(2)
  })
})
