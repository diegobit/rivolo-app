// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { oneDriveCookieConfig, type OneDriveOAuthEnv } from '../../functions/_lib/oneDriveOAuth'
import { dropboxCookieConfig, type DropboxOAuthEnv } from '../../functions/_lib/dropboxOAuth'
import { googleCookieConfig, type GoogleOAuthEnv } from '../../functions/_lib/googleOAuth'
import { cookieConfigForSlot, createTokenCookieHeader, readStoredToken } from '../../functions/_lib/tokenCookie'
import { onRequestPost as oneDriveExchange } from '../../functions/api/onedrive/exchange'
import { onRequestPost as oneDriveRefresh } from '../../functions/api/onedrive/token'
import { onRequestPost as dropboxRefresh } from '../../functions/api/dropbox/token'
import { onRequestPost as googleDisconnect } from '../../functions/api/google-drive/disconnect'
import { onRequestPost as oneDriveDisconnect } from '../../functions/api/onedrive/disconnect'
import { onRequestPost as dropboxExchange } from '../../functions/api/dropbox/exchange'
import { onRequestPost as dropboxDisconnect } from '../../functions/api/dropbox/disconnect'
import { onRequestPost as googleExchange } from '../../functions/api/google-drive/exchange'
import { onRequestPost as googleRefresh } from '../../functions/api/google-drive/token'

// Each workspace keeps its own provider sign-in. The original notebook keeps
// the unnamed cookie; another workspace names its slot in X-Rivolo-Connection.
const oneDriveEnv: OneDriveOAuthEnv = { ONEDRIVE_CLIENT_ID: 'client', ONEDRIVE_CLIENT_SECRET: 'secret',
  ONEDRIVE_TOKEN_ENCRYPTION_KEY: 'test-only-encryption-key', ONEDRIVE_ALLOWED_ORIGINS: 'https://rivolo.test' }
const dropboxEnv: DropboxOAuthEnv = { DROPBOX_CLIENT_ID: 'client', DROPBOX_TOKEN_ENCRYPTION_KEY: 'test-only-encryption-key',
  DROPBOX_ALLOWED_ORIGINS: 'https://rivolo.test' }
const googleEnv = { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_TOKEN_ENCRYPTION_KEY: 'test-only-encryption-key',
  GOOGLE_ALLOWED_ORIGINS: 'https://rivolo.test' } as GoogleOAuthEnv
const TEAM = '6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f'

const request = (url: string, { body, cookie, slot }: { body?: object; cookie?: string; slot?: string } = {}) => new Request(url, {
  method: 'POST',
  headers: { Origin: 'https://rivolo.test', 'X-Requested-With': 'XmlHttpRequest', 'Content-Type': 'application/json',
    ...(cookie ? { Cookie: cookie } : {}), ...(slot !== undefined ? { 'X-Rivolo-Connection': slot } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
})
const cookiePair = (header: string) => header.split(';')[0]
afterEach(() => vi.unstubAllGlobals())

describe('per-workspace provider sign-ins', () => {
  it('refreshes only the named workspace sign-in and leaves the original one alone', async () => {
    const url = 'https://rivolo.test/api/onedrive/token'
    const base = oneDriveCookieConfig(oneDriveEnv)
    const team = cookieConfigForSlot(base, TEAM)
    const cookie = [
      cookiePair(await createTokenCookieHeader(request(url), base, 'alice-refresh')),
      cookiePair(await createTokenCookieHeader(request(url), team, 'bob-refresh')),
    ].join('; ')
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ access_token: 'bob-access', refresh_token: 'bob-rotated', expires_in: 3600 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await oneDriveRefresh({ request: request(url, { cookie, slot: TEAM }), env: oneDriveEnv } as never) as Response
    expect(await result.json()).toMatchObject({ accessToken: 'bob-access' })
    expect((fetchMock.mock.calls[0][1].body as URLSearchParams).get('refresh_token')).toBe('bob-refresh')
    const written = result.headers.getSetCookie()
    expect(written).toHaveLength(1)
    expect(written[0].startsWith(`${team.name}=`)).toBe(true)
    expect(await readStoredToken(request(url, { cookie: cookiePair(written[0]) }), team)).toBe('bob-rotated')

    // Without the header the original notebook's sign-in is used.
    fetchMock.mockResolvedValue(Response.json({ access_token: 'alice-access', expires_in: 3600 }))
    await oneDriveRefresh({ request: request(url, { cookie }), env: oneDriveEnv } as never)
    expect((fetchMock.mock.calls[1][1].body as URLSearchParams).get('refresh_token')).toBe('alice-refresh')
  })

  it('reports a workspace without its own sign-in as disconnected, even when another workspace has one', async () => {
    const url = 'https://rivolo.test/api/dropbox/token'
    const cookie = cookiePair(await createTokenCookieHeader(request(url), dropboxCookieConfig(dropboxEnv), 'alice-refresh'))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await dropboxRefresh({ request: request(url, { cookie, slot: TEAM }), env: dropboxEnv } as never) as Response
    expect(result.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.headers.get('Set-Cookie')!.startsWith(`${cookieConfigForSlot(dropboxCookieConfig(dropboxEnv), TEAM).name}=;`)).toBe(true)
  })

  it('rejects a malformed workspace slot at every credential endpoint before reading a credential', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const endpoints = [
      ['onedrive/token', oneDriveRefresh, oneDriveEnv], ['onedrive/exchange', oneDriveExchange, oneDriveEnv], ['onedrive/disconnect', oneDriveDisconnect, oneDriveEnv],
      ['dropbox/token', dropboxRefresh, dropboxEnv], ['dropbox/exchange', dropboxExchange, dropboxEnv], ['dropbox/disconnect', dropboxDisconnect, dropboxEnv],
      ['google-drive/token', googleRefresh, googleEnv], ['google-drive/exchange', googleExchange, googleEnv], ['google-drive/disconnect', googleDisconnect, googleEnv],
    ] as const
    for (const [route, handler, env] of endpoints) {
      for (const slot of ['../other', 'a;b', 'x'.repeat(65), 'team id']) {
        const result = await handler({ request: request(`https://rivolo.test/api/${route}`, { slot, body: { code: 'code', codeVerifier: 'verifier' } }), env } as never) as Response
        expect(result.status, `${route} with ${JSON.stringify(slot)}`).toBe(400)
      }
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('names each workspace cookie after the provider cookie and the workspace', () => {
    expect(cookieConfigForSlot(oneDriveCookieConfig(oneDriveEnv), TEAM).name).toBe(`rivolo_onedrive_refresh__${TEAM}`)
    expect(cookieConfigForSlot(dropboxCookieConfig(dropboxEnv), TEAM).name).toBe(`rivolo_dropbox_refresh__${TEAM}`)
    expect(cookieConfigForSlot(googleCookieConfig(googleEnv), TEAM).name).toBe(`rivolo_gdrive_refresh__${TEAM}`)
    expect(cookieConfigForSlot(dropboxCookieConfig(dropboxEnv), '').name).toBe('rivolo_dropbox_refresh')
  })

  it('gives Team its own copy of the first-run sign-in', async () => {
    const url = 'https://rivolo.test/api/onedrive/exchange'
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: 'access', refresh_token: 'shared-refresh', expires_in: 3600 })))
    const result = await oneDriveExchange({ request: request(url, { body: { code: 'code', codeVerifier: 'verifier', alsoConnect: [TEAM] } }),
      env: oneDriveEnv } as never) as Response
    expect(result.status).toBe(200)
    const written = result.headers.getSetCookie()
    expect(written).toHaveLength(2)
    const base = oneDriveCookieConfig(oneDriveEnv)
    const team = cookieConfigForSlot(base, TEAM)
    expect(await readStoredToken(request(url, { cookie: written.map(cookiePair).join('; ') }), base)).toBe('shared-refresh')
    expect(await readStoredToken(request(url, { cookie: written.map(cookiePair).join('; ') }), team)).toBe('shared-refresh')

    expect(await result.clone().json()).toMatchObject({ alsoConnected: [TEAM] })

    // Team signed in on its own in another tab: its sign-in is kept.
    const teamCookie = cookiePair(await createTokenCookieHeader(request(url), team, 'team-own-refresh'))
    const kept = await oneDriveExchange({ request: request(url, { cookie: teamCookie, body: { code: 'code', codeVerifier: 'verifier', alsoConnect: [TEAM] } }),
      env: oneDriveEnv } as never) as Response
    expect(await kept.json()).toMatchObject({ alsoConnected: [] })
    expect(kept.headers.getSetCookie()).toHaveLength(1)
    expect(kept.headers.getSetCookie()[0].startsWith(`${base.name}=`)).toBe(true)

    const invalid = await oneDriveExchange({ request: request(url, { body: { code: 'code', codeVerifier: 'verifier', alsoConnect: ['../x'] } }),
      env: oneDriveEnv } as never) as Response
    expect(invalid.status).toBe(400)
  })

  it('keeps a Google grant another workspace shares, and clears only this workspace cookie', async () => {
    const url = 'https://rivolo.test/api/google-drive/disconnect'
    const team = cookieConfigForSlot(googleCookieConfig(googleEnv), TEAM)
    const cookie = cookiePair(await createTokenCookieHeader(request(url), team, 'shared-grant'))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await googleDisconnect({ request: request(url, { cookie, slot: TEAM, body: { keepGrant: true } }), env: googleEnv } as never) as Response
    expect(result.status).toBe(200)
    expect(fetchMock).not.toHaveBeenCalled()
    const cleared = result.headers.getSetCookie()
    expect(cleared).toHaveLength(1)
    expect(cleared[0].startsWith(`${team.name}=;`)).toBe(true)
  })
})
