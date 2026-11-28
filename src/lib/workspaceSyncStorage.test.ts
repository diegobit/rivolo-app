// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'
import type { DailySyncDriver } from './dailySync'
import type { NotebookTarget } from './dailySyncState'
import type { DailyRemoteFile } from './notebookDays'
import type { RivoloDatabase } from './sqliteRuntime'

let legacy: Storage
let secondary: RivoloDatabase | undefined

beforeEach(async () => {
  legacy = await createStorage()
})

afterEach(() => {
  secondary?.close()
  secondary = undefined
  closeStorage(legacy)
})

it('reconciles a remote day despite a draft on the same date in another workspace', async () => {
  const { initializeWorkspaceRegistry, workspaceIdForRole } = await import('./workspaceRegistry')
  const { getWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
  const { encodeNotebookDay } = await import('./notebookDays')
  const { createDailySync } = await import('./dailySync')
  const registry = await initializeWorkspaceRegistry('personal')
  const personal = getWorkspaceSyncStorage(workspaceIdForRole(registry, 'personal'))
  const team = getWorkspaceSyncStorage(workspaceIdForRole(registry, 'team'))
  secondary = await team.database.getDatabase()

  const dayId = '2026-11-28'
  const humanTitle = 'Saturday'
  const target: NotebookTarget = { provider: 'onedrive', account: 'shared-connection', folder: 'team-folder', generation: 1 }
  const before = encodeNotebookDay({ dayId, humanTitle, contentMd: 'Previous team note' })
  const remote = encodeNotebookDay({ dayId, humanTitle, contentMd: 'Revised team note' })

  await personal.days.saveDay(dayId, 'Private note')
  await personal.database.flushDatabaseSave()
  const stopReadingDraft = personal.editor.registerPendingEditorSaves(() => [dayId])
  await team.days.saveDay(dayId, 'Previous team note', humanTitle)
  const revision = (await team.state.getDayChange(dayId)).revision
  await team.state.commitDailyCheckpoint(target, (db) => expect(db).toBe(secondary), {
    dayId,
    item: 'team-day',
    eTag: 'v1',
    baseline: before,
    uploadedHash: null,
    localRevision: revision,
    deleted: false,
  })

  const item = { ref: 'team-day', revision: 'v2' }
  const unexpectedWrite = async (): Promise<never> => { throw new Error('Pull tried to write to the remote.') }
  const driver: DailySyncDriver<DailyRemoteFile> = {
    provider: 'onedrive',
    assertTarget: async (binding) => { expect(binding).toEqual(target) },
    assertTargetInDatabase: (db) => { expect(db).toBe(secondary) },
    accountName: async () => 'Team',
    updateSummary: async () => {},
    inventory: async () => new Map([[dayId, item]]),
    stat: async () => item,
    exists: async () => true,
    assertFolder: async () => {},
    download: async () => remote,
    prepareWrite: unexpectedWrite,
    remove: unexpectedWrite,
    isConflict: () => false,
  }

  try {
    const sync = createDailySync(driver, team.dailySyncStorage)
    expect((await sync.pullDailyNotebook(target)).status).toBe('pulled')
    expect((await team.days.getDay(dayId))?.contentMd).toBe('Revised team note')
    expect((await personal.days.getDay(dayId))?.contentMd).toBe('Private note')
    expect((await team.state.getDailyState(target, dayId))?.eTag).toBe('v2')
    expect(await personal.state.getDailyState(target, dayId)).toBeNull()
    expect(await personal.backups.listRollbackBackups()).toEqual([])
    const [backup] = await team.backups.listRollbackBackups()
    expect(backup.contentMd).toContain('Previous team note')
    expect(backup.contentMd).not.toContain('Private note')
  } finally {
    stopReadingDraft()
  }
})

it('keeps the new generation’s pending upload when an old sync pass resumes', async () => {
  const { initializeWorkspaceRegistry } = await import('./workspaceRegistry')
  const { getWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
  const { createDailySync } = await import('./dailySync')
  const { queryFirstRow } = await import('./sqliteRuntime')
  const registry = await initializeWorkspaceRegistry('personal')
  const team = getWorkspaceSyncStorage(registry.secondaryId)
  secondary = await team.database.getDatabase()
  const target: NotebookTarget = { provider: 'onedrive', account: 'work', folder: 'team-folder', generation: 1 }
  const newTarget = { ...target, generation: 2 }
  const dayId = '2026-11-28'
  const generationKey = 'test.boundGeneration'
  await team.days.saveDay(dayId, 'Pending old generation')
  await team.settings.setSetting(generationKey, '1')

  const newState = {
    dayId, item: null, eTag: null, baseline: null, uploadedHash: null,
    localRevision: 0, deleted: false, pending: { hash: 'new-hash', base: 'New generation' },
  }
  let prepared = false
  const driver: DailySyncDriver<DailyRemoteFile> = {
    provider: 'onedrive',
    assertTarget: async (binding) => {
      if (String(binding.generation) !== await team.settings.getSetting(generationKey)) throw new Error('Target changed')
    },
    assertTargetInDatabase: (db, binding) => {
      const generation = queryFirstRow<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', [generationKey])
      if (String(binding.generation) !== generation?.value) throw new Error('Target changed')
    },
    accountName: async () => 'Team',
    updateSummary: async () => {},
    inventory: async () => new Map(),
    stat: async () => null,
    exists: async () => true,
    assertFolder: async () => {},
    download: async () => { throw new Error('Unexpected download') },
    prepareWrite: async () => {
      prepared = true
      return async () => { throw new Error('Unexpected remote write') }
    },
    remove: async () => { throw new Error('Unexpected remote delete') },
    isConflict: () => false,
  }
  const sync = createDailySync(driver, {
    ...team.dailySyncStorage,
    getDailyState: async (binding, id) => {
      const previous = await team.state.getDailyState(binding, id)
      if (prepared) {
        prepared = false
        await team.settings.setSetting(generationKey, '2')
        await team.state.writeDailyState(newTarget, newState)
      }
      return previous
    },
  })

  await expect(sync.pushDailyNotebook(target)).rejects.toThrow('Target changed')
  expect(await team.state.getDailyState(newTarget, dayId)).toEqual(newState)
  expect(team.database.getDatabasePersistFailureSnapshot()).toBeNull()
})
