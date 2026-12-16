// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'

let storage: Storage
let storageValues: Map<string, string>

const enhanceWindow = () => {
  const events = new EventTarget()
  storageValues = new Map()
  Object.assign(window, {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    localStorage: {
      getItem: (key: string) => storageValues.get(key) ?? null,
      setItem: (key: string, value: string) => { storageValues.set(key, String(value)) },
      removeItem: (key: string) => { storageValues.delete(key) },
      clear: () => { storageValues.clear() },
    },
  })
}

const dispatchRegistryChange = (revision: number) => {
  const event = new Event('storage') as Event & { key: string; newValue: string }
  event.key = 'rivolo.workspaces.revision'
  event.newValue = JSON.stringify({ sourceTabId: 'other-tab', revision })
  window.dispatchEvent(event)
}

beforeEach(async () => {
  storage = await createStorage()
  enhanceWindow()
  vi.stubGlobal('BroadcastChannel', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  closeStorage(storage)
})

describe('cross-tab workspace registry sync', () => {
  it('broadcasts registry changes and refreshes another tab from the stored revision', async () => {
    const tabA = await import('./workspaceRegistry')
    const created = await tabA.createCustomWorkspace({ name: 'Work' })
    const workId = created.workspaces[1].id
    expect(storageValues.get('rivolo.workspaces.revision')).toContain('"revision":1')

    vi.resetModules()
    const tabB = await import('./workspaceRegistry')
    const seen: Array<{ revision: number; name: string }> = []
    const stop = tabB.subscribeWorkspaceRegistryChanges((registry) => {
      seen.push({ revision: registry.revision, name: registry.workspaces[1].name })
    })
    try {
      await tabA.updateCustomWorkspace(workId, { name: 'Studio' })
      dispatchRegistryChange(2)
      await vi.waitFor(() => expect(seen.at(-1)).toEqual({ revision: 2, name: 'Studio' }))
    } finally {
      stop()
    }
  })

  it('revalidates the registry before sync and disposes a workspace deleted in another tab', async () => {
    const runtime = await import('./workspaceRuntime')
    const registry = await import('./workspaceRegistry')
    await runtime.useWorkspaceStore.getState().initialize()
    const work = await runtime.useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
    const workStorage = runtime.getWorkspaceStorage(work.id)
    await workStorage.days.saveDay('2026-11-28', 'Work note')
    await workStorage.database.flushDatabaseSave()

    const remaining = await registry.removeCustomWorkspaceFromRegistry(work.id)
    dispatchRegistryChange(remaining.revision)

    await vi.waitFor(() =>
      expect(runtime.useWorkspaceStore.getState().registry?.workspaces.some((item) => item.id === work.id)).toBe(false))
    await vi.waitFor(async () => {
      await expect(workStorage.database.getDatabase()).rejects.toThrow('This workspace was deleted.')
    })
    await expect(runtime.assertWorkspaceCanSync(work.id)).rejects.toThrow('This workspace was removed')
  })

  it('refuses a stale delete and rejects persistence after another tab removes the workspace', async () => {
    const runtime = await import('./workspaceRuntime')
    const registry = await import('./workspaceRegistry')
    await runtime.useWorkspaceStore.getState().initialize()
    const work = await runtime.useWorkspaceStore.getState().createWorkspace({ name: 'Work' })
    const workStorage = runtime.getWorkspaceStorage(work.id)
    await workStorage.days.saveDay('2026-11-28', 'Persisted before removal')
    await workStorage.database.flushDatabaseSave()

    await registry.removeCustomWorkspaceFromRegistry(work.id)
    await expect(workStorage.database.flushDatabaseSave()).rejects.toThrow('This workspace was deleted.')
    await expect(runtime.useWorkspaceStore.getState().deleteWorkspace(work.id))
      .rejects.toThrow('Workspace not found.')
    expect((await registry.loadWorkspaceRegistry()).workspaces.some((item) => item.id === work.id)).toBe(false)
    await expect(workStorage.database.getDatabase()).rejects.toThrow('This workspace was deleted.')
  })
})
