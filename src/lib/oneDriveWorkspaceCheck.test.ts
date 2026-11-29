// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createOneDrive } from './oneDrive'

// A sharing link resolves to its folder during preparation. The workspace
// check must run on that folder before any day is read or written.
it('checks the workspace after resolving the folder and before transferring notes', async () => {
  const target = { provider: 'onedrive' as const, folder: '/drives/d/items/rivolo', account: 'alice', generation: 1 }
  const pullDailyNotebook = vi.fn()
  const pushDailyNotebook = vi.fn()
  const { pullFromOneDrive, pushToOneDrive } = createOneDrive({
    disconnectOneDriveAuth: vi.fn(),
    getOneDriveState: vi.fn(),
    updateOneDriveState: vi.fn(),
    getNotebookProgress: vi.fn(),
    listDirtyDays: vi.fn(),
    prepareOneDriveNotebook: vi.fn(async () => target),
    pullDailyNotebook,
    pushDailyNotebook,
    flushDailyOneDriveEvents: vi.fn(),
    assertCanSync: async () => { throw new Error('Personal already syncs with this OneDrive folder.') },
  })

  await expect(pullFromOneDrive()).rejects.toThrow('Personal already syncs')
  await expect(pushToOneDrive()).rejects.toThrow('Personal already syncs')
  expect(pullDailyNotebook).not.toHaveBeenCalled()
  expect(pushDailyNotebook).not.toHaveBeenCalled()
})

it('refuses a sharing link inside the other workspace folder before storing or reading it', async () => {
  const { createOneDriveMigration } = await import('./oneDriveMigration')
  const state = {
    connected: true, filePath: 'https://contoso-my.sharepoint.com/:f:/g/personal/alice/child', lastRemoteRev: null, lastPushedHash: null,
    mergeBaseContent: null, lastSyncAt: null, localDirty: false, localRevision: 0, accountId: 'alice', accountEmail: null,
    accountName: null, folderId: null, targetGeneration: 1, migrationStatus: 'pending' as const, migrationMessage: null, migrationSource: null,
  }
  const items: Record<string, object> = {
    '/drives/d/items/rivolo': { id: 'rivolo', name: 'Rivolo', eTag: 'r', folder: {}, parentReference: { driveId: 'd', id: 'root' } },
    '/drives/d/items/root': { id: 'root', name: 'root', eTag: 'x', folder: {}, parentReference: { driveId: 'd' } },
  }
  const updateOneDriveState = vi.fn(async () => state)
  const inventoryDays = vi.fn()
  const assertFolderAvailable = vi.fn(async () => { throw new Error('Personal already syncs with this OneDrive folder.') })
  const { prepareOneDriveNotebook } = createOneDriveMigration({
    graph: {
      resolveTarget: vi.fn(async () => ({ id: 'child', name: 'child', eTag: 'c', folder: {}, parentReference: { driveId: 'd', id: 'rivolo' } })),
      getItem: vi.fn(async (address: string) => items[address] ?? null),
      inventoryDays, downloadItem: vi.fn(), ensureDayParent: vi.fn(), ensureFolder: vi.fn(), graphRequest: vi.fn(),
      uploadDay: vi.fn(), deleteItem: vi.fn(), listChildren: vi.fn(),
    } as never,
    authorizedOneDriveFetch: vi.fn(),
    getOneDriveState: vi.fn(async () => state),
    updateOneDriveState,
    runOneDriveStateExclusive: vi.fn(),
    getJsonSetting: vi.fn(),
    setJsonSetting: vi.fn(),
    exportMarkdownFromDb: vi.fn(),
    saveRollbackBackup: vi.fn(),
    listAllDays: vi.fn(),
    runAtomicDatabaseMutation: vi.fn(),
    getPendingEditorDayIds: vi.fn(() => new Set<string>()),
    markSyncLocalDirty: vi.fn(),
    persistDailyCheckpoint: vi.fn(),
    assertFolderAvailable,
  } as never)

  await expect(prepareOneDriveNotebook()).rejects.toThrow('Personal already syncs')
  expect(assertFolderAvailable).toHaveBeenCalledWith('/drives/d/items/child', ['/drives/d/items/rivolo', '/drives/d/items/root'])
  expect(updateOneDriveState).not.toHaveBeenCalledWith(expect.objectContaining({ folderId: expect.anything() }))
  expect(inventoryDays).not.toHaveBeenCalled()
})

it('checks a folder saved before its containing folders were recorded, once', async () => {
  const { createOneDriveMigration } = await import('./oneDriveMigration')
  let state = {
    connected: true, filePath: 'https://contoso-my.sharepoint.com/:f:/g/personal/alice/child', lastRemoteRev: null, lastPushedHash: null,
    mergeBaseContent: null, lastSyncAt: null, localDirty: false, localRevision: 0, accountId: 'alice', accountEmail: null,
    accountName: null, folderId: '/drives/d/items/child', targetGeneration: 1, migrationStatus: 'complete' as const,
    migrationMessage: null, migrationSource: null, folderAncestors: undefined as string[] | undefined,
  }
  const items: Record<string, object> = {
    '/drives/d/items/child': { id: 'child', name: 'child', eTag: 'c', folder: {}, parentReference: { driveId: 'd', id: 'rivolo' } },
    '/drives/d/items/rivolo': { id: 'rivolo', name: 'Rivolo', eTag: 'r', folder: {}, parentReference: { driveId: 'd' } },
  }
  const getItem = vi.fn(async (address: string) => items[address] ?? null)
  const updateOneDriveState = vi.fn(async (patch: object) => { state = { ...state, ...patch }; return state })
  let refuse = true
  const assertFolderAvailable = vi.fn(async () => { if (refuse) throw new Error('Personal already syncs with this OneDrive folder.') })
  const { prepareOneDriveNotebook } = createOneDriveMigration({
    graph: { getItem, resolveTarget: vi.fn(), inventoryDays: vi.fn(), downloadItem: vi.fn(), ensureDayParent: vi.fn(), ensureFolder: vi.fn(),
      graphRequest: vi.fn(), uploadDay: vi.fn(), deleteItem: vi.fn(), listChildren: vi.fn() } as never,
    getOneDriveState: vi.fn(async () => state),
    updateOneDriveState,
    getPendingEditorDayIds: vi.fn(() => new Set<string>()),
    assertFolderAvailable,
  } as never)

  await expect(prepareOneDriveNotebook()).rejects.toThrow('Personal already syncs')
  expect(assertFolderAvailable).toHaveBeenCalledWith('/drives/d/items/child', ['/drives/d/items/rivolo'])
  expect(state.folderAncestors).toBeUndefined()

  refuse = false
  await expect(prepareOneDriveNotebook()).resolves.toMatchObject({ folder: '/drives/d/items/child' })
  expect(state.folderAncestors).toEqual(['/drives/d/items/rivolo'])
  const lookups = getItem.mock.calls.length
  await prepareOneDriveNotebook()
  expect(getItem).toHaveBeenCalledTimes(lookups)
})

it('does not save a folder chain cut short by a passing Graph error', async () => {
  const { createOneDriveMigration } = await import('./oneDriveMigration')
  let state = {
    connected: true, filePath: '/Team', lastRemoteRev: null, lastPushedHash: null, mergeBaseContent: null, lastSyncAt: null,
    localDirty: false, localRevision: 0, accountId: 'alice', accountEmail: null, accountName: null, folderId: '/drives/d/items/team',
    targetGeneration: 1, migrationStatus: 'complete' as const, migrationMessage: null, migrationSource: null,
    folderAncestors: undefined as string[] | undefined,
  }
  let parentFails: number | null = 503
  const getItem = vi.fn(async (address: string) => {
    if (address === '/drives/d/items/team') return { id: 'team', name: 'Team', eTag: 't', folder: {}, parentReference: { driveId: 'd', id: 'shared' } }
    if (parentFails) throw Object.assign(new Error('OneDrive request failed'), { status: parentFails })
    return { id: 'shared', name: 'Shared', eTag: 's', folder: {}, parentReference: { driveId: 'd' } }
  })
  const updateOneDriveState = vi.fn(async (patch: object) => { state = { ...state, ...patch }; return state })
  const { prepareOneDriveNotebook } = createOneDriveMigration({
    graph: { getItem, resolveTarget: vi.fn(), inventoryDays: vi.fn(), downloadItem: vi.fn(), ensureDayParent: vi.fn(), ensureFolder: vi.fn(),
      graphRequest: vi.fn(), uploadDay: vi.fn(), deleteItem: vi.fn(), listChildren: vi.fn() } as never,
    getOneDriveState: vi.fn(async () => state),
    updateOneDriveState,
    getPendingEditorDayIds: vi.fn(() => new Set<string>()),
    assertFolderAvailable: vi.fn(async () => undefined),
  } as never)

  await expect(prepareOneDriveNotebook()).rejects.toThrow('OneDrive request failed')
  expect(state.folderAncestors).toBeUndefined()

  // A folder this account may not read ends the chain where access ends.
  parentFails = 403
  await prepareOneDriveNotebook()
  expect(state.folderAncestors).toEqual(['/drives/d/items/shared'])
})
