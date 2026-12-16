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
import { createSync } from './sync'
import * as legacySync from './sync'
import { createSyncDirty } from './syncDirty'
import * as legacySyncDirty from './syncDirty'
import { createSyncState, type SyncProviderId } from './syncState'
import * as legacySyncState from './syncState'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { disposeWorkspaceSyncStorage, getWorkspaceSyncStorage } from './workspaceSyncStorage'

// Builds the provider stack over one workspace's own database. Provider state,
// the active provider, sync checkpoints and outboxes stay in that database.
// Access tokens are per provider connection and scoped by workspace slot.
const bindWorkspaceProviders = (workspaceId: string) => {
  const { database, days, settings, editor, importer, backups, state, dailySyncStorage } = getWorkspaceSyncStorage(workspaceId)
  const syncState = createSyncState(settings)
  const dropboxState = createDropboxState(settings)
  const googleDriveState = createGoogleDriveState(settings)
  const syncDirty = createSyncDirty({ ...dropboxState, ...googleDriveState })
  const dropboxAuth = createDropboxAuth(dropboxState, workspaceId)
  const googleDriveAuth = createGoogleDriveAuth(googleDriveState, workspaceId)
  const cloudStorage: CloudDailyStorage = {
    ...syncDirty, ...syncState,
    runAtomicDatabaseMutation: database.runAtomicDatabaseMutation,
    flushDatabaseSave: database.flushDatabaseSave,
    listAllDays: days.listAllDays,
    getDayChange: state.getDayChange,
    getNotebookProgress: state.getNotebookProgress,
    listDirtyDays: state.listDirtyDays,
    exportMarkdownFromDb: importer.exportMarkdownFromDb,
    saveRollbackBackup: backups.saveRollbackBackup,
    getPendingEditorDayIds: editor.getPendingEditorDayIds,
    getSetting: settings.getSetting,
    dailySyncStorage,
  }
  const dropbox = createDropbox({ ...dropboxAuth, ...dropboxState, ...importer, cloudStorage })
  const googleDrive = createGoogleDrive({
    ...googleDriveAuth, ...googleDriveState, ...importer, ...settings,
    saveRollbackBackup: backups.saveRollbackBackup,
    cloudStorage,
    workspaceId,
  })
  const sync = createSync({
    ...syncState,
    providers: {
      dropbox: dropbox.dropboxProvider,
      'google-drive': googleDrive.googleDriveProvider,
    },
  })
  return {
    sync,
    syncState,
    syncDirty,
    dropbox,
    dropboxState,
    dropboxAuth,
    googleDrive,
    googleDriveState,
    googleDriveAuth,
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
  dropbox: legacyDropbox,
  dropboxState: legacyDropboxState,
  dropboxAuth: legacyDropboxAuth,
  googleDrive: legacyGoogleDrive,
  googleDriveState: legacyGoogleDriveState,
  googleDriveAuth: legacyGoogleDriveAuth,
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
  provider === 'dropbox' ? getPendingDropboxAuthWorkspaceId() : LEGACY_WORKSPACE_ID

export const disposeWorkspaceProviders = async (workspaceId: string) => {
  workspaces.delete(workspaceId)
  await disposeWorkspaceSyncStorage(workspaceId)
}
