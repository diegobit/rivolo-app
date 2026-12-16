// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { dropboxCookieConfig, type DropboxOAuthEnv } from '../../functions/_lib/dropboxOAuth'
import { googleCookieConfig, type GoogleOAuthEnv } from '../../functions/_lib/googleOAuth'
import { createTokenCookieHeader } from '../../functions/_lib/tokenCookie'
import { onRequestPost as dropboxExchange } from '../../functions/api/dropbox/exchange'
import { onRequestPost as dropboxRefresh } from '../../functions/api/dropbox/token'
import { onRequestPost as googleExchange } from '../../functions/api/google-drive/exchange'
import { onRequestPost as googleRefresh } from '../../functions/api/google-drive/token'

const dropboxEnv: DropboxOAuthEnv = {
  DROPBOX_CLIENT_ID: 'dropbox-client-id',
  DROPBOX_TOKEN_ENCRYPTION_KEY: 'dropbox-test-encryption-key',
}
const googleEnv: GoogleOAuthEnv = {
  GOOGLE_CLIENT_ID: 'google-client-id',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
  GOOGLE_TOKEN_ENCRYPTION_KEY: 'google-test-encryption-key',
}

const mutationRequest = (url: string, headers: Record<string, string>, body?: string) =>
  new Request(url, {
    method: 'POST',
    headers: {
      Origin: 'https://rivolo.test',
      'X-Requested-With': 'XmlHttpRequest',
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
  })

afterEach(() => vi.unstubAllGlobals())

// A sign-in that does not finish (expired or reused code) used to clear the
// working credential, so the next refresh disconnected the notebook.
it('keeps the stored sign-in when a new authorization code is refused', async () => {
  const providers = [
    ['dropbox', dropboxExchange, dropboxRefresh, dropboxCookieConfig(dropboxEnv), dropboxEnv],
    ['google-drive', googleExchange, googleRefresh, googleCookieConfig(googleEnv), googleEnv],
  ] as const
  for (const [route, exchange, refresh, config, env] of providers) {
    const cookie = (await createTokenCookieHeader(
      new Request(`https://rivolo.test/api/${route}/token`),
      config,
      'working-refresh',
    )).split(';', 1)[0]
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    const refused = await exchange({
      request: mutationRequest(`https://rivolo.test/api/${route}/exchange`, {
        'Content-Type': 'application/json',
        Cookie: cookie,
      }, JSON.stringify({ code: 'used-code', codeVerifier: 'verifier' })),
      env,
    } as never) as Response
    expect(refused.status, route).toBe(400)
    expect(await refused.json(), route).toMatchObject({ code: 'AUTH_CODE_REJECTED' })
    expect(refused.headers.getSetCookie(), route).toEqual([])

    fetchMock.mockResolvedValue(Response.json({ access_token: 'access', expires_in: 3600 }))
    const refreshed = await refresh({
      request: mutationRequest(`https://rivolo.test/api/${route}/token`, { Cookie: cookie }),
      env,
    } as never) as Response
    expect(refreshed.status, route).toBe(200)
    expect((fetchMock.mock.lastCall![1].body as URLSearchParams).get('refresh_token'), route).toBe('working-refresh')
  }
})
