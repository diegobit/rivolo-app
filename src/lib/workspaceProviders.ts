import type { CloudDailyStorage } from './cloudDailyNotebook'
import { createDropbox } from './dropbox'
import * as legacyDropbox from './dropbox'
import { createDropboxAuth, getPendingDropboxAuthWorkspaceId } from './dropboxAuth'
import * as legacyDropboxAuth from './dropboxAuth'
import { createDropboxState } from './dropboxState'
import * as legacyDropboxState from './dropboxState'
import { createGoogleDrive } from './googleDrive'
import * as legacyGoogleDrive from './googleDrive'
import { createGoogleDriveAuth } from './googleDriveAuth'
import * as legacyGoogleDriveAuth from './googleDriveAuth'
import { createGoogleDriveState } from './googleDriveState'
import * as legacyGoogleDriveState from './googleDriveState'
import { createHashtagRepository } from './hashtagRepository'
import * as legacyHashtags from './hashtagRepository'
import { createLlmContext } from './llmContext'
import * as legacyLlmContext from './llmContext'
import { createOneDrive } from './oneDrive'
import * as legacyOneDrive from './oneDrive'
import { createOneDriveAuth, getPendingOneDriveAuthWorkspaceId } from './oneDriveAuth'
import * as legacyOneDriveAuth from './oneDriveAuth'
import { createOneDriveTargetGuard } from './oneDriveDailyState'
import { createOneDriveDailySync } from './oneDriveDailySync'
import { createDailyEvents } from './oneDriveEvents'
import * as legacyOneDriveEvents from './oneDriveEvents'
import { createOneDriveGraphClient } from './oneDriveGraph'
import { createOneDriveMigration } from './oneDriveMigration'
import { createOneDriveState } from './oneDriveState'
import * as legacyOneDriveState from './oneDriveState'
import { createSearchAuthors } from './searchAuthors'
import * as legacySearchAuthors from './searchAuthors'
import { createSync } from './sync'
import * as legacySync from './sync'
import { createSyncDirty } from './syncDirty'
import * as legacySyncDirty from './syncDirty'
import { createSyncState, type SyncProviderId } from './syncState'
import * as legacySyncState from './syncState'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { assertWorkspaceSyncGate } from './workspaceSyncGate'
import { getWorkspaceSyncStorage } from './workspaceSyncStorage'

// Builds the provider stack over one workspace's own database. Provider state,
// the active provider, sync checkpoints and outboxes stay in that database.
// Access tokens are per provider connection and shared by all workspaces.
const bindWorkspaceProviders = (workspaceId: string) => {
  const { database, days, settings, editor, importer, backups, state, dailySyncStorage } = getWorkspaceSyncStorage(workspaceId)
  const syncState = createSyncState(settings)
  const oneDriveState = createOneDriveState({ ...settings, flushDatabaseSave: database.flushDatabaseSave })
  const dropboxState = createDropboxState(settings)
  const googleDriveState = createGoogleDriveState(settings)
  const syncDirty = createSyncDirty({ ...oneDriveState, ...dropboxState, ...googleDriveState })
  const oneDriveAuth = createOneDriveAuth(oneDriveState, workspaceId)
  const dropboxAuth = createDropboxAuth(dropboxState, workspaceId)
  const googleDriveAuth = createGoogleDriveAuth(googleDriveState, workspaceId)
  const graph = createOneDriveGraphClient({ ...oneDriveAuth, ...oneDriveState })
  const assertOneDriveTarget = createOneDriveTargetGuard(oneDriveState.getOneDriveState)
  const oneDriveEvents = createDailyEvents({
    ...state, ...oneDriveAuth, ...dropboxAuth, ...googleDriveAuth, assertTarget: assertOneDriveTarget,
    assertCanSync: (provider) => assertWorkspaceSyncGate(workspaceId, provider),
  })
  const oneDriveDailySync = createOneDriveDailySync({
    ...oneDriveState, graph, assertTarget: assertOneDriveTarget, storage: dailySyncStorage,
  })
  const oneDriveMigration = createOneDriveMigration({
    ...oneDriveAuth, ...oneDriveState, ...settings, ...syncDirty, graph,
    exportMarkdownFromDb: importer.exportMarkdownFromDb,
    saveRollbackBackup: backups.saveRollbackBackup,
    listAllDays: days.listAllDays,
    runAtomicDatabaseMutation: database.runAtomicDatabaseMutation,
    getPendingEditorDayIds: editor.getPendingEditorDayIds,
    persistDailyCheckpoint: state.persistDailyCheckpoint,
    assertFolderAvailable: (folder, ancestors) => assertWorkspaceSyncGate(workspaceId, 'onedrive', { ids: [folder], ancestors }),
  })
  const oneDrive = createOneDrive({
    ...oneDriveAuth, ...oneDriveState, ...oneDriveMigration, ...oneDriveDailySync, ...oneDriveEvents,
    assertCanSync: () => assertWorkspaceSyncGate(workspaceId, 'onedrive'),
    getNotebookProgress: state.getNotebookProgress,
    listDirtyDays: state.listDirtyDays,
  })
  const cloudStorage: CloudDailyStorage = {
    ...syncDirty, ...syncState, ...oneDriveEvents,
    runAtomicDatabaseMutation: database.runAtomicDatabaseMutation,
    flushDatabaseSave: database.flushDatabaseSave,
    listAllDays: days.listAllDays,
    getDayChange: state.getDayChange,
    getNotebookProgress: state.getNotebookProgress,
    listDirtyDays: state.listDirtyDays,
    exportMarkdownFromDb: importer.exportMarkdownFromDb,
    saveRollbackBackup: backups.saveRollbackBackup,
    getPendingEditorDayIds: editor.getPendingEditorDayIds,
    getJsonSetting: settings.getJsonSetting,
    dailySyncStorage,
  }
  const dropbox = createDropbox({ ...dropboxAuth, ...dropboxState, ...importer, cloudStorage })
  const googleDrive = createGoogleDrive({
    ...googleDriveAuth, ...googleDriveState, ...importer, ...settings,
    saveRollbackBackup: backups.saveRollbackBackup,
    cloudStorage,
  })
  const sync = createSync({
    ...syncState,
    providers: {
      dropbox: dropbox.dropboxProvider,
      onedrive: oneDrive.oneDriveProvider,
      'google-drive': googleDrive.googleDriveProvider,
    },
  })
  const searchAuthors = createSearchAuthors({
    ...dropbox, ...googleDrive, ...oneDriveState,
    listDailyStates: state.listDailyStates,
    listAllDays: days.listAllDays,
  })
  return {
    sync,
    syncState,
    syncDirty,
    oneDrive,
    oneDriveState,
    oneDriveAuth,
    oneDriveEvents,
    dropbox,
    dropboxState,
    dropboxAuth,
    googleDrive,
    googleDriveState,
    googleDriveAuth,
    searchAuthors,
    hashtags: createHashtagRepository(database),
    llmContext: createLlmContext(days),
  }
}

export type WorkspaceProviders = ReturnType<typeof bindWorkspaceProviders>

// LEGACY keeps the module exports, so existing callers and the same instance
// of each mutex, queue and event relay are shared with code that imports them.
const legacyProviders: WorkspaceProviders = {
  sync: legacySync,
  syncState: legacySyncState,
  syncDirty: legacySyncDirty,
  oneDrive: legacyOneDrive,
  oneDriveState: legacyOneDriveState,
  oneDriveAuth: legacyOneDriveAuth,
  oneDriveEvents: legacyOneDriveEvents,
  dropbox: legacyDropbox,
  dropboxState: legacyDropboxState,
  dropboxAuth: legacyDropboxAuth,
  googleDrive: legacyGoogleDrive,
  googleDriveState: legacyGoogleDriveState,
  googleDriveAuth: legacyGoogleDriveAuth,
  searchAuthors: legacySearchAuthors,
  hashtags: legacyHashtags,
  llmContext: legacyLlmContext,
}

const workspaces = new Map<string, WorkspaceProviders>()

export const getWorkspaceProviders = (workspaceId: string): WorkspaceProviders => {
  if (workspaceId === LEGACY_WORKSPACE_ID) return legacyProviders
  const stored = workspaces.get(workspaceId)
  if (stored) return stored
  const providers = bindWorkspaceProviders(workspaceId)
  workspaces.set(workspaceId, providers)
  return providers
}

// The workspace whose sign-in redirect is returning to this tab. Google Drive
// signs in through a popup that completes inside the calling workspace.
export const getPendingAuthWorkspaceId = (provider: SyncProviderId) =>
  provider === 'onedrive' ? getPendingOneDriveAuthWorkspaceId()
    : provider === 'dropbox' ? getPendingDropboxAuthWorkspaceId()
      : LEGACY_WORKSPACE_ID
