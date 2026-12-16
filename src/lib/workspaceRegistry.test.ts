// @vitest-environment node
import { get, set } from 'idb-keyval'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'

let storage: Storage
beforeEach(async () => { storage = await createStorage() })
afterEach(() => { closeStorage(storage) })

const registry = () => import('./workspaceRegistry')

describe('customizable workspace registry', () => {
  it('returns a virtual default without writing to storage until the first change', async () => {
    const { loadWorkspaceRegistry } = await registry()
    expect(await loadWorkspaceRegistry()).toEqual({
      version: 2,
      revision: 0,
      settingsHostId: 'legacy',
      workspaces: [{
        id: 'legacy',
        key: 'personal',
        name: 'Personal',
        color: 'blue',
        icon: 'book',
        createdAt: 0,
      }],
    })
    expect(await get('rivolo.workspaces.v2')).toBeUndefined()
  })

  it('normalizes names into unique workspace keys without allowing the all view key', async () => {
    const { createWorkspaceKey } = await registry()
    expect(createWorkspaceKey('My Notes!', [])).toBe('my-notes')
    expect(createWorkspaceKey('  Café  ', [])).toBe('cafe')
    expect(createWorkspaceKey('all', [])).toBe('workspace')
    expect(createWorkspaceKey('!!!', [])).toBe('workspace')
    expect(createWorkspaceKey('Work', ['work'])).toBe('work-2')
    expect(createWorkspaceKey('Work', ['work', 'work-2'])).toBe('work-3')
    expect(createWorkspaceKey('a'.repeat(50), [])).toHaveLength(32)
  })

  it('creates an empty workspace snapshot and persists the materialized registry atomically', async () => {
    const { createCustomWorkspace, loadWorkspaceRegistry } = await registry()
    const created = await createCustomWorkspace({ name: ' Studio ' })

    expect(created.workspaces).toHaveLength(2)
    expect(created.workspaces[0]).toEqual({
      id: 'legacy', key: 'personal', name: 'Personal', color: 'blue', icon: 'book', createdAt: 0,
    })
    const added = created.workspaces[1]
    expect(added).toMatchObject({ key: 'studio', name: 'Studio', color: 'green', icon: 'book' })
    expect(added.id).not.toBe('legacy')
    expect(await loadWorkspaceRegistry()).toEqual(created)
    expect(await get('rivolo.workspaces.v2')).toEqual(created)
    const { workspaceDatabaseKey } = await import('./db')
    expect(await get(workspaceDatabaseKey(added.id))).toBeTruthy()
  })

  it('rejects a third workspace and keeps the stored registry unchanged', async () => {
    const { createCustomWorkspace, loadWorkspaceRegistry } = await registry()
    await createCustomWorkspace({ name: 'Work' })
    const before = await loadWorkspaceRegistry()

    await expect(createCustomWorkspace({ name: 'Third' })).rejects.toThrow('at most 2')
    expect(await loadWorkspaceRegistry()).toEqual(before)
  })

  it('updates name, color and icon while keeping id and key stable', async () => {
    const { createCustomWorkspace, updateCustomWorkspace, loadWorkspaceRegistry } = await registry()
    const created = await createCustomWorkspace({ name: 'Work', color: 'purple', icon: 'briefcase' })
    const added = created.workspaces[1]
    expect(added).toMatchObject({ key: 'work', color: 'purple', icon: 'briefcase' })

    const updated = await updateCustomWorkspace(added.id, { name: 'New Name', color: 'teal', icon: 'compass' })
    expect(updated.workspaces[1]).toEqual({
      ...added, name: 'New Name', color: 'teal', icon: 'compass',
    })
    expect(updated.workspaces[1].id).toBe(added.id)
    expect(updated.workspaces[1].key).toBe('work')
    expect(await loadWorkspaceRegistry()).toEqual(updated)

    await expect(updateCustomWorkspace(added.id, { name: '   ' })).rejects.toThrow('1 to 40')
    await expect(updateCustomWorkspace(added.id, { name: 'x'.repeat(41) })).rejects.toThrow('1 to 40')
    await expect(updateCustomWorkspace(added.id, { color: 'pink' as never })).rejects.toThrow('colour')
    await expect(updateCustomWorkspace(added.id, { icon: 'rocket' as never })).rejects.toThrow('icon')
    await expect(updateCustomWorkspace('missing', { name: 'Nope' })).rejects.toThrow('not found')
    expect(await loadWorkspaceRegistry()).toEqual(updated)
  })

  it('reorders workspaces only for a full permutation of their ids', async () => {
    const { createCustomWorkspace, reorderCustomWorkspaces, loadWorkspaceRegistry } = await registry()
    const created = await createCustomWorkspace({ name: 'Work' })
    const [legacyId, customId] = created.workspaces.map((workspace) => workspace.id)

    await expect(reorderCustomWorkspaces([legacyId])).rejects.toThrow('every workspace')
    await expect(reorderCustomWorkspaces([legacyId, legacyId])).rejects.toThrow('every workspace')
    await expect(reorderCustomWorkspaces([legacyId, 'missing'])).rejects.toThrow('every workspace')

    const reordered = await reorderCustomWorkspaces([customId, legacyId])
    expect(reordered.workspaces.map((workspace) => workspace.id)).toEqual([customId, legacyId])
    expect(await loadWorkspaceRegistry()).toEqual(reordered)
  })

  it('removes a workspace back to one and refuses to remove the last one', async () => {
    const { createCustomWorkspace, removeCustomWorkspaceFromRegistry, loadWorkspaceRegistry } = await registry()
    const created = await createCustomWorkspace({ name: 'Work' })
    const [legacyId, customId] = created.workspaces.map((workspace) => workspace.id)

    const remaining = await removeCustomWorkspaceFromRegistry(customId)
    expect(remaining.workspaces.map((workspace) => workspace.id)).toEqual([legacyId])
    expect(await loadWorkspaceRegistry()).toEqual(remaining)

    await expect(removeCustomWorkspaceFromRegistry(legacyId)).rejects.toThrow('at least one')
    expect(await loadWorkspaceRegistry()).toEqual(remaining)
  })

  it('converts an AIT v1 registry in memory and upgrades it on the first write', async () => {
    const { loadWorkspaceRegistry, updateCustomWorkspace } = await registry()
    await set('rivolo.workspaces.v1', {
      version: 1,
      legacyRole: 'team',
      secondaryId: 'personal-id',
      personalColor: 'orange',
    })
    expect(await get('rivolo.workspaces.v2')).toBeUndefined()

    const converted = await loadWorkspaceRegistry()
    // AIT v1's original notebook holds app-wide settings even when it maps to Team.
    expect(converted.settingsHostId).toBe('legacy')
    expect(converted.workspaces).toEqual([
      { id: 'personal-id', key: 'personal', name: 'Personal', color: 'orange', icon: 'person', createdAt: 0 },
      { id: 'legacy', key: 'team', name: 'Team', color: 'blue', icon: 'team', createdAt: 0 },
    ])
    expect(await get('rivolo.workspaces.v2')).toBeUndefined()

    const updated = await updateCustomWorkspace('legacy', { name: 'Shared' })
    expect(updated.workspaces[1]).toMatchObject({ id: 'legacy', key: 'team', name: 'Shared', color: 'blue' })
    expect(await get('rivolo.workspaces.v2')).toEqual(updated)
  })

  it('converts a v1 registry whose legacy notebook is Personal', async () => {
    const { loadWorkspaceRegistry } = await registry()
    await set('rivolo.workspaces.v1', {
      version: 1,
      legacyRole: 'personal',
      secondaryId: 'team-id',
      personalColor: 'green',
    })
    const converted = await loadWorkspaceRegistry()
    expect(converted.settingsHostId).toBe('legacy')
    expect(converted.workspaces).toEqual([
      { id: 'legacy', key: 'personal', name: 'Personal', color: 'green', icon: 'person', createdAt: 0 },
      { id: 'team-id', key: 'team', name: 'Team', color: 'blue', icon: 'team', createdAt: 0 },
    ])
  })
})
