import { disconnectOneDriveAuth } from './oneDriveAuth'
import { getOneDriveState, updateOneDriveState } from './oneDriveState'
import { getNotebookProgress, listDirtyDays, targetFromState } from './oneDriveDailyState'
import { prepareOneDriveNotebook } from './oneDriveMigration'
import { pullDailyNotebook, pushDailyNotebook } from './oneDriveDailySync'
import { flushDailyOneDriveEvents } from './oneDriveEvents'
import { lazy } from './lazy'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { assertWorkspaceSyncGate } from './workspaceSyncGate'
import type { SyncProvider, SyncPullOptions, SyncStatus } from './sync'
export { DEFAULT_ONEDRIVE_PATH, validateOneDriveTarget } from './oneDriveGraph'

export type OneDriveProviderDeps = {
  disconnectOneDriveAuth: typeof disconnectOneDriveAuth
  getOneDriveState: typeof getOneDriveState
  updateOneDriveState: typeof updateOneDriveState
  getNotebookProgress: typeof getNotebookProgress
  listDirtyDays: typeof listDirtyDays
  prepareOneDriveNotebook: typeof prepareOneDriveNotebook
  pullDailyNotebook: typeof pullDailyNotebook
  pushDailyNotebook: typeof pushDailyNotebook
  flushDailyOneDriveEvents: typeof flushDailyOneDriveEvents
  // Runs once the notebook folder is resolved and before any transfer, so a
  // sharing link that turns out to be the other workspace's folder stops here.
  assertCanSync?: () => Promise<void>
}

export const createOneDrive = (deps: OneDriveProviderDeps) => {
  const {
    disconnectOneDriveAuth, getOneDriveState, updateOneDriveState, getNotebookProgress, listDirtyDays,
    prepareOneDriveNotebook, pullDailyNotebook, pushDailyNotebook, flushDailyOneDriveEvents, assertCanSync,
  } = deps
  const getOneDriveStatus = async (): Promise<SyncStatus> => {
    const state = await getOneDriveState()
    const target = targetFromState(state)
    const progress = target ? await getNotebookProgress(target) : null
    return { connected: state.connected, targetName: state.filePath,
      lastRemoteVersion: null, notebookChannel: state.migrationStatus === 'complete' ? state.folderId : null,
      // Daily reconciliation pulls and pushes together; the menu falls back to lastSyncAt.
      lastSyncAt: state.lastSyncAt, lastPullAt: null, lastPushAt: null, localDirty: target ? (await listDirtyDays(target)).length > 0 : state.localDirty,
      accountName: state.accountName, accountEmail: state.accountEmail, offlineReady: progress?.inventoryComplete ?? false }
  }
  const pullFromOneDrive = async (options: SyncPullOptions = {}) => {
    const target = await prepareOneDriveNotebook(options.force ? 'cloud' : undefined)
    await assertCanSync?.()
    const result = await pullDailyNotebook(target, options)
    void flushDailyOneDriveEvents(target)
    return result
  }
  const pushToOneDrive = async (force = false) => {
    const target = await prepareOneDriveNotebook(force ? 'local' : undefined)
    await assertCanSync?.()
    const result = await pushDailyNotebook(target, force)
    void flushDailyOneDriveEvents(target)
    return result
  }
  const oneDriveProvider: SyncProvider = {
    id: 'onedrive', getStatus: getOneDriveStatus, pull: pullFromOneDrive, push: pushToOneDrive,
    disconnect: async (options) => {
      if (!options?.keepConnection) await disconnectOneDriveAuth()
      await updateOneDriveState({ connected: false, accountId: null, accountName: null, accountEmail: null,
        folderId: null, folderAncestors: [], migrationStatus: null, migrationSource: null, migrationMessage: null,
        lastRemoteRev: null, lastPushedHash: null, mergeBaseContent: null, lastSyncAt: null })
    },
  }
  return { getOneDriveStatus, pullFromOneDrive, pushToOneDrive, oneDriveProvider }
}

export const { getOneDriveStatus, pullFromOneDrive, pushToOneDrive, oneDriveProvider } = createOneDrive({
  disconnectOneDriveAuth: lazy(() => disconnectOneDriveAuth),
  getOneDriveState: lazy(() => getOneDriveState),
  updateOneDriveState: lazy(() => updateOneDriveState),
  getNotebookProgress: lazy(() => getNotebookProgress),
  listDirtyDays: lazy(() => listDirtyDays),
  prepareOneDriveNotebook: lazy(() => prepareOneDriveNotebook),
  pullDailyNotebook: lazy(() => pullDailyNotebook),
  pushDailyNotebook: lazy(() => pushDailyNotebook),
  flushDailyOneDriveEvents: lazy(() => flushDailyOneDriveEvents),
  assertCanSync: () => assertWorkspaceSyncGate(LEGACY_WORKSPACE_ID, 'onedrive'),
})
