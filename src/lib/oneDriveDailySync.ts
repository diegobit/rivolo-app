import { createDailySync, type DailySyncDriver, type DailySyncStorage } from './dailySync'
import { dayPath } from './notebookDays'
import { createOneDriveDailyRemote, type OneDriveFile } from './oneDriveDailyRemote'
import { assertTarget, assertTargetInDatabase, type NotebookTarget } from './oneDriveDailyState'
import * as legacyGraph from './oneDriveGraph'
import { childAtPath, itemAddress, type DriveItem } from './oneDriveGraph'
import { getOneDriveState, updateOneDriveSyncSummary } from './oneDriveState'
import { lazy } from './lazy'

type Graph = Pick<typeof legacyGraph, 'deleteItem' | 'downloadItem' | 'ensureDayParent' | 'getItem' | 'inventoryDays' | 'uploadDay'>

export type OneDriveDailySyncDeps = {
  graph: Graph
  assertTarget: typeof assertTarget
  getOneDriveState: typeof getOneDriveState
  updateOneDriveSyncSummary: typeof updateOneDriveSyncSummary
  // Omitted for LEGACY, which keeps the engine's module-bound storage.
  storage?: DailySyncStorage
}

export const createOneDriveDailySync = ({ graph, assertTarget, getOneDriveState, updateOneDriveSyncSummary, storage }: OneDriveDailySyncDeps) => {
  const { deleteItem, downloadItem, ensureDayParent, getItem, inventoryDays, uploadDay } = graph
  const oneDriveDriver: DailySyncDriver<OneDriveFile> = {
    ...createOneDriveDailyRemote({ inventoryDays, getItem, downloadItem, ensureDayParent, uploadDay }),
    provider: 'onedrive',
    assertTarget,
    assertTargetInDatabase,
    accountName: async () => (await getOneDriveState()).accountName,
    updateSummary: (localDirty) => updateOneDriveSyncSummary({ localDirty, lastSyncAt: Date.now(), lastRemoteRev: null }),
    exists: async (ref) => Boolean(await getItem(ref, true)),
    assertFolder: async (folder) => { await getItem(folder) },
    remove: (file, beforeCommit) => deleteItem(file.item, beforeCommit),
  }

  const verifyDailyItem = async (target: NotebookTarget, item: DriveItem, id: string) => {
    const atPath = await getItem(childAtPath(target.folder, dayPath(id)), true)
    if (!atPath || itemAddress(atPath) !== itemAddress(item)) throw new Error(`OneDrive ${id}: the tracked file was moved or renamed. Restore its path before syncing.`)
    return atPath
  }
  const { pullDailyNotebook, pushDailyNotebook } = createDailySync(oneDriveDriver, storage)
  return { verifyDailyItem, pullDailyNotebook, pushDailyNotebook }
}

export const { verifyDailyItem, pullDailyNotebook, pushDailyNotebook } = createOneDriveDailySync({
  graph: {
    deleteItem: lazy(() => legacyGraph.deleteItem),
    downloadItem: lazy(() => legacyGraph.downloadItem),
    ensureDayParent: lazy(() => legacyGraph.ensureDayParent),
    getItem: lazy(() => legacyGraph.getItem),
    inventoryDays: lazy(() => legacyGraph.inventoryDays),
    uploadDay: lazy(() => legacyGraph.uploadDay),
  },
  assertTarget: lazy(() => assertTarget),
  getOneDriveState: lazy(() => getOneDriveState),
  updateOneDriveSyncSummary: lazy(() => updateOneDriveSyncSummary),
})
