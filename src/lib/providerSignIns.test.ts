import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDropboxAuth } from './dropboxAuth'
import { createGoogleDriveAuth } from './googleDriveAuth'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'

// Each workspace has its own sign-in: its own access token cache, and its own
// credential on the server, named by the X-Rivolo-Connection header.
const TEAM = '6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f'
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const tokenServer = () => {
  const calls: { url: string; slot: string | null }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const slot = new Headers(init.headers).get('X-Rivolo-Connection')
    calls.push({ url, slot })
    return Response.json({ accessToken: `token-for-${slot ?? 'original'}`, expiresAt: Date.now() + 3_600_000 })
  }))
  return calls
}

const dropboxState = () => ({
  getDropboxState: vi.fn(async () => ({ accountId: null })),
  updateDropboxState: vi.fn(),
})

const googleState = () => ({
  getGoogleDriveState: vi.fn(async () => ({ accountId: null })),
  updateGoogleDriveState: vi.fn(),
  markGoogleDriveLocalDirty: vi.fn(),
})

it('keeps one access token per workspace and asks the server for that workspace sign-in', async () => {
  const calls = tokenServer()
  const original = createDropboxAuth(dropboxState() as never, LEGACY_WORKSPACE_ID)
  const team = createDropboxAuth(dropboxState() as never, TEAM)

  expect(await original.getDropboxAccessToken()).toBe('token-for-original')
  expect(await team.getDropboxAccessToken()).toBe(`token-for-${TEAM}`)
  // Cached per workspace: no further requests, and no token crosses over.
  expect(await original.getDropboxAccessToken()).toBe('token-for-original')
  expect(await team.getDropboxAccessToken()).toBe(`token-for-${TEAM}`)
  expect(calls.map(({ url, slot }) => [url, slot])).toEqual([
    ['/api/dropbox/token', null],
    ['/api/dropbox/token', TEAM],
  ])

  // Disconnecting Team forgets only Team's token.
  await team.disconnectDropboxAuth()
  expect(calls.at(-1)).toMatchObject({ url: '/api/dropbox/disconnect', slot: TEAM })
  expect(await original.getDropboxAccessToken()).toBe('token-for-original')
  expect(calls).toHaveLength(3)

  const googleOriginal = createGoogleDriveAuth(googleState() as never, LEGACY_WORKSPACE_ID)
  const googleTeam = createGoogleDriveAuth(googleState() as never, TEAM)
  expect(await googleOriginal.getGoogleDriveAccessToken()).toBe('token-for-original')
  expect(await googleTeam.getGoogleDriveAccessToken()).toBe(`token-for-${TEAM}`)
  await googleTeam.disconnectGoogleDriveAuth({ keepGrant: true })
  expect(calls.at(-1)).toMatchObject({ url: '/api/google-drive/disconnect', slot: TEAM })
  expect(calls.slice(3).map(({ url, slot }) => [url, slot])).toEqual([
    ['/api/google-drive/token', null],
    ['/api/google-drive/token', TEAM],
    ['/api/google-drive/disconnect', TEAM],
  ])
})

const accountFetch = (provider: 'dropbox' | 'google-drive', accountId: () => string | null) => {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const requestUrl = String(url)
    calls.push(requestUrl)
    if (requestUrl === `/api/${provider}/token`) {
      return Response.json({ accessToken: 'team-token', expiresAt: Date.now() + 3_600_000 })
    }
    if (provider === 'dropbox' && requestUrl.includes('/users/get_current_account')) {
      const id = accountId()
      return Response.json({
        ...(id ? { account_id: id } : {}),
        email: 'person@example.com',
        name: { display_name: 'Someone' },
      })
    }
    if (provider === 'google-drive' && requestUrl.includes('/drive/v3/about')) {
      const id = accountId()
      return Response.json({ user: { ...(id ? { permissionId: id } : {}), displayName: 'Someone' } })
    }
    throw new Error(`Unexpected request ${requestUrl}`)
  }))
  return calls
}

describe.each(['dropbox', 'google-drive'] as const)('%s workspace account checks', (provider) => {
  const makeAuth = (state: ReturnType<typeof dropboxState> | ReturnType<typeof googleState>) => {
    if (provider === 'dropbox') {
      const auth = createDropboxAuth(state as never, TEAM)
      return {
        auth,
        getAccessToken: (force?: boolean) => auth.getDropboxAccessToken(force),
        updateState: (state as ReturnType<typeof dropboxState>).updateDropboxState as ReturnType<typeof vi.fn>,
      }
    }
    const auth = createGoogleDriveAuth(state as never, TEAM)
    return {
      auth,
      getAccessToken: (force?: boolean) => auth.getGoogleDriveAccessToken(force),
      updateState: (state as ReturnType<typeof googleState>).updateGoogleDriveState as ReturnType<typeof vi.fn>,
    }
  }

  const stateWithRecordedAccount = () => {
    const state = provider === 'dropbox' ? dropboxState() : googleState()
    if (provider === 'dropbox') {
      state.getDropboxState = vi.fn(async () => ({ accountId: 'alice' })) as never
    } else {
      state.getGoogleDriveState = vi.fn(async () => ({ accountId: 'alice' })) as never
    }
    return state
  }

  it('uses a refreshed credential when it belongs to the workspace account', async () => {
    vi.stubEnv('VITE_WORKSPACES', 'fixed')
    accountFetch(provider, () => 'alice')
    const state = stateWithRecordedAccount()
    const { getAccessToken } = makeAuth(state)
    expect(await getAccessToken()).toBe('team-token')
    expect(await getAccessToken()).toBe('team-token')
  })

  it('reconnects the workspace when its credential belongs to another account', async () => {
    vi.stubEnv('VITE_WORKSPACES', 'fixed')
    accountFetch(provider, () => 'bob')
    const state = stateWithRecordedAccount()
    const { getAccessToken, updateState } = makeAuth(state)

    await expect(getAccessToken(true)).rejects.toThrow('signed in to a different account than this workspace uses')
    expect(updateState).toHaveBeenCalledWith({ connected: false })
  })

  it('rejects a mismatched refresh in the default custom deployment without notebook operations', async () => {
    const calls = accountFetch(provider, () => 'bob')
    const state = stateWithRecordedAccount()
    const { getAccessToken, updateState } = makeAuth(state)

    await expect(getAccessToken(true)).rejects.toThrow('signed in to a different account than this workspace uses')
    expect(updateState).toHaveBeenCalledWith({ connected: false })
    expect(calls).toEqual([
      `/api/${provider}/token`,
      provider === 'dropbox'
        ? 'https://api.dropboxapi.com/2/users/get_current_account'
        : 'https://www.googleapis.com/drive/v3/about?fields=user',
    ])
  })

  it('retries later instead of disconnecting when the account cannot be confirmed', async () => {
    vi.stubEnv('VITE_WORKSPACES', 'fixed')
    accountFetch(provider, () => null)
    const state = stateWithRecordedAccount()
    const { getAccessToken, updateState } = makeAuth(state)

    await expect(getAccessToken(true)).rejects.toThrow('could not confirm')
    expect(updateState).not.toHaveBeenCalled()
  })
})
