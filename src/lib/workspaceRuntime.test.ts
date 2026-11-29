// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'

let storage: Storage

beforeEach(async () => {
  storage = await createStorage()
  vi.stubEnv('VITE_APP_IDENTITY', 'ait')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  closeStorage(storage)
})

const loadRuntime = async () => {
  const runtime = await import('./workspaceRuntime')
  const { useDaysStore } = await import('../store/useDaysStore')
  return { ...runtime, useDaysStore }
}

it('starts a blank installation in Personal on the original notebook', async () => {
  const { useWorkspaceStore } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()

  const state = useWorkspaceStore.getState()
  expect(state.status).toBe('ready')
  expect(state.registry?.legacyRole).toBe('personal')
  expect(state.view).toBe('personal')
  expect(state.activeId).toBe(storage.db.LEGACY_WORKSPACE_ID)
})

it('keeps a populated notebook open until its owner names its workspace', async () => {
  const day = '2026-11-28'
  await storage.repository.saveDay(day, 'Existing team note')
  await storage.db.flushDatabaseSave()
  const { useWorkspaceStore, getWorkspaceStorage } = await loadRuntime()

  await useWorkspaceStore.getState().initialize()
  expect(useWorkspaceStore.getState().status).toBe('needs-role')
  expect(useWorkspaceStore.getState().activeId).toBe(storage.db.LEGACY_WORKSPACE_ID)
  expect(await useWorkspaceStore.getState().selectView('personal')).toBe(false)

  await useWorkspaceStore.getState().assignLegacyRole('team')
  const named = useWorkspaceStore.getState()
  expect(named).toMatchObject({ status: 'ready', view: 'team', activeId: storage.db.LEGACY_WORKSPACE_ID })

  expect(await useWorkspaceStore.getState().selectView('personal')).toBe(true)
  const personalId = useWorkspaceStore.getState().activeId
  expect(personalId).toBe(named.registry?.secondaryId)
  expect(await getWorkspaceStorage(personalId).days.getDay(day)).toBeNull()
  expect((await storage.repository.getDay(day))?.contentMd).toBe('Existing team note')
})

it('finishes the left notebook’s writes before showing another one', async () => {
  const day = '2026-11-28'
  const { useWorkspaceStore, useDaysStore, getWorkspaceStorage, registerWorkspaceLeaveHook } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId

  // A save queued in Personal resolves only after the switch has started.
  let releaseSave!: () => void
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve })
  const leftWhileShown: string[] = []
  registerWorkspaceLeaveHook(async (workspaceId) => {
    leftWhileShown.push(`${workspaceId}:${useWorkspaceStore.getState().activeId}`)
    await saveGate
  })
  const save = useDaysStore.getState().updateDayContent(day, 'Personal draft', undefined, personalId)
  const switching = useWorkspaceStore.getState().selectView('team')
  // Let snapshot writes and IndexedDB settle; only the leave hook may hold the switch.
  for (let turn = 0; turn < 20; turn += 1) {
    await vi.advanceTimersByTimeAsync(50)
    await new Promise((resolve) => setImmediate(resolve))
  }
  expect(useWorkspaceStore.getState()).toMatchObject({ activeId: personalId, switching: true })
  releaseSave()
  await Promise.all([save, switching])

  const teamId = useWorkspaceStore.getState().activeId
  expect(teamId).not.toBe(personalId)
  expect(leftWhileShown).toEqual([`${personalId}:${personalId}`])
  expect((await getWorkspaceStorage(personalId).days.getDay(day))?.contentMd).toBe('Personal draft')
  expect(await getWorkspaceStorage(teamId).days.getDay(day)).toBeNull()
  // The visible timeline now belongs to Team and never received the Personal day.
  expect(useDaysStore.getState()).toMatchObject({ workspaceId: teamId, days: [] })
})

it('saves editor drafts before sync drains, whatever order they registered in', async () => {
  const { useWorkspaceStore, registerWorkspaceLeaveHook } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const order: string[] = []
  registerWorkspaceLeaveHook(() => { order.push('sync') }, 'sync')
  registerWorkspaceLeaveHook(() => { order.push('editor') })

  await useWorkspaceStore.getState().selectView('team')
  expect(order).toEqual(['editor', 'sync'])
})

it('reopens All on the same writable notebook after a reload', async () => {
  const runtime = await loadRuntime()
  await runtime.useWorkspaceStore.getState().initialize()
  await runtime.useWorkspaceStore.getState().selectView('team')
  const teamId = runtime.useWorkspaceStore.getState().activeId
  await runtime.useWorkspaceStore.getState().selectView('all')
  await runtime.getWorkspaceStorage(teamId).database.flushDatabaseSave()

  vi.resetModules()
  const reloaded = await import('./workspaceRuntime')
  await reloaded.useWorkspaceStore.getState().initialize()
  expect(reloaded.useWorkspaceStore.getState()).toMatchObject({ status: 'ready', view: 'all', activeId: teamId })
})

it('makes the original notebook reconnect when the old shared sign-in was last made for another account', async () => {
  const values = new Map<string, string>()
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
  const runtime = await loadRuntime()
  await runtime.useWorkspaceStore.getState().initialize()
  const legacy = runtime.getWorkspaceProviders(storage.db.LEGACY_WORKSPACE_ID)
  await legacy.dropboxState.updateDropboxState({ connected: true, accountId: 'alice' })
  await legacy.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  await runtime.getWorkspaceStorage(storage.db.LEGACY_WORKSPACE_ID).database.flushDatabaseSave()
  // An earlier build recorded who signed in last on each shared sign-in:
  // Team as Bob on Dropbox, Alice herself on OneDrive.
  values.set('rivolo.connection-account.dropbox', 'bob')
  values.set('rivolo.connection-account.onedrive', 'alice')

  vi.resetModules()
  const reloaded = await import('./workspaceRuntime')
  await reloaded.useWorkspaceStore.getState().initialize()
  const providers = reloaded.getWorkspaceProviders(storage.db.LEGACY_WORKSPACE_ID)
  expect((await providers.dropboxState.getDropboxState()).connected).toBe(false)
  expect((await providers.oneDriveState.getOneDriveState()).connected).toBe(true)
  expect([...values.keys()].filter((key) => key.startsWith('rivolo.connection-account.'))).toEqual([])
})

it('saves the open editor before All reads the same notebook', async () => {
  const { useWorkspaceStore, registerWorkspaceLeaveHook } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  const flushed: string[] = []
  registerWorkspaceLeaveHook((workspaceId) => { flushed.push(workspaceId) })

  await useWorkspaceStore.getState().selectView('all')
  expect(flushed).toEqual([personalId])
  expect(useWorkspaceStore.getState()).toMatchObject({ view: 'all', activeId: personalId })

  // Leaving All for an editor has nothing to save.
  await useWorkspaceStore.getState().selectView('personal')
  expect(flushed).toEqual([personalId])
})

it('lets both workspaces sync with one provider and account, each on its own sign-in', async () => {
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, isProviderAccountSharedWithOtherWorkspace } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  const team = getWorkspaceProviders(teamId)
  await personal.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'alice', fileName: 'personal.md' })
  await personal.sync.setActiveProviderId('google-drive')
  await team.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'alice', fileName: 'team.md' })
  await team.sync.setActiveProviderId('google-drive')

  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()

  // Google revokes a grant for the whole account: disconnecting Team keeps it
  // while Personal still uses that account, and not once it uses another.
  expect(await isProviderAccountSharedWithOtherWorkspace(teamId, 'google-drive')).toBe(true)
  await personal.googleDriveState.updateGoogleDriveState({ accountId: 'bob' })
  expect(await isProviderAccountSharedWithOtherWorkspace(teamId, 'google-drive')).toBe(false)
  // A reconnect whose account is not yet known may be the same account: keep.
  await team.googleDriveState.updateGoogleDriveState({ accountId: null })
  expect(await isProviderAccountSharedWithOtherWorkspace(teamId, 'google-drive')).toBe(true)
  await team.googleDriveState.updateGoogleDriveState({ accountId: 'alice' })
  await personal.googleDriveState.updateGoogleDriveState({ connected: false, accountId: 'alice' })
  expect(await isProviderAccountSharedWithOtherWorkspace(teamId, 'google-drive')).toBe(false)
})

it('tells Google Drive notebooks apart by file, not by the shared Rivolo folder', async () => {
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, findNotebookTargetConflict } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  const team = getWorkspaceProviders(teamId)
  for (const providers of [personal, team]) {
    await providers.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'alice' })
    await providers.sync.setActiveProviderId('google-drive')
  }

  // Both would discover the default inbox.md in the same folder.
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate file name for each workspace')
  expect(await findNotebookTargetConflict('google-drive', 'Inbox.md')).toContain('Personal already syncs')
  expect(await findNotebookTargetConflict('google-drive', 'team.md')).toBeNull()

  // Two known files in the shared Rivolo folder are two notebooks.
  await personal.googleDriveState.updateGoogleDriveState({ fileId: 'file-personal', folderId: 'rivolo-folder' })
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-team', folderId: 'rivolo-folder', fileName: 'team.md' })
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-personal' })
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate file name for each workspace')

  // Drive allows two files with one name; their daily folders would collide.
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-team', fileName: 'inbox.md' })
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate file name for each workspace')
})

it('treats an empty Dropbox path as the default file it will resolve to', async () => {
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, findNotebookTargetConflict } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  const team = getWorkspaceProviders(teamId)
  await personal.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: '/inbox.md' })
  await personal.sync.setActiveProviderId('dropbox')
  await team.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: null })
  await team.sync.setActiveProviderId('dropbox')
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate folder for each workspace')

  // A day file inside Personal's daily folder is Personal's notebook too.
  const dayFile = '/inbox.rivolo-daily/2026/11/2026-11-29.md'
  expect(await findNotebookTargetConflict('dropbox', dayFile, teamId)).toContain('Personal already syncs')
  await team.dropboxState.updateDropboxState({ filePath: dayFile })
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate folder for each workspace')

  // The same path in another Dropbox account is another notebook.
  await team.dropboxState.updateDropboxState({ accountId: 'bob', filePath: '/team.md' })
  expect(await findNotebookTargetConflict('dropbox', '/inbox.md', teamId)).toBeNull()
  await team.dropboxState.updateDropboxState({ filePath: '/inbox.md' })
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()
})

it('waits for the other folder before syncing a OneDrive sharing link, and relays only their own provider', async () => {
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  const team = getWorkspaceProviders(teamId)
  await personal.oneDriveState.updateOneDriveFilePath('/Rivolo')
  await personal.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  await personal.sync.setActiveProviderId('onedrive')
  await team.oneDriveState.updateOneDriveFilePath('https://contoso-my.sharepoint.com/:f:/g/personal/alice/rivolo')
  await team.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  await team.sync.setActiveProviderId('onedrive')

  // The link may name Personal's /Rivolo: Team waits for Personal's folder.
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Personal has to sync once before Team can')
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()

  // Personal resolved its folder; the link resolves to the same one.
  await personal.oneDriveState.updateOneDriveState({ folderId: '/drives/d/items/rivolo' })
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()
  await team.oneDriveState.updateOneDriveState({ folderId: '/drives/d/items/rivolo' })
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate folder for each workspace')

  // A link to a folder inside Personal's folder is caught by ancestry.
  await expect(assertWorkspaceCanSync(teamId, 'onedrive', { ids: ['/drives/d/items/child'], ancestors: ['/drives/d/items/rivolo', '/drives/d/items/root'] }))
    .rejects.toThrow('Choose a separate folder for each workspace')
  await expect(assertWorkspaceCanSync(teamId, 'onedrive', { ids: ['/drives/d/items/team'], ancestors: ['/drives/d/items/root'] })).resolves.toBeUndefined()

  // A delayed OneDrive relay stops once the notebook syncs elsewhere.
  await team.oneDriveState.updateOneDriveState({ folderId: '/drives/d/items/team' })
  await expect(assertWorkspaceCanSync(teamId, 'onedrive')).resolves.toBeUndefined()
  await team.sync.setActiveProviderId('dropbox')
  await expect(assertWorkspaceCanSync(teamId, 'onedrive')).rejects.toThrow('no longer syncs with OneDrive')
})

it('lets two OneDrive sharing links resolve in turn, and does not wait on an expired sibling', async () => {
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  const team = getWorkspaceProviders(teamId)
  await personal.oneDriveState.updateOneDriveFilePath('https://contoso-my.sharepoint.com/:f:/g/personal/alice/mine')
  await personal.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  await personal.sync.setActiveProviderId('onedrive')
  await team.oneDriveState.updateOneDriveFilePath('https://contoso-my.sharepoint.com/:f:/g/personal/team/shared')
  await team.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  await team.sync.setActiveProviderId('onedrive')
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()

  // Personal now uses a plain path but its sign-in expired: Team does not wait.
  await personal.oneDriveState.updateOneDriveFilePath('/Rivolo')
  await personal.oneDriveState.updateOneDriveState({ connected: false })
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()
})

it('records the Agent access owner before enabling, and hides it when storage fails', async () => {
  const values = new Map<string, string>()
  let writable = true
  let readable = true
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => { if (!readable) throw new Error('blocked'); return values.get(key) ?? null },
      setItem: (key: string, value: string) => { if (!writable) throw new Error('quota'); values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
  const { agentAccessWorkspaceId, claimAgentAccessWorkspace } = await loadRuntime()
  // A profile from before workspaces belongs to the original notebook.
  expect(agentAccessWorkspaceId()).toBe(storage.db.LEGACY_WORKSPACE_ID)

  const restore = claimAgentAccessWorkspace('team-id')
  expect(agentAccessWorkspaceId()).toBe('team-id')
  restore()
  expect(agentAccessWorkspaceId()).toBe(storage.db.LEGACY_WORKSPACE_ID)

  // A failed enable in one tab does not undo another tab's later claim.
  const restoreTeam = claimAgentAccessWorkspace('team-id')
  claimAgentAccessWorkspace('personal-id')
  restoreTeam()
  expect(agentAccessWorkspaceId()).toBe('personal-id')

  writable = false
  expect(() => claimAgentAccessWorkspace('team-id')).toThrow('could not save which workspace owns Agent access')
  readable = false
  expect(agentAccessWorkspaceId()).toBeNull()
})

it('lets an unconnected Team notebook take notes only once it has some or connects', async () => {
  const { useWorkspaceStore, getWorkspaceProviders, getWorkspaceStorage, assertWorkspaceTakesNotes } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId

  // Checked when the write lands: Team may have disconnected since.
  await expect(assertWorkspaceTakesNotes(teamId)).rejects.toThrow('Connect the Team notebook')
  await expect(assertWorkspaceTakesNotes(personalId)).resolves.toBeUndefined()

  await getWorkspaceProviders(teamId).sync.setActiveProviderId('onedrive')
  await expect(assertWorkspaceTakesNotes(teamId)).resolves.toBeUndefined()
  await getWorkspaceProviders(teamId).sync.setActiveProviderId(null)
  await expect(assertWorkspaceTakesNotes(teamId)).rejects.toThrow('Connect the Team notebook')

  // Local Team notes from before stay editable.
  await getWorkspaceStorage(teamId).days.saveDay('2026-11-29', 'Earlier team note')
  await expect(assertWorkspaceTakesNotes(teamId)).resolves.toBeUndefined()
})

it('pauses sync in a tab still asking for a role once another tab sets up workspaces', async () => {
  await storage.repository.saveDay('2026-11-28', 'Existing note')
  await storage.db.flushDatabaseSave()
  const { useWorkspaceStore, assertWorkspaceCanSync } = await loadRuntime()
  const { initializeWorkspaceRegistry } = await import('./workspaceRegistry')
  await useWorkspaceStore.getState().initialize()
  expect(useWorkspaceStore.getState().status).toBe('needs-role')
  await expect(assertWorkspaceCanSync(storage.db.LEGACY_WORKSPACE_ID)).resolves.toBeUndefined()

  // The other tab writes the registry straight to IndexedDB.
  await initializeWorkspaceRegistry('team')
  await expect(assertWorkspaceCanSync(storage.db.LEGACY_WORKSPACE_ID)).rejects.toThrow('Reload this tab')
})

it('refuses two notebooks on the same or nested target of one account', async () => {
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, findNotebookTargetConflict } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  await personal.oneDriveState.updateOneDriveFilePath('/Rivolo')
  await personal.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  await personal.sync.setActiveProviderId('onedrive')

  expect(await findNotebookTargetConflict('onedrive', '/Rivolo/Team')).toContain('Personal already syncs with this OneDrive folder')
  expect(await findNotebookTargetConflict('onedrive', '/rivolo')).toContain('Personal already syncs')
  expect(await findNotebookTargetConflict('onedrive', '/Team')).toBeNull()

  const team = getWorkspaceProviders(teamId)
  await team.oneDriveState.updateOneDriveFilePath('/Rivolo/Shared')
  await team.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  await team.sync.setActiveProviderId('onedrive')
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate folder for each workspace')
})
