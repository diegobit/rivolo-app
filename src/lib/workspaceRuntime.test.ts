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

it('stops a sync run before any request when the device sign-in belongs to another account', async () => {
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
  const { useWorkspaceStore, getWorkspaceProviders, recordProviderSignIn, assertWorkspaceCanSync } = await loadRuntime()
  const { pushToSyncAndRefresh, pullFromSyncAndRefresh } = await import('../store/syncActions')
  await useWorkspaceStore.getState().initialize()
  const personalId = useWorkspaceStore.getState().activeId
  await useWorkspaceStore.getState().selectView('team')
  const teamId = useWorkspaceStore.getState().activeId

  const personal = getWorkspaceProviders(personalId)
  await personal.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: '/Rivolo/inbox.md' })
  await personal.sync.setActiveProviderId('dropbox')
  recordProviderSignIn('dropbox', 'alice')
  await expect(assertWorkspaceCanSync(personalId)).resolves.toBeUndefined()

  // Team signs in to Dropbox as Bob, which replaces the shared sign-in.
  const team = getWorkspaceProviders(teamId)
  await team.dropboxState.updateDropboxState({ connected: true, accountId: 'bob', filePath: '/Team/inbox.md' })
  await team.sync.setActiveProviderId('dropbox')
  recordProviderSignIn('dropbox', 'bob')

  await expect(pushToSyncAndRefresh(false, personalId)).rejects.toThrow('Reconnect Personal')
  expect(fetchSpy).not.toHaveBeenCalled()
  await expect(assertWorkspaceCanSync(teamId)).resolves.toBeUndefined()

  // A sign-in whose account could not be confirmed pauses both notebooks.
  recordProviderSignIn('dropbox', null)
  await expect(pullFromSyncAndRefresh()).rejects.toThrow('could not confirm which Dropbox account')
  expect(fetchSpy).not.toHaveBeenCalled()
})
