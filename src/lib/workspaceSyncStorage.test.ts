// @vitest-environment node
import { get } from 'idb-keyval'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'
import type { DailySyncDriver } from './dailySync'
import type { NotebookTarget } from './dailySyncState'
import type { DailyRemoteFile } from './notebookDays'
import type { RivoloDatabase } from './sqliteRuntime'

let legacy: Storage
const opened: RivoloDatabase[] = []
let legacyDisposed = false

beforeEach(async () => {
  legacyDisposed = false
  legacy = await createStorage()
})

afterEach(() => {
  opened.splice(0).forEach((database) => {
    try { database.close() } catch { /* already closed by disposal */ }
  })
  if (legacyDisposed) {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  } else {
    closeStorage(legacy)
  }
})

const createWorkspace = async (name = 'Work') => {
  const { createCustomWorkspace } = await import('./workspaceRegistry')
  const registry = await createCustomWorkspace({ name })
  return registry.workspaces[1].id
}

describe('workspace sync storage', () => {
  it('reconciles a remote day despite a draft on the same date in another workspace', async () => {
    const { getWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
    const { encodeNotebookDay } = await import('./notebookDays')
    const { createDailySync } = await import('./dailySync')
    const teamId = await createWorkspace()
    const personal = getWorkspaceSyncStorage('legacy')
    const team = getWorkspaceSyncStorage(teamId)
    const secondary = await team.database.getDatabase()
    opened.push(secondary)

    const dayId = '2026-11-28'
    const humanTitle = 'Saturday'
    const target: NotebookTarget = { provider: 'dropbox', account: 'shared-connection', folder: 'team-folder', generation: 1 }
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
      provider: 'dropbox',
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
    const { getWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
    const { createDailySync } = await import('./dailySync')
    const { queryFirstRow } = await import('./sqliteRuntime')
    const teamId = await createWorkspace()
    const team = getWorkspaceSyncStorage(teamId)
    const secondary = await team.database.getDatabase()
    opened.push(secondary)
    const target: NotebookTarget = { provider: 'dropbox', account: 'work', folder: 'team-folder', generation: 1 }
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
      provider: 'dropbox',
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
          await team.state.writeDailyState(newTarget, newState, (db, target) => {
            if (String(target.generation) !== queryFirstRow<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', [generationKey])?.value) {
              throw new Error('Target changed')
            }
          })
        }
        return previous
      },
    })

    await expect(sync.pushDailyNotebook(target)).rejects.toThrow('Target changed')
    expect(await team.state.getDailyState(newTarget, dayId)).toEqual(newState)
    expect(team.database.getDatabasePersistFailureSnapshot()).toBeNull()
  })

  it('isolates snapshots, draft journals and rollback backups and deletes only the disposed workspace', async () => {
    const { getWorkspaceSyncStorage, disposeWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
    const { LEGACY_WORKSPACE_ID, workspaceDatabaseKey } = await import('./db')

    const teamId = await createWorkspace()
    const personal = getWorkspaceSyncStorage(LEGACY_WORKSPACE_ID)
    const team = getWorkspaceSyncStorage(teamId)
    const teamDatabase = await team.database.getDatabase()
    opened.push(teamDatabase)

    await personal.days.saveDay('2026-11-28', 'Legacy note')
    await personal.database.flushDatabaseSave()
    await team.days.saveDay('2026-11-28', 'Team note')
    await team.database.flushDatabaseSave()
    expect((await personal.days.getDay('2026-11-28'))?.contentMd).toBe('Legacy note')
    expect((await team.days.getDay('2026-11-28'))?.contentMd).toBe('Team note')

    await personal.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nLegacy backup')
    await team.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nTeam backup')
    expect((await personal.backups.listRollbackBackups()).map((backup) => backup.contentMd)).toEqual([
      expect.stringContaining('Legacy backup'),
    ])
    expect((await team.backups.listRollbackBackups()).map((backup) => backup.contentMd)).toEqual([
      expect.stringContaining('Team backup'),
    ])

    const legacyJournalKey = 'rivolo.pending-day-recovery.v1'
    const journal = (contentMd: string) => JSON.stringify({
      version: 1,
      drafts: [{
        dayId: '2026-11-28', contentMd, baseContentMd: null, baseUpdatedAt: null,
        baseRowWasUnsaved: false, requiredAppliedGeneration: null,
      }],
    })
    window.sessionStorage.setItem(legacyJournalKey, journal('Legacy draft'))
    window.sessionStorage.setItem(`${legacyJournalKey}:${teamId}`, journal('Team draft'))

    await disposeWorkspaceSyncStorage(teamId)

    expect(await get(workspaceDatabaseKey(teamId))).toBeUndefined()
    expect(await get(`rivolo.import.rollbackBackups:${teamId}`)).toBeUndefined()
    expect(window.sessionStorage.getItem(`${legacyJournalKey}:${teamId}`)).toBeNull()
    expect(await get(workspaceDatabaseKey(LEGACY_WORKSPACE_ID))).toBeTruthy()
    expect(await get('rivolo.import.rollbackBackups')).toBeTruthy()
    expect(window.sessionStorage.getItem(legacyJournalKey)).toBeTruthy()
  })

  it('can delete the legacy workspace while another workspace remains', async () => {
    const { getWorkspaceSyncStorage, disposeWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
    const { LEGACY_WORKSPACE_ID, workspaceDatabaseKey } = await import('./db')

    const teamId = await createWorkspace()
    const personal = getWorkspaceSyncStorage(LEGACY_WORKSPACE_ID)
    const team = getWorkspaceSyncStorage(teamId)
    const teamDatabase = await team.database.getDatabase()
    opened.push(teamDatabase)

    await personal.days.saveDay('2026-11-28', 'Legacy note')
    await personal.database.flushDatabaseSave()
    await team.days.saveDay('2026-11-28', 'Team note')
    await team.database.flushDatabaseSave()
    await personal.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nLegacy backup')
    await team.backups.saveRollbackBackup('<!-- day:2026-11-01 -->\n\nTeam backup')
    const legacyJournalKey = 'rivolo.pending-day-recovery.v1'
    const journal = (contentMd: string) => JSON.stringify({
      version: 1,
      drafts: [{
        dayId: '2026-11-28', contentMd, baseContentMd: null, baseUpdatedAt: null,
        baseRowWasUnsaved: false, requiredAppliedGeneration: null,
      }],
    })
    window.sessionStorage.setItem(legacyJournalKey, journal('Legacy draft'))
    window.sessionStorage.setItem(`${legacyJournalKey}:${teamId}`, journal('Team draft'))

    await disposeWorkspaceSyncStorage(LEGACY_WORKSPACE_ID)
    legacyDisposed = true

    expect(await get(workspaceDatabaseKey(LEGACY_WORKSPACE_ID))).toBeUndefined()
    expect(await get('rivolo.import.rollbackBackups')).toBeUndefined()
    expect(await get('rivolo.import.latestRollbackBackup')).toBeUndefined()
    expect(window.sessionStorage.getItem(legacyJournalKey)).toBeNull()
    expect(await get(workspaceDatabaseKey(teamId))).toBeTruthy()
    expect(await get(`rivolo.import.rollbackBackups:${teamId}`)).toBeTruthy()
    expect(window.sessionStorage.getItem(`${legacyJournalKey}:${teamId}`)).toBeTruthy()
  })
})
