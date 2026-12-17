// @vitest-environment jsdom
import { del, set } from 'idb-keyval'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDropboxAuth } from './dropboxAuth'
import { createGoogleDriveAuth, prepareGoogleDriveAuth } from './googleDriveAuth'

const deletedWorkspaceId = 'deleted-workspace-id'
const legacyWorkspace = {
  id: 'legacy', key: 'personal', name: 'Personal', color: 'blue', icon: 'book', createdAt: 0,
}

afterEach(async () => {
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
  delete window.google
  await del('rivolo.workspaces.v2')
})

const setRegistryWithoutDeleted = () => set('rivolo.workspaces.v2', {
  version: 2,
  revision: 1,
  settingsHostId: 'legacy',
  workspaces: [legacyWorkspace],
})

describe('OAuth completion rejects deleted workspaces', () => {
  it('does not exchange or persist Dropbox credentials for a deleted workspace', async () => {
    await setRegistryWithoutDeleted()
    window.sessionStorage.setItem('dropbox.oauth', JSON.stringify({
      state: 'state',
      codeVerifier: 'verifier',
      workspaceId: deletedWorkspaceId,
    }))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const state = {
      getDropboxState: vi.fn(async () => ({ connected: false, accountId: null })),
      updateDropboxState: vi.fn(async () => ({})),
    }
    const auth = createDropboxAuth(state as never, deletedWorkspaceId)

    await expect(auth.completeDropboxAuth('code', 'state'))
      .rejects.toThrow('This workspace was deleted. Dropbox was not connected.')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.updateDropboxState).not.toHaveBeenCalled()
  })

  it('does not persist Dropbox credentials for a workspace deleted during the exchange', async () => {
    await set('rivolo.workspaces.v2', {
      version: 2, revision: 1, settingsHostId: 'legacy',
      workspaces: [legacyWorkspace, { ...legacyWorkspace, id: deletedWorkspaceId, key: 'team', name: 'Team' }],
    })
    window.sessionStorage.setItem('dropbox.oauth', JSON.stringify({
      state: 'late-state', codeVerifier: 'verifier', workspaceId: deletedWorkspaceId,
    }))
    const fetchMock = vi.fn(async () => {
      await setRegistryWithoutDeleted()
      return Response.json({ accessToken: 'access', accountId: 'team', expiresAt: Date.now() + 3_600_000 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const state = {
      getDropboxState: vi.fn(async () => ({ connected: false, accountId: null })),
      updateDropboxState: vi.fn(async () => ({})),
    }
    await expect(createDropboxAuth(state as never, deletedWorkspaceId).completeDropboxAuth('late-code', 'late-state'))
      .rejects.toThrow('This workspace was deleted. Dropbox was not connected.')
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(state.updateDropboxState).not.toHaveBeenCalled()
  })

  it('does not exchange or persist Google Drive credentials for a deleted workspace', async () => {
    await setRegistryWithoutDeleted()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/google-drive/config') return Response.json({ clientId: 'client-id' })
      throw new Error(`Unexpected request ${url}`)
    }))
    window.google = {
      accounts: {
        oauth2: {
          initCodeClient: (config) => {
            queueMicrotask(() => config.callback({ code: 'code' }))
            return { requestCode: () => undefined }
          },
        },
      },
    }
    await prepareGoogleDriveAuth()
    const state = {
      getGoogleDriveState: vi.fn(async () => ({ connected: false, accountId: null, lastRemoteVersion: null })),
      updateGoogleDriveState: vi.fn(async () => ({})),
      markGoogleDriveLocalDirty: vi.fn(async () => undefined),
    }
    const auth = createGoogleDriveAuth(state as never, deletedWorkspaceId)

    await expect(auth.startGoogleDriveAuth())
      .rejects.toThrow('This workspace was deleted. Google Drive was not connected.')
    expect(state.updateGoogleDriveState).not.toHaveBeenCalled()
    expect(state.markGoogleDriveLocalDirty).not.toHaveBeenCalled()
  })
})
