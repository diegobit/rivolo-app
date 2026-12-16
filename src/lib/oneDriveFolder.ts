// Finds the notebook folder behind the path or link a person entered, and
// records its canonical ID once no other workspace uses it.
import type { NotebookTarget } from './dailySyncState'
import * as legacyGraph from './oneDriveGraph'
import { DEFAULT_ONEDRIVE_PATH, GraphError, itemAddress, validateOneDriveTarget, type DriveItem } from './oneDriveGraph'
import { getOneDriveState, targetFromState, updateOneDriveState, type OneDriveState } from './oneDriveState'
import { lazy } from './lazy'
import { assertCurrentSyncSnapshots } from './tabSyncCoordinator'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { assertWorkspaceSyncGate } from './workspaceSyncGate'

type GetItem = (address: string, missing?: boolean) => Promise<DriveItem | null>

// Another workspace's bound OneDrive folder, read with that workspace's sign-in.
export type OneDrivePeer = {
  folder: string
  ancestors: string[]
  getItem: GetItem
  saveAncestors: (ancestors: string[]) => Promise<unknown>
}
type ListPeers = (workspaceId: string) => Promise<OneDrivePeer[]>

// Provider modules sit below the workspace list, which registers itself here.
let listPeers: ListPeers = async () => []
export const setOneDrivePeers = (list: ListPeers) => { listPeers = list }

// Targets are stored separately per workspace. Check and store one at a time,
// including across tabs, so two workspaces cannot both claim one folder.
let bindingQueue: Promise<unknown> = Promise.resolve()
const runFolderBinding = async <T>(operation: () => Promise<T>): Promise<T> => {
  const run = () => {
    assertCurrentSyncSnapshots()
    return operation()
  }
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return await navigator.locks.request('rivolo:onedrive-folder-binding', run)
  }
  const queued = bindingQueue.then(run)
  bindingQueue = queued.catch(() => undefined)
  return queued
}

// Folders containing `item`, nearest first, up to the drive root or the first
// one this account may not read. Any other failure throws, so a partial answer
// is never mistaken for a complete one.
const folderAncestors = async (item: DriveItem, getItem: GetItem) => {
  const ancestors: string[] = []
  let current: DriveItem | null = item
  for (let depth = 0; depth < 64 && current?.parentReference?.id && current.parentReference.driveId; depth++) {
    const address = itemAddress({ ...current, id: current.parentReference.id })
    if (ancestors.includes(address)) break
    ancestors.push(address)
    current = await readIfAllowed(getItem, address)
  }
  return ancestors
}
const readIfAllowed = async (getItem: GetItem, address: string) => {
  try {
    return await getItem(address, true)
  } catch (error) {
    if (error instanceof GraphError && error.status === 403) return null
    throw error
  }
}
const ancestorsSeenBy = async (folder: string, getItem: GetItem) => {
  const item = await readIfAllowed(getItem, folder)
  return item ? folderAncestors(item, getItem) : []
}
const union = (...lists: string[][]) => [...new Set(lists.flat())]

export type OneDriveFolderDeps = {
  workspaceId: string
  graph: Pick<typeof legacyGraph, 'ensureFolder' | 'getItem' | 'graphRequest' | 'resolveTarget'>
  getOneDriveState: typeof getOneDriveState
  updateOneDriveState: typeof updateOneDriveState
}

export const createOneDriveFolder = ({ workspaceId, graph, getOneDriveState, updateOneDriveState }: OneDriveFolderDeps) => {
  const { ensureFolder, getItem, graphRequest, resolveTarget } = graph
  let preparing: Promise<NotebookTarget> | null = null

  const assertUnchanged = async (captured: OneDriveState) => {
    const state = await getOneDriveState()
    if (!state.connected || state.accountId !== captured.accountId ||
        state.targetGeneration !== captured.targetGeneration || state.filePath !== captured.filePath) {
      throw new Error('The OneDrive account or folder changed while Rivolo was checking it. Try syncing again.')
    }
  }

  // Sign-in continues when the profile could not be read. Nothing is synced
  // until the account is known, because baselines belong to one account.
  const identifyAccount = async (state: OneDriveState) => {
    const response = await graphRequest('/me?$select=id,displayName,mail,userPrincipalName')
    const account = await response!.json() as { id?: string; displayName?: string; mail?: string; userPrincipalName?: string }
    if (!account.id) throw new Error('OneDrive account identity is unavailable. Reconnect OneDrive before syncing.')
    await assertUnchanged(state)
    return updateOneDriveState({ accountId: account.id, accountName: account.displayName ?? null,
      accountEmail: account.mail ?? account.userPrincipalName ?? null })
  }

  const resolveFolder = async (state: OneDriveState) => {
    const target = validateOneDriveTarget(state.filePath ?? DEFAULT_ONEDRIVE_PATH)
    let item = await resolveTarget(target)
    if (!item && target.startsWith('/') && !target.startsWith('/drives/')) {
      let parent = '/me/drive/root'
      for (const part of target.slice(1).split('/')) {
        await assertUnchanged(state)
        item = await ensureFolder(parent, part)
        parent = itemAddress(item)
      }
    }
    if (!item) throw new Error('OneDrive folder not found. Check the folder link or ask its owner for access.')
    if (!item.folder) {
      throw new Error(`“${item.name}” is a single file, and OneDrive notebooks use a folder with one file per day. Rivolo did not change the file. Choose a folder, such as ${DEFAULT_ONEDRIVE_PATH}, in OneDrive settings.`)
    }
    return item
  }

  // Each account may see only part of the path above a shared folder. Reading
  // it with both sign-ins finds one workspace's folder inside the other's.
  const bindFolder = (state: OneDriveState, item: DriveItem) => runFolderBinding(async () => {
    const folder = itemAddress(item)
    const peers = await listPeers(workspaceId)
    let ancestors = await folderAncestors(item, getItem)
    for (const peer of peers) {
      ancestors = union(ancestors, await ancestorsSeenBy(folder, peer.getItem))
      const theirs = union(peer.ancestors, await ancestorsSeenBy(peer.folder, getItem))
      if (theirs.length !== peer.ancestors.length) await peer.saveAncestors(theirs)
    }
    await assertWorkspaceSyncGate(workspaceId, 'onedrive', { ids: [folder], ancestors })
    await assertUnchanged(state)
    return updateOneDriveState({ folderId: folder, folderAncestors: ancestors, targetMessage: null })
  })

  const prepare = async (): Promise<NotebookTarget> => {
    let state = await getOneDriveState()
    if (!state.connected) throw new Error('Connect OneDrive before syncing.')
    if (!state.accountId) state = await identifyAccount(state)
    let target = targetFromState(state)
    if (!target) {
      try {
        target = targetFromState(await bindFolder(state, await resolveFolder(state)))
      } catch (error) {
        await assertUnchanged(state)
        await updateOneDriveState({ targetMessage: error instanceof Error ? error.message : 'OneDrive could not open this folder. Local notes remain available.' })
        throw error
      }
    }
    await assertWorkspaceSyncGate(workspaceId, 'onedrive')
    return target!
  }

  const prepareOneDriveFolder = () => preparing ??= prepare().finally(() => { preparing = null })

  return { prepareOneDriveFolder }
}

export const { prepareOneDriveFolder } = createOneDriveFolder({
  workspaceId: LEGACY_WORKSPACE_ID,
  graph: {
    ensureFolder: lazy(() => legacyGraph.ensureFolder),
    getItem: lazy(() => legacyGraph.getItem),
    graphRequest: lazy(() => legacyGraph.graphRequest),
    resolveTarget: lazy(() => legacyGraph.resolveTarget),
  },
  getOneDriveState: lazy(() => getOneDriveState),
  updateOneDriveState: lazy(() => updateOneDriveState),
})
