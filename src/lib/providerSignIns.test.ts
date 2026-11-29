import { afterEach, expect, it, vi } from 'vitest'
import { createOneDriveAuth } from './oneDriveAuth'
import { createDropboxAuth } from './dropboxAuth'
import { createGoogleDriveAuth } from './googleDriveAuth'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'

// Each workspace has its own sign-in: its own access token cache, and its own
// credential on the server, named by the X-Rivolo-Connection header.
const TEAM = '6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f'
afterEach(() => vi.unstubAllGlobals())

const tokenServer = () => {
  const calls: { url: string; slot: string | null; body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const slot = new Headers(init.headers).get('X-Rivolo-Connection')
    calls.push({ url, slot, body: init.body ? JSON.parse(String(init.body)) : null })
    return Response.json({ accessToken: `token-for-${slot ?? 'original'}`, expiresAt: Date.now() + 3_600_000 })
  }))
  return calls
}

it('keeps one access token per workspace and asks the server for that workspace sign-in', async () => {
  const calls = tokenServer()
  const state = { getOneDriveState: vi.fn(), updateOneDriveState: vi.fn() }
  const original = createOneDriveAuth(state as never, LEGACY_WORKSPACE_ID)
  const team = createOneDriveAuth(state as never, TEAM)

  expect(await original.getOneDriveAccessToken()).toBe('token-for-original')
  expect(await team.getOneDriveAccessToken()).toBe(`token-for-${TEAM}`)
  // Cached per workspace: no further requests, and no token crosses over.
  expect(await original.getOneDriveAccessToken()).toBe('token-for-original')
  expect(await team.getOneDriveAccessToken()).toBe(`token-for-${TEAM}`)
  expect(calls.map(({ url, slot }) => [url, slot])).toEqual([['/api/onedrive/token', null], ['/api/onedrive/token', TEAM]])

  // Disconnecting Team forgets only Team's token.
  await team.disconnectOneDriveAuth()
  expect(calls.at(-1)).toMatchObject({ url: '/api/onedrive/disconnect', slot: TEAM })
  expect(await original.getOneDriveAccessToken()).toBe('token-for-original')
  expect(calls).toHaveLength(3)
})

it('names the workspace for Dropbox and Google Drive, and asks Google to keep a shared grant', async () => {
  const calls = tokenServer()
  const dropbox = createDropboxAuth({ getDropboxState: vi.fn(), updateDropboxState: vi.fn() } as never, TEAM)
  const google = createGoogleDriveAuth({ getGoogleDriveState: vi.fn(), updateGoogleDriveState: vi.fn(), markGoogleDriveLocalDirty: vi.fn() } as never, TEAM)

  await dropbox.getDropboxAccessToken()
  await google.getGoogleDriveAccessToken()
  await google.disconnectGoogleDriveAuth({ keepGrant: true })
  expect(calls.map(({ url, slot, body }) => [url, slot, body])).toEqual([
    ['/api/dropbox/token', TEAM, null],
    ['/api/google-drive/token', TEAM, null],
    ['/api/google-drive/disconnect', TEAM, { keepGrant: true }],
  ])
})

it('makes a workspace reconnect when its refreshed sign-in belongs to another account', async () => {
  vi.resetModules()
  vi.stubEnv('VITE_APP_IDENTITY', 'ait')
  const { createOneDriveAuth: createAuth } = await import('./oneDriveAuth')
  let signedInAs = 'bob'
  const fetchMock = vi.fn(async (url: string) => url.endsWith('/api/onedrive/token')
    ? Response.json({ accessToken: 'team-token', expiresAt: Date.now() + 3_600_000 })
    : Response.json({ id: signedInAs, displayName: 'Someone' }))
  vi.stubGlobal('fetch', fetchMock)
  const updateOneDriveState = vi.fn()
  const team = createAuth({ getOneDriveState: vi.fn(async () => ({ accountId: 'alice' })), updateOneDriveState } as never, TEAM)

  // Team recorded Alice, but its credential now belongs to Bob.
  await expect(team.getOneDriveAccessToken()).rejects.toThrow('signed in to a different account than this workspace uses')
  expect(updateOneDriveState).toHaveBeenCalledWith({ connected: false })

  // Alice's credential is used, and every refresh is checked again: a cookie
  // replaced between refreshes is caught on the next one.
  signedInAs = 'alice'
  expect(await team.getOneDriveAccessToken(true)).toBe('team-token')
  expect(await team.getOneDriveAccessToken()).toBe('team-token')
  signedInAs = 'carol'
  await expect(team.getOneDriveAccessToken(true)).rejects.toThrow('signed in to a different account')
  expect(fetchMock.mock.calls.filter(([url]) => !String(url).endsWith('/api/onedrive/token'))).toHaveLength(3)

  // An answer without an account is retried, not a reason to disconnect.
  updateOneDriveState.mockClear()
  fetchMock.mockImplementation(async (url: string) => url.endsWith('/api/onedrive/token')
    ? Response.json({ accessToken: 'team-token', expiresAt: Date.now() + 3_600_000 })
    : Response.json({ displayName: 'No id' }))
  await expect(team.getOneDriveAccessToken(true)).rejects.toThrow('could not confirm')
  expect(updateOneDriveState).not.toHaveBeenCalled()
  vi.unstubAllEnvs()
})
