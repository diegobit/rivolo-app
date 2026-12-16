import { createDailySync, type DailySyncStorage } from './dailySync'
import { createOneDriveDailyRemote } from './oneDriveDailyRemote'
import * as legacyGraph from './oneDriveGraph'
import type { NotebookTarget } from './dailySyncState'
import { assertOneDriveTarget, assertOneDriveTargetInDatabase, getOneDriveState, recordOneDriveSync } from './oneDriveState'
import { lazy } from './lazy'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { assertWorkspaceSyncGate } from './workspaceSyncGate'

export type OneDriveDailySyncDeps = {
  workspaceId: string
  graph: Pick<typeof legacyGraph, 'assertNotebookFolder' | 'deleteItem' | 'downloadItem' | 'ensureDayParent' | 'getItem' | 'inventoryDays' | 'uploadDay'>
  assertOneDriveTarget: typeof assertOneDriveTarget
  getOneDriveState: typeof getOneDriveState
  recordOneDriveSync: typeof recordOneDriveSync
  // Omitted for LEGACY, which keeps the engine's module-bound storage.
  storage?: DailySyncStorage
}

export const createOneDriveDailySync = ({
  workspaceId, graph, assertOneDriveTarget, getOneDriveState, recordOneDriveSync, storage,
}: OneDriveDailySyncDeps) => {
  const remote = createOneDriveDailyRemote(graph)
  // The last check before OneDrive changes: the target is still this one, and
  // no other workspace has taken the folder since the pass began.
  const beforeCommit = (check: () => Promise<void>) => async () => {
    await assertWorkspaceSyncGate(workspaceId, 'onedrive')
    await check()
  }
  return createDailySync({
    ...remote,
    prepareWrite: async (folder, dayId, current) => {
      const write = await remote.prepareWrite(folder, dayId, current)
      return (content, check) => write(content, beforeCommit(check))
    },
    remove: (file, check) => remote.remove(file, beforeCommit(check)),
    provider: 'onedrive',
    attribution: true,
    durablePending: true,
    assertTarget: (target: NotebookTarget) => assertOneDriveTarget(target),
    assertTargetInDatabase: assertOneDriveTargetInDatabase,
    accountName: async () => (await getOneDriveState()).accountName,
    updateSummary: () => recordOneDriveSync(),
  }, storage)
}

export const { pullDailyNotebook, pushDailyNotebook } = createOneDriveDailySync({
  workspaceId: LEGACY_WORKSPACE_ID,
  graph: {
    assertNotebookFolder: lazy(() => legacyGraph.assertNotebookFolder),
    deleteItem: lazy(() => legacyGraph.deleteItem),
    downloadItem: lazy(() => legacyGraph.downloadItem),
    ensureDayParent: lazy(() => legacyGraph.ensureDayParent),
    getItem: lazy(() => legacyGraph.getItem),
    inventoryDays: lazy(() => legacyGraph.inventoryDays),
    uploadDay: lazy(() => legacyGraph.uploadDay),
  },
  assertOneDriveTarget: lazy(() => assertOneDriveTarget),
  getOneDriveState: lazy(() => getOneDriveState),
  recordOneDriveSync: lazy(() => recordOneDriveSync),
})
