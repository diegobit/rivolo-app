// @vitest-environment node
import { get } from 'idb-keyval'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'
import type { RivoloDatabase } from './sqliteRuntime'

let legacy: Storage
const opened: RivoloDatabase[] = []

beforeEach(async () => {
  legacy = await createStorage()
})

afterEach(() => {
  opened.splice(0).forEach((database) => database.close())
  closeStorage(legacy)
})

const openWorkspace = async (workspaceId: string) => {
  const { getWorkspaceProviders } = await import('./workspaceProviders')
  const { getWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
  opened.push(await getWorkspaceSyncStorage(workspaceId).database.getDatabase())
  return getWorkspaceProviders(workspaceId)
}

// Failure: a provider binding or the active provider chosen for one notebook
// is read, synced or overwritten by another workspace's notebook.
describe('workspace provider stacks', () => {
  it('keeps Dropbox, Google Drive and active provider state in each workspace database', async () => {
    const { LEGACY_WORKSPACE_ID } = await import('./workspaceIds')
    const personal = await openWorkspace('personal-test')
    const team = await openWorkspace('team-test')
    const original = await openWorkspace(LEGACY_WORKSPACE_ID)

    await team.dropboxState.updateDropboxFilePath('/Team/inbox.md')
    await team.dropboxState.updateDropboxState({ connected: true, accountId: 'work-dropbox' })
    await team.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'team-drive' })
    await team.sync.setActiveProviderId('google-drive')
    await personal.sync.setActiveProviderId('dropbox')

    expect(await team.sync.getActiveProviderId()).toBe('google-drive')
    expect(await personal.sync.getActiveProviderId()).toBe('dropbox')
    expect(await original.sync.getActiveProviderId()).toBeNull()
    for (const other of [personal, original]) {
      expect((await other.dropboxState.getDropboxState())).toMatchObject({
        connected: false, filePath: null, accountId: null,
      })
      expect(await other.googleDriveState.getGoogleDriveState()).toMatchObject({
        connected: false, accountId: null,
      })
    }
    expect((await team.sync.getActiveProviderStatus())).toMatchObject({ connected: true })
    expect((await personal.sync.getActiveProviderStatus())).toMatchObject({ connected: false })

    // The original notebook keeps using the module exports, so its queues and
    // relays are the same instances existing callers already import.
    expect(original.sync).toBe(await import('./sync'))
    expect(original.dropboxState).toBe(await import('./dropboxState'))
    expect(original.googleDriveState).toBe(await import('./googleDriveState'))
    expect(original.hashtags).toBe(await import('./hashtagRepository'))
    expect(original.llmContext).toBe(await import('./llmContext'))
    expect(await openWorkspace('team-test')).toBe(team)
  })

  it('disposes a workspace provider stack and its local storage', async () => {
    const { disposeWorkspaceProviders, getWorkspaceProviders } = await import('./workspaceProviders')
    const { getWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
    const { createCustomWorkspace } = await import('./workspaceRegistry')
    const { workspaceDatabaseKey } = await import('./db')
    const registry = await createCustomWorkspace({ name: 'Work' })
    const teamId = registry.workspaces[1].id
    const storage = getWorkspaceSyncStorage(teamId)
    const database = await storage.database.getDatabase()
    opened.push(database)
    await storage.days.saveDay('2026-11-28', 'Team note')
    await storage.database.flushDatabaseSave()
    await storage.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nTeam backup')
    const providers = getWorkspaceProviders(teamId)
    await providers.dropboxState.updateDropboxState({ connected: true, accountId: 'work' })

    await disposeWorkspaceProviders(teamId)

    expect(await get(workspaceDatabaseKey(teamId))).toBeUndefined()
    expect(await get(`rivolo.import.rollbackBackups:${teamId}`)).toBeUndefined()
    const fresh = getWorkspaceProviders(teamId)
    opened.push(await getWorkspaceSyncStorage(teamId).database.getDatabase())
    expect(fresh).not.toBe(providers)
    expect((await fresh.dropboxState.getDropboxState()).connected).toBe(false)
    expect((await fresh.sync.getActiveProviderId())).toBeNull()
  })
})
