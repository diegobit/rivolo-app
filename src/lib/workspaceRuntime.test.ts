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

it('shares a provider sign-in only between notebooks bound to its verified account', async () => {
  const values = new Map<string, string>()
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
  const fetchSpy = vi.fn(async () => new Response('{}', { status: 500 }))
  vi.stubGlobal('fetch', fetchSpy)
  const runtime = await loadRuntime()
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, beginProviderSignIn, finishProviderSignIn, cancelProviderSignIn, failProviderSignIn, markProviderExchange } = runtime
  const { pushToSyncAndRefresh } = await import('../store/syncActions')
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  const team = getWorkspaceProviders(teamId)

  await personal.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: '/Rivolo/personal.md' })
  await personal.sync.setActiveProviderId('dropbox')
  await team.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: '/Team/notes.md' })
  await team.sync.setActiveProviderId('dropbox')

  // Shared without a verified sign-in record: nothing syncs.
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('could not confirm which Dropbox account')

  // One verified account for both notebooks may be shared.
  finishProviderSignIn('dropbox', beginProviderSignIn('dropbox'), 'alice')
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()

  // While a sign-in is in progress the new token could belong to anyone.
  const abandoned = beginProviderSignIn('dropbox')
  await expect(assertWorkspaceCanSync(personalId)).rejects.toThrow('Finish signing in to Dropbox')
  cancelProviderSignIn('dropbox', abandoned)
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()

  // Cancelling one sign-in does not release another still in progress.
  const first = beginProviderSignIn('dropbox')
  const second = beginProviderSignIn('dropbox')
  cancelProviderSignIn('dropbox', first)
  await expect(assertWorkspaceCanSync(personalId)).rejects.toThrow('Finish signing in to Dropbox')
  cancelProviderSignIn('dropbox', second)
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()

  // Team signs in as Bob: neither notebook reaches the shared sign-in.
  const bobSignIn = beginProviderSignIn('dropbox')
  await team.dropboxState.updateDropboxState({ accountId: 'bob' })
  finishProviderSignIn('dropbox', markProviderExchange('dropbox', bobSignIn), 'bob')
  await expect(pushToSyncAndRefresh(false, personalId)).rejects.toThrow('Reconnect Personal')
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('another account than Personal uses')

  // Team disconnects and keeps the sign-in because Personal still uses it.
  // Personal is alone now, yet the sign-in still belongs to Bob.
  await team.sync.disconnectProvider('dropbox', { keepConnection: true })
  await expect(pushToSyncAndRefresh(false, personalId)).rejects.toThrow('Reconnect Dropbox in Personal')
  finishProviderSignIn('dropbox', beginProviderSignIn('dropbox'), 'alice')
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()

  // Two exchanges overlapped: which credential the server kept is unknown,
  // whatever order their account lookups finished in.
  const fromTab = markProviderExchange('dropbox', beginProviderSignIn('dropbox'))
  const fromPopup = markProviderExchange('dropbox', beginProviderSignIn('dropbox'))
  finishProviderSignIn('dropbox', fromTab, 'alice')
  await expect(assertWorkspaceCanSync(personalId)).rejects.toThrow('Finish signing in to Dropbox')
  finishProviderSignIn('dropbox', fromPopup, 'bob')
  await expect(assertWorkspaceCanSync(personalId)).rejects.toThrow('could not confirm which Dropbox account')
  finishProviderSignIn('dropbox', beginProviderSignIn('dropbox'), 'alice')

  // A cancel after the exchange cannot bring the previous account back.
  const exchanged = markProviderExchange('dropbox', beginProviderSignIn('dropbox'))
  cancelProviderSignIn('dropbox', exchanged)
  await expect(assertWorkspaceCanSync(personalId)).rejects.toThrow('could not confirm which Dropbox account')
  finishProviderSignIn('dropbox', beginProviderSignIn('dropbox'), 'alice')

  // A sign-in that fails after its code exchange may have replaced the
  // credential, so the account behind it is unknown.
  failProviderSignIn('dropbox', markProviderExchange('dropbox', beginProviderSignIn('dropbox')))
  await expect(pushToSyncAndRefresh(false, personalId)).rejects.toThrow('could not confirm which Dropbox account')
  expect(fetchSpy).not.toHaveBeenCalled()
})

it('does not start a sign-in whose pause cannot be stored, and treats unreadable storage as unknown', async () => {
  const values = new Map<string, string>([['rivolo.connection-account.dropbox', 'alice']])
  let writable = true
  let readable = true
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => { if (!readable) throw new Error('blocked'); return values.get(key) ?? null },
      setItem: (key: string, value: string) => { if (!writable) throw new Error('quota'); values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
  const { useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, beginProviderSignIn, markProviderExchange } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  const personal = getWorkspaceProviders(personalId)
  await personal.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: '/Rivolo/personal.md' })
  await personal.sync.setActiveProviderId('dropbox')
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()

  writable = false
  expect(() => beginProviderSignIn('dropbox')).toThrow('could not save the sign-in state')
  expect(() => markProviderExchange('dropbox', null)).toThrow('could not save the sign-in state')
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()

  readable = false
  await expect(assertWorkspaceCanSync(personalId)).rejects.toThrow('could not confirm which Dropbox account')
})

it('tells Google Drive notebooks apart by file, not by the shared Rivolo folder', async () => {
  const values = new Map<string, string>([['rivolo.connection-account.google-drive', 'alice']])
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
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
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate folder for each workspace')
  expect(await findNotebookTargetConflict('google-drive', 'Inbox.md')).toContain('Personal already syncs')
  expect(await findNotebookTargetConflict('google-drive', 'team.md')).toBeNull()

  // Two known files in the shared Rivolo folder are two notebooks.
  await personal.googleDriveState.updateGoogleDriveState({ fileId: 'file-personal', folderId: 'rivolo-folder' })
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-team', folderId: 'rivolo-folder', fileName: 'team.md' })
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-personal' })
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate folder for each workspace')

  // Drive allows two files with one name; their daily folders would collide.
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-team', fileName: 'inbox.md' })
  await expect(assertWorkspaceCanSync(teamId)).rejects.toThrow('Choose a separate folder for each workspace')
})

it('treats an empty Dropbox path as the default file it will resolve to', async () => {
  const values = new Map<string, string>([['rivolo.connection-account.dropbox', 'alice']])
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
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
})

it('waits for the other folder before syncing a OneDrive sharing link, and relays only their own provider', async () => {
  const values = new Map<string, string>([['rivolo.connection-account.onedrive', 'alice']])
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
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
  const values = new Map<string, string>([['rivolo.connection-account.onedrive', 'alice']])
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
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
  const values = new Map<string, string>([['rivolo.connection-account.onedrive', 'alice']])
  Object.assign(window, {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    },
  })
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
