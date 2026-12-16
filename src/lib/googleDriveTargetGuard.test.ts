// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'

let storage: Storage

beforeEach(async () => {
  storage = await createStorage()
})

afterEach(() => {
  vi.unstubAllGlobals()
  closeStorage(storage)
})

describe('resolved Google Drive target guards', () => {
  it('rejects discovering another workspace file after a remote rename before importing or uploading', async () => {
    const { useWorkspaceStore, getWorkspaceProviders, getWorkspaceStorage } = await import('./workspaceRuntime')
    const { pullFromSyncAndRefresh } = await import('../store/syncActions')
    await useWorkspaceStore.getState().initialize()
    const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })

    const personal = getWorkspaceStorage('legacy')
    const workStorage = getWorkspaceStorage(work.id)
    await personal.days.saveDay('2026-11-28', 'Personal keep')
    await personal.database.flushDatabaseSave()
    await workStorage.days.saveDay('2026-11-28', 'Work keep')
    await workStorage.database.flushDatabaseSave()

    const personalProviders = getWorkspaceProviders('legacy')
    const workProviders = getWorkspaceProviders(work.id)
    for (const providers of [personalProviders, workProviders]) {
      await providers.googleDriveState.updateGoogleDriveState({
        connected: true,
        accountId: 'google-alice',
        folderId: 'rivolo-folder',
      })
      await providers.sync.setActiveProviderId('google-drive')
    }
    await personalProviders.googleDriveState.updateGoogleDriveState({
      fileId: 'file-personal',
      fileName: 'personal.md',
      lastRemoteVersion: '1',
      localDirty: false,
    })
    // Work will discover its configured name and find Personal's renamed file.
    await workProviders.googleDriveState.updateGoogleDriveState({
      fileId: null,
      fileName: 'shared.md',
      lastRemoteVersion: null,
      localDirty: false,
    })

    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'https://rivolo.test')
      requests.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}${url.search}`)
      if (url.pathname === '/api/google-drive/token') {
        return Response.json({ accessToken: 'drive-token', expiresAt: Date.now() + 3_600_000 })
      }
      if (url.pathname === '/drive/v3/about') {
        return Response.json({ user: { permissionId: 'google-alice' } })
      }
      if (url.pathname === '/drive/v3/files' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({
          files: [{
            id: 'file-personal',
            name: 'shared.md',
            mimeType: 'text/markdown',
            version: '2',
            headRevisionId: 'head-2',
            parents: ['rivolo-folder'],
            capabilities: { canDownload: true, canEdit: true, canModifyContent: true },
          }],
        })
      }
      if (url.pathname === '/drive/v3/files/file-personal' && url.searchParams.get('alt') === 'media') {
        return new Response('<!-- day:2026-11-28 -->\n\nRemote overwrite')
      }
      if (url.pathname.startsWith('/upload/drive/v3/files')) {
        return Response.json({ id: 'file-personal', name: 'shared.md', mimeType: 'text/markdown', version: '3' })
      }
      throw new Error(`Unexpected Google Drive request ${init?.method ?? 'GET'} ${url.href}`)
    }))

    await expect(pullFromSyncAndRefresh({
      force: true,
      allowUnsafeImport: true,
      workspaceId: work.id,
    })).rejects.toThrow('Personal already syncs with this Google Drive notebook')

    expect(requests.some((request) => request.includes('alt=media'))).toBe(false)
    expect(requests.some((request) => request.includes('/upload/drive/v3/files'))).toBe(false)
    expect((await workStorage.days.getDay('2026-11-28'))?.contentMd).toBe('Work keep')
    expect((await personal.days.getDay('2026-11-28'))?.contentMd).toBe('Personal keep')
    expect(await workProviders.googleDriveState.getGoogleDriveState()).toMatchObject({
      fileId: null,
      fileName: 'shared.md',
      lastRemoteVersion: null,
    })
  })

  it('blocks two workspaces whose Google Drive daily folder IDs collide', async () => {
    const { useWorkspaceStore, getWorkspaceProviders, getWorkspaceStorage } = await import('./workspaceRuntime')
    const { assertWorkspaceCanSync } = await import('./workspaceRuntime')
    await useWorkspaceStore.getState().initialize()
    const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
    for (const [workspaceId, fileName, fileId] of [
      ['legacy', 'personal.md', 'file-personal'],
      [work.id, 'work.md', 'file-work'],
    ] as const) {
      const providers = getWorkspaceProviders(workspaceId)
      await providers.googleDriveState.updateGoogleDriveState({
        connected: true,
        accountId: 'google-alice',
        folderId: 'rivolo-folder',
        fileId,
        fileName,
        localDirty: false,
      })
      await providers.sync.setActiveProviderId('google-drive')
      await getWorkspaceStorage(workspaceId).settings.setJsonSetting('google-drive.dailyNotebook', {
        target: {
          provider: 'google-drive',
          folder: 'shared-daily-folder',
          account: 'google-alice',
          generation: 1,
        },
        sourceKey: fileName,
        legacy: null,
      })
    }

    await expect(assertWorkspaceCanSync(work.id))
      .rejects.toThrow('Personal already syncs with this Google Drive notebook')
  })
})
