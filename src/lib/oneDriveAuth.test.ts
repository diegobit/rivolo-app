// @vitest-environment jsdom
import { del, set } from 'idb-keyval'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOneDriveAuth, readOneDriveClientId } from './oneDriveAuth'
import type { OneDriveState } from './oneDriveState'

const redirect = vi.hoisted(() => vi.fn())
vi.mock('./providerSignInRedirect', () => ({ redirectToProviderSignIn: redirect }))

// Failure: a Microsoft sign-in completes into the wrong, deleted or changed
// workspace, or leaves a credential where page scripts can read it.
const signIn = { state: 'expected', codeVerifier: 'verifier', workspaceId: 'work', targetGeneration: 1 }
const start = (session: object = signIn) =>
  sessionStorage.setItem('onedrive.oauth', JSON.stringify({ createdAt: Date.now(), ...session }))
const register = (...ids: string[]) => set('rivolo.workspaces.v2', {
  version: 2, revision: 1, settingsHostId: 'legacy',
  workspaces: ['legacy', ...ids].map((id) => ({ id, key: id, name: id, color: 'blue', icon: 'book', createdAt: 0 })),
})

let state: OneDriveState
const open = () => createOneDriveAuth({
  getOneDriveState: async () => state,
  updateOneDriveState: async (updates) => (state = { ...state, ...updates, targetGeneration: state.targetGeneration + 1 }),
}, 'work')
const answer = (profile: object | null = { id: 'bob', displayName: 'Bob', mail: 'bob@example.com' }) => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    void init
    if (url === '/api/onedrive/exchange') return Response.json({ accessToken: 'secret-access', expiresAt: Date.now() + 3_600_000 })
    return profile ? Response.json(profile) : new Response(null, { status: 503 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(async () => {
  sessionStorage.clear()
  await register('work')
  state = {
    connected: false, filePath: '/Rivolo', folderId: '/drives/d/items/old', folderAncestry: { '/drives/d/items/old': ['/drives/d/items/root'] }, targetGeneration: 1,
    targetMessage: null, lastSyncAt: 5, accountId: 'alice', accountEmail: null, accountName: 'Alice',
  }
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await del('rivolo.workspaces.v2')
})

describe('OneDrive sign-in', () => {
  it('knows a deployment without a Microsoft app from one that cannot be reached', async () => {
    vi.stubGlobal('fetch', async () => new Response('<!doctype html><html></html>'))
    expect(await readOneDriveClientId()).toBeNull()
    vi.stubGlobal('fetch', async () => Response.json({ code: 'NOT_CONFIGURED' }, { status: 503 }))
    expect(await readOneDriveClientId()).toBeNull()
    vi.stubGlobal('fetch', async () => new Response(null, { status: 502 }))
    await expect(readOneDriveClientId()).rejects.toThrow('could not be reached')
  })

  it('refuses a missing, expired, altered or misdirected sign-in without using its code', async () => {
    const fetchMock = answer()
    const { completeOneDriveAuth } = open()
    await expect(completeOneDriveAuth('missing', 'expected')).rejects.toThrow('expired')
    start()
    await expect(completeOneDriveAuth('altered', 'wrong')).rejects.toThrow('state mismatch')
    start({ ...signIn, createdAt: 1 })
    await expect(completeOneDriveAuth('expired', 'expected')).rejects.toThrow('expired')
    start({ ...signIn, workspaceId: 'legacy' })
    await expect(completeOneDriveAuth('other', 'expected')).rejects.toThrow('started for another workspace')
    start()
    await register()
    await expect(completeOneDriveAuth('deleted', 'expected')).rejects.toThrow('This workspace was deleted')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state).toMatchObject({ connected: false, accountId: 'alice' })
  })

  it('connects the starting workspace once, forgets another account’s folder, and stores no token', async () => {
    start()
    const fetchMock = answer()
    const auth = open()
    await Promise.all([auth.completeOneDriveAuth('code', 'expected'), auth.completeOneDriveAuth('code', 'expected')])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('X-Rivolo-Connection')).toBe('work')
    expect(state).toMatchObject({ connected: true, accountId: 'bob', accountName: 'Bob', filePath: '/Rivolo', folderId: null })
    expect(JSON.stringify([state, { ...sessionStorage }, { ...localStorage }])).not.toContain('secret-access')
    expect(await auth.getOneDriveAccessToken()).toBe('secret-access')
  })

  it('keeps the folder when the same account signs in again, but not when the account is unknown', async () => {
    start()
    answer({ id: 'alice', displayName: 'Alice', userPrincipalName: 'alice@example.com' })
    await open().completeOneDriveAuth('same', 'expected')
    expect(state).toMatchObject({ connected: true, folderId: '/drives/d/items/old', accountEmail: 'alice@example.com' })
    start({ ...signIn, targetGeneration: state.targetGeneration })
    answer(null)
    await open().completeOneDriveAuth('unknown', 'expected')
    expect(state).toMatchObject({ connected: true, accountId: null, folderId: null })
  })

  it.each([
    ['the workspace is deleted', async () => { await register() }, 'This workspace was deleted'],
    ['its OneDrive settings change', async () => { state = { ...state, targetGeneration: 9 } }, 'settings changed during sign-in'],
  ])('discards the sign-in when %s before Microsoft answers', async (_, change, message) => {
    start()
    const fetchMock = answer()
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/onedrive/exchange') await change()
      return fetchMock(url, init)
    })
    await expect(open().completeOneDriveAuth(message, 'expected')).rejects.toThrow(message)
    expect(state).toMatchObject({ connected: false, accountId: 'alice' })
  })

  it('refuses a sign-in started for earlier or unrecorded settings without using its code', async () => {
    const fetchMock = answer()
    start({ ...signIn, targetGeneration: undefined })
    await expect(open().completeOneDriveAuth('unrecorded', 'expected')).rejects.toThrow('settings changed during sign-in')
    start()
    state = { ...state, accountId: 'carol', targetGeneration: 2 }
    await expect(open().completeOneDriveAuth('stale', 'expected')).rejects.toThrow('settings changed during sign-in')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state).toMatchObject({ connected: false, accountId: 'carol' })
  })

  it('records the settings in place when sign-in starts, not those after Microsoft is ready', async () => {
    redirect.mockImplementation(async () => undefined)
    vi.stubGlobal('fetch', async () => { state = { ...state, targetGeneration: 2 }; return Response.json({ clientId: 'client' }) })
    await open().startOneDriveAuth()
    expect(redirect).toHaveBeenCalledOnce()
    const fetchMock = answer()
    const { state: nonce } = JSON.parse(sessionStorage.getItem('onedrive.oauth')!)
    await expect(open().completeOneDriveAuth('started-earlier', nonce)).rejects.toThrow('settings changed during sign-in')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('disconnects when the refresh credential has expired or belongs to another account', async () => {
    state = { ...state, connected: true }
    vi.stubGlobal('fetch', async () => Response.json({ message: 'Reconnect OneDrive' }, { status: 401 }))
    await expect(open().getOneDriveAccessToken()).rejects.toThrow('Reconnect OneDrive')
    expect(state.connected).toBe(false)
    state = { ...state, connected: true }
    vi.stubGlobal('fetch', async (url: string) => url === '/api/onedrive/token'
      ? Response.json({ accessToken: 'bob-access', expiresAt: Date.now() + 3_600_000 }) : Response.json({ id: 'bob' }))
    await expect(open().getOneDriveAccessToken()).rejects.toThrow('different account')
    expect(state.connected).toBe(false)
  })
})
