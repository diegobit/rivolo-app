import { disconnectOneDriveAuth } from './oneDriveAuth'
import { getOneDriveState, targetFromState, updateOneDriveState } from './oneDriveState'
import { getNotebookProgress, listDirtyDays, type NotebookTarget } from './dailySyncState'
import { prepareOneDriveFolder } from './oneDriveFolder'
import { pullDailyNotebook, pushDailyNotebook } from './oneDriveDailySync'
import { lazy } from './lazy'
import type { SyncProvider, SyncPullOptions, SyncStatus } from './sync'

export type OneDriveProviderDeps = {
  disconnectOneDriveAuth: typeof disconnectOneDriveAuth
  getOneDriveState: typeof getOneDriveState
  updateOneDriveState: typeof updateOneDriveState
  getNotebookProgress: typeof getNotebookProgress
  listDirtyDays: typeof listDirtyDays
  prepareOneDriveFolder: typeof prepareOneDriveFolder
  pullDailyNotebook: typeof pullDailyNotebook
  pushDailyNotebook: typeof pushDailyNotebook
}

// A folder that has received nothing yet, so every edited day is still unsent.
const UNBOUND: NotebookTarget = { provider: 'onedrive', folder: '', account: null, generation: 0 }

export const createOneDrive = ({
  disconnectOneDriveAuth, getOneDriveState, updateOneDriveState, getNotebookProgress, listDirtyDays,
  prepareOneDriveFolder, pullDailyNotebook, pushDailyNotebook,
}: OneDriveProviderDeps) => {
  const getOneDriveStatus = async (): Promise<SyncStatus> => {
    const state = await getOneDriveState()
    const target = targetFromState(state)
    return {
      connected: state.connected,
      targetName: state.filePath,
      lastRemoteVersion: null,
      notebookChannel: state.folderId,
      // Daily reconciliation pulls and pushes together.
      lastSyncAt: state.lastSyncAt, lastPullAt: null, lastPushAt: null,
      localDirty: (await listDirtyDays(target ?? UNBOUND)).length > 0,
      accountName: state.accountName,
      accountEmail: state.accountEmail,
      daily: true,
      offlineReady: target ? (await getNotebookProgress(target)).inventoryComplete : false,
    }
  }

  const oneDriveProvider: SyncProvider = {
    id: 'onedrive',
    getStatus: getOneDriveStatus,
    pull: async (options: SyncPullOptions = {}) => pullDailyNotebook(await prepareOneDriveFolder(), options),
    push: async (force = false) => pushDailyNotebook(await prepareOneDriveFolder(), force),
    disconnect: async () => {
      await disconnectOneDriveAuth()
      await updateOneDriveState({
        connected: false, accountId: null, accountName: null, accountEmail: null,
        folderId: null, folderAncestors: [], targetMessage: null, lastSyncAt: null,
      })
    },
  }
  return { getOneDriveStatus, oneDriveProvider }
}

export const { getOneDriveStatus, oneDriveProvider } = createOneDrive({
  disconnectOneDriveAuth: lazy(() => disconnectOneDriveAuth),
  getOneDriveState: lazy(() => getOneDriveState),
  updateOneDriveState: lazy(() => updateOneDriveState),
  getNotebookProgress: lazy(() => getNotebookProgress),
  listDirtyDays: lazy(() => listDirtyDays),
  prepareOneDriveFolder: lazy(() => prepareOneDriveFolder),
  pullDailyNotebook: lazy(() => pullDailyNotebook),
  pushDailyNotebook: lazy(() => pushDailyNotebook),
})
