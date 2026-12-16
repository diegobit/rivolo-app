// @vitest-environment node
import { get } from 'idb-keyval'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'
import { LEGACY_WORKSPACE_ID as legacyId } from './workspaceIds'

let storage: Storage

beforeEach(async () => {
  storage = await createStorage()
})

afterEach(() => {
  closeStorage(storage)
})

const loadRuntime = async () => {
  const runtime = await import('./workspaceRuntime')
  const { useDaysStore } = await import('../store/useDaysStore')
  const { useChatStore } = await import('../store/useChatStore')
  return { ...runtime, useDaysStore, useChatStore }
}

it('opens a single-notebook install in place without writing to IndexedDB', async () => {
  const { useWorkspaceStore } = await import('./workspaceRuntime')
  await useWorkspaceStore.getState().initialize()

  const state = useWorkspaceStore.getState()
  expect(state).toMatchObject({
    status: 'ready',
    view: legacyId,
    activeId: legacyId,
    error: null,
  })
  expect(state.registry?.workspaces).toEqual([{
    id: legacyId, key: 'personal', name: 'Personal', color: 'blue', icon: 'book', createdAt: 0,
  }])
  const { workspaceDatabaseKey } = await import('./db')
  expect(await get('rivolo.workspaces.v2')).toBeUndefined()
  expect(await get(workspaceDatabaseKey(legacyId))).toBeUndefined()
})

it('creates a second workspace, rejects a third, updates and reorders workspaces', async () => {
  const { useWorkspaceStore } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()

  const created = await useWorkspaceStore.getState().createWorkspace({
    name: 'Work',
    color: 'purple',
    icon: 'briefcase',
  })
  expect(created).toMatchObject({ key: 'work', name: 'Work', color: 'purple', icon: 'briefcase' })
  expect(created.id).not.toBe(legacyId)
  expect(useWorkspaceStore.getState().registry?.workspaces).toHaveLength(2)
  expect(useWorkspaceStore.getState().view).toBe(legacyId)

  await expect(useWorkspaceStore.getState().createWorkspace({ name: 'Third' }))
    .rejects.toThrow('at most 2')

  const updated = await useWorkspaceStore.getState().updateWorkspace(created.id, {
    name: 'Studio',
    color: 'teal',
    icon: 'compass',
  })
  expect(updated).toEqual({ ...created, name: 'Studio', color: 'teal', icon: 'compass' })
  expect(await (await import('./workspaceRegistry')).loadWorkspaceRegistry())
    .toEqual(useWorkspaceStore.getState().registry)

  await useWorkspaceStore.getState().reorderWorkspaces([created.id, legacyId])
  expect(useWorkspaceStore.getState().registry?.workspaces.map((workspace) => workspace.id))
    .toEqual([created.id, legacyId])
  expect(await (await import('./workspaceRegistry')).loadWorkspaceRegistry())
    .toEqual(useWorkspaceStore.getState().registry)
})

it('switches between workspaces and All and persists the tab view across reloads', async () => {
  const { useWorkspaceStore } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  expect(await useWorkspaceStore.getState().selectView('all')).toBe(false)
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })

  expect(await useWorkspaceStore.getState().selectView(work.id)).toBe(true)
  expect(useWorkspaceStore.getState()).toMatchObject({ view: work.id, activeId: work.id })
  expect(await useWorkspaceStore.getState().selectView('all')).toBe(true)
  expect(useWorkspaceStore.getState()).toMatchObject({ view: 'all', activeId: work.id })
  expect(await useWorkspaceStore.getState().selectView('missing')).toBe(false)
  expect(await useWorkspaceStore.getState().selectView('all')).toBe(true)

  vi.resetModules()
  const reloaded = await import('./workspaceRuntime')
  await reloaded.useWorkspaceStore.getState().initialize()
  expect(reloaded.useWorkspaceStore.getState()).toMatchObject({
    status: 'ready',
    view: 'all',
    activeId: work.id,
  })
  await reloaded.useWorkspaceStore.getState().selectView(legacyId)
  expect(reloaded.useWorkspaceStore.getState()).toMatchObject({ view: legacyId, activeId: legacyId })
})

it('runs leave hooks before showing another workspace and ignores stale stored workspace IDs', async () => {
  const { useWorkspaceStore, registerWorkspaceLeaveHook } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  const left: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const unregister = registerWorkspaceLeaveHook(async (workspaceId) => {
    left.push(workspaceId)
    await gate
  })
  const switching = useWorkspaceStore.getState().selectView(work.id)
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
  expect(useWorkspaceStore.getState()).toMatchObject({ activeId: legacyId, switching: true })
  release()
  expect(await switching).toBe(true)
  expect(left).toEqual([legacyId])
  expect(useWorkspaceStore.getState()).toMatchObject({ activeId: work.id, view: work.id })
  unregister()

  // A stored ID that was removed since the last visit falls back cleanly.
  window.sessionStorage.setItem('rivolo.workspace.view', 'deleted-workspace')
  window.sessionStorage.setItem('rivolo.workspace.activeId', 'deleted-workspace')
  vi.resetModules()
  const reloaded = await import('./workspaceRuntime')
  await reloaded.useWorkspaceStore.getState().initialize()
  expect(reloaded.useWorkspaceStore.getState()).toMatchObject({
    status: 'ready',
    view: legacyId,
    activeId: legacyId,
  })
})

it('keeps notes, drafts and chat isolated across workspace switches', async () => {
  const { useWorkspaceStore, getWorkspaceStorage, useDaysStore, useChatStore } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const legacy = getWorkspaceStorage(legacyId)
  await useDaysStore.getState().updateDayContent('2026-11-28', 'Personal draft', undefined, legacyId)
  await legacy.database.flushDatabaseSave()
  expect(useDaysStore.getState().days.find((day) => day.dayId === '2026-11-28')?.contentMd)
    .toBe('Personal draft')
  useChatStore.getState().setMessages([{ id: 'personal-message', role: 'user', content: 'Personal chat' }])

  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  const workStorage = getWorkspaceStorage(work.id)
  await useWorkspaceStore.getState().selectView(work.id)
  expect(useDaysStore.getState()).toMatchObject({ workspaceId: work.id, days: [] })
  expect(useChatStore.getState().messages).toEqual([])

  await useDaysStore.getState().updateDayContent('2026-11-28', 'Work draft', undefined, work.id)
  await workStorage.database.flushDatabaseSave()
  useChatStore.getState().setWorkspaceMessages(work.id, [{ id: 'work-message', role: 'assistant', content: 'Work chat' }])

  // A late write for the notebook just left lands in its own database only.
  await useDaysStore.getState().updateDayContent('2026-11-29', 'Late personal note', undefined, legacyId)
  expect(useDaysStore.getState().days.some((day) => day.dayId === '2026-11-29')).toBe(false)
  expect((await legacy.days.getDay('2026-11-29'))?.contentMd).toBe('Late personal note')
  expect((await workStorage.days.getDay('2026-11-28'))?.contentMd).toBe('Work draft')
  expect((await legacy.days.getDay('2026-11-28'))?.contentMd).toBe('Personal draft')

  useChatStore.getState().setWorkspaceMessages(legacyId, (messages) => [
    ...messages, { id: 'late', role: 'assistant', content: 'Reply for personal' },
  ])
  await useWorkspaceStore.getState().selectView(legacyId)
  expect(useDaysStore.getState()).toMatchObject({ workspaceId: legacyId, days: [] })
  expect(useChatStore.getState().messages.map((message) => message.id))
    .toEqual(['personal-message', 'late'])
  expect(useChatStore.getState().stashed[work.id]?.map((message) => message.id))
    .toEqual(['work-message'])
})

it('blocks overlapping Dropbox targets across workspaces, including daily folders', async () => {
  const {
    useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, findNotebookTargetConflict,
  } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  const personal = getWorkspaceProviders(legacyId)
  const team = getWorkspaceProviders(work.id)
  await personal.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: '/inbox.md' })
  await personal.sync.setActiveProviderId('dropbox')
  await team.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: null })
  await team.sync.setActiveProviderId('dropbox')

  // An empty path resolves to /inbox.md, so it collides with Personal.
  await expect(assertWorkspaceCanSync(work.id)).rejects.toThrow('Choose a separate folder for each workspace')
  // A day file inside Personal's daily folder is Personal's notebook too.
  expect(await findNotebookTargetConflict(
    'dropbox', '/inbox.rivolo-daily/2026/11/2026-11-29.md', work.id,
  )).toContain('Personal already syncs')
  await team.dropboxState.updateDropboxState({ filePath: '/inbox.rivolo-daily/2026/11/2026-11-29.md' })
  await expect(assertWorkspaceCanSync(work.id)).rejects.toThrow('Choose a separate folder for each workspace')

  // The same path in another Dropbox account is another notebook.
  await team.dropboxState.updateDropboxState({ accountId: 'bob', filePath: '/team.md' })
  expect(await findNotebookTargetConflict('dropbox', '/inbox.md', work.id)).toBeNull()
  await team.dropboxState.updateDropboxState({ accountId: 'alice', filePath: '/inbox.md' })
  await expect(assertWorkspaceCanSync(work.id)).rejects.toThrow('Choose a separate folder for each workspace')
  await team.dropboxState.updateDropboxState({ filePath: '/team.md' })
  await expect(assertWorkspaceCanSync(work.id)).resolves.toBeUndefined()
})

it('tells Google Drive notebooks apart by file ID and name, not by the shared Rivolo folder', async () => {
  const {
    useWorkspaceStore, getWorkspaceProviders, assertWorkspaceCanSync, findNotebookTargetConflict,
  } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  const personal = getWorkspaceProviders(legacyId)
  const team = getWorkspaceProviders(work.id)
  for (const providers of [personal, team]) {
    await providers.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'alice' })
    await providers.sync.setActiveProviderId('google-drive')
  }

  // Both would discover the default inbox.md in the same folder.
  await expect(assertWorkspaceCanSync(work.id)).rejects.toThrow('Choose a separate file name for each workspace')
  expect(await findNotebookTargetConflict('google-drive', 'Inbox.md', work.id)).toContain('Personal already syncs')
  expect(await findNotebookTargetConflict('google-drive', 'team.md', work.id)).toBeNull()

  // Two known files in the shared Rivolo folder are two notebooks.
  await personal.googleDriveState.updateGoogleDriveState({ fileId: 'file-personal', folderId: 'rivolo-folder' })
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-team', folderId: 'rivolo-folder', fileName: 'team.md' })
  await expect(assertWorkspaceCanSync(work.id)).resolves.toBeUndefined()
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-personal' })
  await expect(assertWorkspaceCanSync(work.id)).rejects.toThrow('Choose a separate file name for each workspace')

  // Drive allows two files with one name; their daily folders would collide.
  await team.googleDriveState.updateGoogleDriveState({ fileId: 'file-team', fileName: 'inbox.md' })
  await expect(assertWorkspaceCanSync(work.id)).rejects.toThrow('Choose a separate file name for each workspace')
})

it('deletes a workspace, removing its snapshot, backups and registry entry', async () => {
  const { useWorkspaceStore, getWorkspaceStorage } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  const workStorage = getWorkspaceStorage(work.id)
  await workStorage.days.saveDay('2026-11-28', 'Work note')
  await workStorage.database.flushDatabaseSave()
  await workStorage.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nWork backup')

  await expect(useWorkspaceStore.getState().deleteWorkspace('missing')).rejects.toThrow('not found')
  expect(useWorkspaceStore.getState().registry?.workspaces).toHaveLength(2)

  await useWorkspaceStore.getState().deleteWorkspace(work.id)
  expect(useWorkspaceStore.getState().registry?.workspaces.map((workspace) => workspace.id))
    .toEqual([legacyId])
  expect(useWorkspaceStore.getState()).toMatchObject({ view: legacyId, activeId: legacyId })
  const { workspaceDatabaseKey } = await import('./db')
  expect(await get(workspaceDatabaseKey(work.id))).toBeUndefined()
  expect(await get(`rivolo.import.rollbackBackups:${work.id}`)).toBeUndefined()
  expect(await (await import('./workspaceRegistry')).loadWorkspaceRegistry())
    .toEqual(useWorkspaceStore.getState().registry)

  await expect(useWorkspaceStore.getState().deleteWorkspace(legacyId)).rejects.toThrow('at least one')
})

it('deletes the original notebook when a second exists, collapsing All and honoring shared grants', async () => {
  const {
    useWorkspaceStore, getWorkspaceProviders, getWorkspaceStorage,
    useDaysStore, useChatStore, registerWorkspaceLeaveHook,
  } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })

  const legacy = getWorkspaceStorage(legacyId)
  await legacy.days.saveDay('2026-11-28', 'Legacy note')
  await legacy.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nLegacy backup')
  await legacy.database.flushDatabaseSave()
  useDaysStore.setState({
    workspaceId: legacyId,
    days: [{ dayId: '2026-11-28', humanTitle: '', contentMd: 'Legacy note', createdAt: 1, updatedAt: 1 }],
    activeDay: null,
    loaded: true,
  })
  useChatStore.setState({ messages: [{ id: 'legacy-message', role: 'user', content: 'Legacy chat' }] })

  const legacyProviders = getWorkspaceProviders(legacyId)
  const workProviders = getWorkspaceProviders(work.id)
  await legacyProviders.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'alice' })
  await legacyProviders.sync.setActiveProviderId('google-drive')
  await workProviders.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'alice' })
  await workProviders.sync.setActiveProviderId('google-drive')

  const leaveHook = vi.fn()
  const unregister = registerWorkspaceLeaveHook(leaveHook)
  const requests: Array<{ url: string; body: unknown; headers: Headers }> = []
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    requests.push({
      url: String(input),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      headers: new Headers(init.headers),
    })
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  })

  try {
    expect(await useWorkspaceStore.getState().selectView('all')).toBe(true)
    leaveHook.mockClear()
    await useWorkspaceStore.getState().deleteWorkspace(legacyId)

    expect(leaveHook).toHaveBeenCalledWith(legacyId)
    expect(requests.some((request) =>
      request.url === '/api/google-drive/disconnect' && (request.body as { keepGrant?: boolean }).keepGrant === true))
      .toBe(true)
    expect(useWorkspaceStore.getState()).toMatchObject({ view: work.id, activeId: work.id })
    expect(useWorkspaceStore.getState().registry?.workspaces.map((workspace) => workspace.id))
      .toEqual([work.id])
    expect(useDaysStore.getState()).toMatchObject({ workspaceId: work.id, days: [] })
    expect(useChatStore.getState().messages).toEqual([])
    expect(await get('single-note-db')).toBeUndefined()
    expect(await get('rivolo.import.rollbackBackups')).toBeUndefined()
    expect(await (await import('./workspaceRegistry')).loadWorkspaceRegistry())
      .toEqual(useWorkspaceStore.getState().registry)
  } finally {
    fetchSpy.mockRestore()
    unregister()
  }
})

it('keeps app-wide settings when deleting the initial workspace and reloads the settings store', async () => {
  const { useWorkspaceStore, getWorkspaceStorage } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const legacy = getWorkspaceStorage(legacyId)
  await legacy.settings.setSettings([
    ['appearance.theme', 'dark'],
    ['appearance.wallpaper', 'none'],
    ['llm.provider', 'anthropic'],
    ['llm.secrets', JSON.stringify({ anthropic: { apiKey: 'sk-test' } })],
    ['sync.state', JSON.stringify({ activeProvider: null })],
    ['dropbox.state', JSON.stringify({ connected: false, filePath: '/legacy.md' })],
    ['google-drive.state', JSON.stringify({ connected: false, fileName: 'legacy.md' })],
    ['google_drive.extra', 'legacy-only'],
    ['daily_sync.extra', 'legacy-only'],
  ])
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  const workStorage = getWorkspaceStorage(work.id)
  await workStorage.settings.setSettings([
    ['sync.state', JSON.stringify({ activeProvider: null })],
    ['dropbox.state', JSON.stringify({ connected: false, filePath: '/work.md' })],
    ['google-drive.state', JSON.stringify({ connected: false, fileName: 'work.md' })],
  ])

  await useWorkspaceStore.getState().deleteWorkspace(legacyId)

  expect(await workStorage.settings.getSetting('appearance.theme')).toBe('dark')
  expect(await workStorage.settings.getSetting('appearance.wallpaper')).toBe('none')
  expect(await workStorage.settings.getSetting('llm.provider')).toBe('anthropic')
  expect(await workStorage.settings.getJsonSetting('llm.secrets')).toEqual({
    anthropic: { apiKey: 'sk-test' },
  })
  // Sync bindings stay with their own notebook and are never copied.
  expect(await workStorage.settings.getJsonSetting('dropbox.state')).toMatchObject({ filePath: '/work.md' })
  expect(await workStorage.settings.getJsonSetting('google-drive.state')).toMatchObject({ fileName: 'work.md' })
  expect(await workStorage.settings.getSetting('google_drive.extra')).toBeNull()
  expect(await workStorage.settings.getSetting('daily_sync.extra')).toBeNull()

  const { useSettingsStore } = await import('../store/useSettingsStore')
  await vi.waitFor(() => {
    expect(useSettingsStore.getState()).toMatchObject({
      themePreference: 'dark',
      wallpaper: 'none',
      provider: 'anthropic',
    })
  })
  expect(useSettingsStore.getState().llmSecrets.anthropic?.apiKey).toBe('sk-test')
})

it('sends an OAuth callback to the workspace Settings tab without switching the Timeline', async () => {
  const { useWorkspaceStore, settingsPathForCallback } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  expect(await settingsPathForCallback(work.id)).toBe(
    '/settings?tab=workspaces&workspace=work#settings-sync',
  )
  expect(useWorkspaceStore.getState().activeId).toBe(legacyId)
})

it('rejects rollback backup writes after a workspace is deleted', async () => {
  const { useWorkspaceStore, getWorkspaceStorage } = await loadRuntime()
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  const workStorage = getWorkspaceStorage(work.id)

  await useWorkspaceStore.getState().deleteWorkspace(work.id)

  await expect(workStorage.backups.saveRollbackBackup('# 2026-04-01\nlate backup'))
    .rejects.toThrow(/deleted/i)
  expect(await workStorage.backups.listRollbackBackups()).toEqual([])
})

it('clears the deleting marker when a leave hook aborts deletion', async () => {
  const { useWorkspaceStore, registerWorkspaceLeaveHook } = await loadRuntime()
  const { isWorkspaceDeleting } = await import('./workspaceLifecycle')
  await useWorkspaceStore.getState().initialize()
  const work = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
  await useWorkspaceStore.getState().selectView(work.id)

  const unregister = registerWorkspaceLeaveHook(() => {
    throw new Error('save failed')
  })
  try {
    await expect(useWorkspaceStore.getState().deleteWorkspace(work.id)).rejects.toThrow('save failed')
    expect(isWorkspaceDeleting(work.id)).toBe(false)
    expect(useWorkspaceStore.getState().registry?.workspaces.map((item) => item.id)).toContain(work.id)
  } finally {
    unregister()
  }
})
