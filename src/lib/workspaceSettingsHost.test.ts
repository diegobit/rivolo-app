// @vitest-environment node
import { get, set } from 'idb-keyval'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, reopenStorage, type Storage } from '../test/helpers/storage'

let storage: Storage

beforeEach(async () => {
  storage = await createStorage()
})

afterEach(() => {
  vi.unstubAllGlobals()
  closeStorage(storage)
})

describe('stable app-settings host', () => {
  it.each(['personal', 'team'] as const)(
    'preserves persisted app settings converting AIT v1 with legacyRole %s',
    async (legacyRole) => {
      await storage.settings.setSettings([
        ['appearance.theme', 'dark'],
        ['appearance.wallpaper', 'none'],
        ['llm.provider', 'anthropic'],
        ['llm.secrets', JSON.stringify({ anthropic: { apiKey: 'sk-ait' } })],
      ])
      await storage.db.flushDatabaseSave()
      await set('rivolo.workspaces.v1', {
        version: 1,
        legacyRole,
        secondaryId: 'secondary-id',
        personalColor: 'orange',
      })
      expect(await get('rivolo.workspaces.v2')).toBeUndefined()

      storage = await reopenStorage(storage)
      const { useWorkspaceStore, getAppSettingsStorage } = await import('./workspaceRuntime')
      await useWorkspaceStore.getState().initialize()
      const registry = useWorkspaceStore.getState().registry!
      expect(registry.settingsHostId).toBe('legacy')
      if (legacyRole === 'team') {
        // The original notebook is Team now, but it still owns app-wide settings.
        expect(registry.workspaces.map((workspace) => workspace.id)).toEqual(['secondary-id', 'legacy'])
      }

      const { useSettingsStore } = await import('../store/useSettingsStore')
      await useSettingsStore.getState().loadSettings()
      expect(useSettingsStore.getState()).toMatchObject({
        themePreference: 'dark',
        wallpaper: 'none',
        provider: 'anthropic',
      })
      expect(useSettingsStore.getState().llmSecrets.anthropic?.apiKey).toBe('sk-ait')
      expect(await getAppSettingsStorage().getSetting('appearance.theme')).toBe('dark')
    },
  )

  it('keeps settingsHostId unchanged when workspaces are reordered', async () => {
    const { useWorkspaceStore, getWorkspaceStorage } = await import('./workspaceRuntime')
    await useWorkspaceStore.getState().initialize()
    const legacy = getWorkspaceStorage('legacy')
    await legacy.settings.setSetting('appearance.theme', 'dark')
    const created = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })

    await useWorkspaceStore.getState().reorderWorkspaces([created.id, 'legacy'])
    const registry = useWorkspaceStore.getState().registry!
    expect(registry.workspaces.map((workspace) => workspace.id)).toEqual([created.id, 'legacy'])
    expect(registry.settingsHostId).toBe('legacy')
    expect(await getWorkspaceStorage(created.id).settings.getSetting('appearance.theme')).toBeNull()
    expect(await legacy.settings.getSetting('appearance.theme')).toBe('dark')
  })

  it('flushes a queued settings save into the survivor before deleting the host', async () => {
    const { useWorkspaceStore, getWorkspaceStorage } = await import('./workspaceRuntime')
    await useWorkspaceStore.getState().initialize()
    const created = await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
    const legacy = getWorkspaceStorage('legacy')

    let markStarted!: () => void
    let releaseBulk!: () => void
    const bulkStarted = new Promise<void>((resolve) => { markStarted = resolve })
    const bulkGate = new Promise<void>((resolve) => { releaseBulk = resolve })
    const bulk = legacy.database.runBulkDatabaseMutation(async () => {
      markStarted()
      await bulkGate
    })
    await bulkStarted

    const { useSettingsStore } = await import('../store/useSettingsStore')
    const save = useSettingsStore.getState().updateAiLanguage('it')
    let deleted = false
    const deletion = useWorkspaceStore.getState().deleteWorkspace('legacy').then(() => { deleted = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(deleted).toBe(false)

    releaseBulk()
    await bulk
    await Promise.all([save, deletion])
    expect(deleted).toBe(true)

    const remaining = useWorkspaceStore.getState().registry!
    expect(remaining.settingsHostId).toBe(created.id)
    expect(remaining.workspaces.map((workspace) => workspace.id)).toEqual([created.id])
    expect(await getWorkspaceStorage(created.id).settings.getSetting('ai.language')).toBe('it')
    expect(useSettingsStore.getState().aiLanguage).toBe('it')
  })
})
