// Finds the notebook folder behind the path or link a person entered, and
// records its canonical ID once no other workspace uses it.
import type { NotebookTarget } from './dailySyncState'
import * as legacyGraph from './oneDriveGraph'
import { DEFAULT_ONEDRIVE_PATH, GraphError, itemAddress, validateOneDriveTarget, type DriveItem } from './oneDriveGraph'
import { getOneDriveState, saveOneDriveAncestors, targetFromState, updateOneDriveState, type FolderAncestry, type OneDriveState } from './oneDriveState'
import { lazy } from './lazy'
import { assertCurrentSyncSnapshots } from './tabSyncCoordinator'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { assertWorkspaceSyncGate } from './workspaceSyncGate'

type GetItem = (address: string, missing?: boolean) => Promise<DriveItem | null>

// Another workspace's bound OneDrive folder and, while it is signed in, that
// workspace's own access to OneDrive.
export type OneDrivePeer = {
  folder: string
  account: string | null
  getItem: GetItem | null
  saveAncestors: (ancestry: FolderAncestry) => Promise<unknown>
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
// one this account may not read. Only Microsoft's root marker makes the answer
// complete: a missing parent may just be hidden. Any other failure throws.
const folderAncestry = async (item: DriveItem, getItem: GetItem): Promise<FolderAncestry> => {
  const ancestors: string[] = []
  let current: DriveItem | null = item
  for (let depth = 0; depth < 64 && current?.parentReference?.id && current.parentReference.driveId; depth++) {
    const address = itemAddress({ ...current, id: current.parentReference.id })
    if (ancestors.includes(address)) break
    ancestors.push(address)
    current = await readIfAllowed(getItem, address)
  }
  return { ancestors, complete: Boolean(current?.root) }
}
const readIfAllowed = async (getItem: GetItem, address: string) => {
  try {
    return await getItem(address, true)
  } catch (error) {
    if (error instanceof GraphError && error.status === 403) return null
    throw error
  }
}
// Null when this account cannot read the folder at all.
const ancestrySeenBy = async (folder: string, getItem: GetItem) => {
  const item = await readIfAllowed(getItem, folder)
  return item ? folderAncestry(item, getItem) : null
}
// Folders share most of what contains them: read each one once per check.
const readOnce = (getItem: GetItem): GetItem => {
  const items = new Map<string, Promise<DriveItem | null>>()
  return (address, missing) => {
    if (!items.has(address)) items.set(address, getItem(address, missing))
    return items.get(address)!
  }
}
// While an overlap blocks a workspace, every attempt to sync looks for a way
// out. Only those share a check this recent: at worst one stays blocked a little
// longer. A commit always checks again.
export const BLOCKED_RECHECK_MS = 10_000

export type OneDriveFolderDeps = {
  workspaceId: string
  graph: Pick<typeof legacyGraph, 'ensureFolder' | 'getItem' | 'graphRequest' | 'resolveTarget'>
  getOneDriveState: typeof getOneDriveState
  updateOneDriveState: typeof updateOneDriveState
  saveOneDriveAncestors: typeof saveOneDriveAncestors
}

export const createOneDriveFolder = ({ workspaceId, graph, getOneDriveState, updateOneDriveState, saveOneDriveAncestors }: OneDriveFolderDeps) => {
  const { ensureFolder, getItem, graphRequest, resolveTarget } = graph
  let preparing: Promise<NotebookTarget> | null = null
  let checked: { folder: string; at: number } | null = null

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

  // Where `folder` and every other workspace's folder sit now. Each account may
  // see only part of the path above a shared folder. Reading it with every
  // sign-in finds one workspace's folder inside another's. An answer that reaches
  // the drive root replaces what was stored, so a folder moved out again is free.
  // Everything is stored before anyone decides on it: a later check may see less.
  const readAncestry = async (folder: string, account: string | null) => {
    const peers = await listPeers(workspaceId)
    const at = Date.now()
    const folders = [folder, ...peers.map((peer) => peer.folder)]
    const readers: { account: string | null; getItem: GetItem; peer?: OneDrivePeer }[] = [{ account, getItem }]
    for (const peer of peers) {
      if (peer.getItem && !(peer.account && readers.some((reader) => reader.account === peer.account))) {
        readers.push({ account: peer.account, getItem: peer.getItem, peer })
      }
    }
    const views = await Promise.all(readers.map(async ({ getItem, peer }) => {
      const read = readOnce(getItem)
      try {
        return await Promise.all(folders.map((address) => ancestrySeenBy(address, read)))
      } catch (error) {
        // Another workspace's expired sign-in must not stop this one. Its own
        // next sync checks both folders again.
        if (!peer || (await listPeers(workspaceId)).some((other) => other.folder === peer.folder && other.getItem)) throw error
        return folders.map(() => null)
      }
    }))
    // Undefined when no account could read the folder: keep what is stored.
    const seen = folders.map((_, index) => {
      const known = views.map((view) => view[index]).filter((view) => view !== null)
      return known.length ? {
        ancestors: [...new Set(known.flatMap((view) => view.ancestors))],
        complete: known.some((view) => view.complete),
      } : undefined
    })
    const known = seen[0] && await saveOneDriveAncestors(folder, seen[0])
    for (const [index, peer] of peers.entries()) {
      const ancestry = seen[index + 1]
      if (ancestry) await peer.saveAncestors(ancestry)
    }
    checked = { folder, at }
    return known
  }

  // A bound folder can be moved into, or around, another workspace's folder
  // while its ID stays the same. Alone on this device it cannot overlap.
  const recheckOneDriveFolder = async (maxAge = 0) => {
    const { folderId, accountId } = await getOneDriveState()
    if (!folderId || (checked?.folder === folderId && Date.now() - checked.at < maxAge)) return
    if (!(await listPeers(workspaceId)).length) return
    await runFolderBinding(() => readAncestry(folderId, accountId))
  }

  const bindFolder = (state: OneDriveState, item: DriveItem) => runFolderBinding(async () => {
    const folder = itemAddress(item)
    const ancestors = await readAncestry(folder, state.accountId)
    if (!ancestors) throw new Error('OneDrive folder not found. Check the folder link or ask its owner for access.')
    await assertWorkspaceSyncGate(workspaceId, 'onedrive', { ids: [folder], ancestors })
    await assertUnchanged(state)
    return updateOneDriveState({ folderId: folder, targetMessage: null })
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
    } else await recheckOneDriveFolder()
    await assertWorkspaceSyncGate(workspaceId, 'onedrive')
    return target!
  }

  const prepareOneDriveFolder = () => preparing ??= prepare().finally(() => { preparing = null })

  return { prepareOneDriveFolder, recheckOneDriveFolder }
}

export const { prepareOneDriveFolder, recheckOneDriveFolder } = createOneDriveFolder({
  workspaceId: LEGACY_WORKSPACE_ID,
  graph: {
    ensureFolder: lazy(() => legacyGraph.ensureFolder),
    getItem: lazy(() => legacyGraph.getItem),
    graphRequest: lazy(() => legacyGraph.graphRequest),
    resolveTarget: lazy(() => legacyGraph.resolveTarget),
  },
  getOneDriveState: lazy(() => getOneDriveState),
  updateOneDriveState: lazy(() => updateOneDriveState),
  saveOneDriveAncestors: lazy(() => saveOneDriveAncestors),
})
