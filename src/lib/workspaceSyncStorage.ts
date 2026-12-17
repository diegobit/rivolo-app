import { createDailySyncState, type NotebookTarget } from './dailySyncState'
import { createDayRepository } from './dayRepository'
import {
  deleteWorkspaceDatabase,
  disposeWorkspaceDatabaseRuntime,
  getWorkspaceDatabaseRuntime,
  LEGACY_WORKSPACE_ID,
} from './db'
import { createImportExport, createRollbackBackups } from './importExport'
import * as legacyEditorSaves from './pendingEditorSaves'
import { createSettingsRepository } from './settingsRepository'
import { markSyncLocalDirtyInDatabase } from './syncDirty'
import { emitDailyEventQueued } from './workspaceEvents'

const workspaces = new Map<string, ReturnType<typeof bindWorkspaceStorage>>()

const bindWorkspaceStorage = (workspaceId: string) => {
  const database = getWorkspaceDatabaseRuntime(workspaceId)
  const days = createDayRepository(database)
  const settings = createSettingsRepository(database)
  const editor = workspaceId === LEGACY_WORKSPACE_ID
    ? legacyEditorSaves
    : legacyEditorSaves.createPendingEditorSaves(database.getPendingDayDraftIds)
  const backups = createRollbackBackups(workspaceId)
  const importer = createImportExport(database, days, backups)
  const progressListeners = new Set<(target: NotebookTarget) => void>()
  const state = createDailySyncState(database, settings, editor.getPendingEditorDayIds, {
    markOtherProvidersDirty: markSyncLocalDirtyInDatabase,
    onProgress: (target) => progressListeners.forEach((listener) => listener(target)),
    onEventQueued: () => emitDailyEventQueued(workspaceId),
  })

  return {
    database,
    days,
    settings,
    editor,
    importer,
    backups,
    state,
    subscribeToProgress: (listener: (target: NotebookTarget) => void) => {
      progressListeners.add(listener)
      return () => { progressListeners.delete(listener) }
    },
    dailySyncStorage: {
      ...state,
      getDay: days.getDay,
      listAllDays: days.listAllDays,
      getPendingEditorDayIds: editor.getPendingEditorDayIds,
      saveRollbackBackup: backups.saveRollbackBackup,
      exportMarkdownFromDb: importer.exportMarkdownFromDb,
    },
  }
}

export const getWorkspaceSyncStorage = (workspaceId: string) => {
  const stored = workspaces.get(workspaceId)
  if (stored) return stored
  const workspace = bindWorkspaceStorage(workspaceId)
  workspaces.set(workspaceId, workspace)
  return workspace
}

// Deleting a workspace drops its cached binding, rollback backups, SQLite
// snapshot and draft journal so nothing local remains behind.
export const disposeWorkspaceSyncStorage = async (workspaceId: string) => {
  const stored = workspaces.get(workspaceId)
  workspaces.delete(workspaceId)
  // Dispose before removing backups, snapshot or journal so no in-flight write
  // can recreate them after deletion.
  stored?.backups.disposeRollbackBackups()
  disposeWorkspaceDatabaseRuntime(workspaceId)
  try {
    await (stored?.backups ?? createRollbackBackups(workspaceId)).deleteRollbackBackups()
  } finally {
    await deleteWorkspaceDatabase(workspaceId)
  }
}
