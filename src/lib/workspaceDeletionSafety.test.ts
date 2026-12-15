// @vitest-environment node
import { get } from 'idb-keyval'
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

describe('workspace deletion safety', () => {
  it('keeps a deleted workspace deleted when a suspended provider response returns', async () => {
    const { useWorkspaceStore, getWorkspaceProviders, getWorkspaceStorage } = await import('./workspaceRuntime')
    const { workspaceDatabaseKey } = await import('./db')
    const { pullFromSyncAndRefresh } = await import('../store/syncActions')
    await useWorkspaceStore.getState().initialize()
    const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
    const workStorage = getWorkspaceStorage(work.id)
    await workStorage.days.saveDay('2026-11-28', 'Work note')
    await workStorage.database.flushDatabaseSave()
    await workStorage.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nWork backup')
    const journalKey = `rivolo.pending-day-recovery.v1:${work.id}`
    window.sessionStorage.setItem(journalKey, JSON.stringify({
      version: 1,
      drafts: [{
        dayId: '2026-11-28', contentMd: 'Work draft', baseContentMd: null,
        baseUpdatedAt: null, baseRowWasUnsaved: false, requiredAppliedGeneration: null,
      }],
    }))
    expect(await get(workspaceDatabaseKey(work.id))).toBeTruthy()

    const providers = getWorkspaceProviders(work.id)
    await providers.dropboxState.updateDropboxState({
      connected: true,
      accountId: 'dbid:work',
      filePath: '/work.md',
      lastRemoteRev: 'rev-1',
      localDirty: false,
    })
    await providers.sync.setActiveProviderId('dropbox')

    let releaseDownload!: () => void
    let markDownloadStarted!: () => void
    const downloadStarted = new Promise<void>((resolve) => { markDownloadStarted = resolve })
    const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve })
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      requests.push(url)
      if (url === '/api/dropbox/token') {
        return Response.json({ accessToken: 'work-token', expiresAt: Date.now() + 3_600_000 })
      }
      if (url === 'https://api.dropboxapi.com/2/users/get_current_account') {
        return Response.json({ account_id: 'dbid:work', email: 'work@example.test', name: { display_name: 'Work' } })
      }
      if (url === '/api/dropbox/disconnect') return Response.json({})
      if (url === 'https://api.dropboxapi.com/2/files/get_metadata') {
        return Response.json({ rev: 'rev-2', server_modified: '2026-11-28T10:00:00Z' })
      }
      if (url === 'https://content.dropboxapi.com/2/files/download') {
        markDownloadStarted()
        await downloadGate
        return new Response('<!-- day:2026-11-28 -->\n\nRemote', { status: 200 })
      }
      throw new Error(`Unexpected request ${url}`)
    }))

    const pull = pullFromSyncAndRefresh({
      force: true,
      allowUnsafeImport: true,
      workspaceId: work.id,
    })
    await downloadStarted

    await useWorkspaceStore.getState().deleteWorkspace(work.id)
    expect(useWorkspaceStore.getState().registry?.workspaces.some((item) => item.id === work.id)).toBe(false)
    expect(await get(workspaceDatabaseKey(work.id))).toBeUndefined()
    expect(await get(`rivolo.import.rollbackBackups:${work.id}`)).toBeUndefined()
    expect(window.sessionStorage.getItem(journalKey)).toBeNull()

    releaseDownload()
    await expect(pull).rejects.toThrow()

    // A late write from the released response must not recreate any trace.
    expect(await get(workspaceDatabaseKey(work.id))).toBeUndefined()
    expect(await get(`rivolo.import.rollbackBackups:${work.id}`)).toBeUndefined()
    expect(window.sessionStorage.getItem(journalKey)).toBeNull()
    expect(requests).not.toContain('https://content.dropboxapi.com/2/files/upload')

    vi.resetModules()
    const { loadWorkspaceRegistry } = await import('./workspaceRegistry')
    expect((await loadWorkspaceRegistry()).workspaces.some((item) => item.id === work.id)).toBe(false)
  })
})
