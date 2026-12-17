import { flushDatabaseSave } from './db'
import { getJsonSetting, updateJsonSetting } from './settingsRepository'
import { queryFirstRow, type RivoloDatabase } from './sqliteRuntime'
import type { NotebookTarget } from './dailySyncState'
import { lazy } from './lazy'

export type OneDriveState = {
  connected: boolean
  // What the person entered: an absolute folder path or a sharing link.
  filePath: string | null
  // The verified folder behind filePath, as a canonical drive and item ID.
  // Null until Rivolo has resolved it and checked the other workspaces.
  folderId: string | null
  // What has been seen above each folder this workspace tried, nearest first, by
  // lowercased folder ID. It says where a folder is, not that it may be used, so
  // it outlives a refused folder, another link and a new sign-in.
  folderAncestry: Record<string, string[]>
  // Increases whenever the account, connection or folder changes, so work
  // started for an earlier target cannot finish into the current one.
  targetGeneration: number
  // Why the folder could not be prepared, for Settings.
  targetMessage: string | null
  lastSyncAt: number | null
  accountId: string | null
  accountEmail: string | null
  accountName: string | null
}

// What one check could see above a folder. Complete only when it reached the
// drive root, so nothing further up is missing.
export type FolderAncestry = { ancestors: string[]; complete: boolean }

const DEFAULT_STATE: OneDriveState = {
  connected: false,
  filePath: '/Rivolo',
  folderId: null,
  folderAncestry: {},
  targetGeneration: 0,
  targetMessage: null,
  lastSyncAt: null,
  accountId: null,
  accountEmail: null,
  accountName: null,
}

export const knownAncestors = (state: OneDriveState, folderId: string | null) =>
  (folderId && state.folderAncestry[folderId.toLowerCase()]) || []

const CHANGED = 'OneDrive account or notebook changed during sync. The previous operation was stopped.'
const DISCONNECTED = 'OneDrive is not connected. Connect it again to keep syncing. Local notes remain available.'

export const targetFromState = (state: OneDriveState): NotebookTarget | null => state.folderId
  ? { provider: 'onedrive', folder: state.folderId, account: state.accountId, generation: state.targetGeneration }
  : null

const assertMatches = (state: OneDriveState | null, target: NotebookTarget) => {
  if (!state?.connected) throw new Error(DISCONNECTED)
  if (target.provider !== 'onedrive' || state.folderId !== target.folder ||
      state.accountId !== target.account || state.targetGeneration !== target.generation) throw new Error(CHANGED)
}

export const assertOneDriveTargetInDatabase = (db: RivoloDatabase, target: NotebookTarget) => {
  const read = (key: string) => {
    const row = queryFirstRow<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', [key])
    return row ? JSON.parse(row.value) as unknown : null
  }
  const sync = read('sync.state') as { activeProvider?: string } | null
  if (sync?.activeProvider !== 'onedrive') throw new Error(CHANGED)
  assertMatches(read('onedrive.state') as OneDriveState | null, target)
}

export type OneDriveStateStorage = Pick<typeof import('./settingsRepository'), 'getJsonSetting' | 'updateJsonSetting'> &
  Pick<typeof import('./db'), 'flushDatabaseSave'>

// Unsent edits are not recorded here: the per-day change journal already tells
// which days this folder has not received.
export const createOneDriveState = ({ getJsonSetting, updateJsonSetting, flushDatabaseSave }: OneDriveStateStorage) => {
  let writeQueue: Promise<void> = Promise.resolve()

  const write = async (
    mutate: (current: OneDriveState) => OneDriveState,
    // `durable: false` leaves the write to the next scheduled database save.
    options: { durable: boolean } = { durable: true },
  ) => {
    const run = async () => {
      const next = await updateJsonSetting<OneDriveState>('onedrive.state',
        (stored) => mutate({ ...DEFAULT_STATE, ...stored }), { durable: false })
      if (options.durable) await flushDatabaseSave()
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event('rivolo:onedrive-progress'))
      return next
    }
    const queued = writeQueue.then(run, run)
    writeQueue = queued.then(() => undefined, () => undefined)
    return queued
  }

  const getOneDriveState = async (): Promise<OneDriveState> => {
    await writeQueue
    return { ...DEFAULT_STATE, ...await getJsonSetting<OneDriveState>('onedrive.state') }
  }

  const updateOneDriveState = (updates: Partial<Omit<OneDriveState, 'targetGeneration' | 'folderAncestry'>>) => write((current) => {
    const next = { ...current, ...updates }
    const changed = next.accountId !== current.accountId || next.connected !== current.connected
    return { ...next, targetGeneration: current.targetGeneration + (changed ? 1 : 0) }
  })

  // The time of the last check is a display hint, not worth a database save.
  const recordOneDriveSync = () => write((current) => ({ ...current, lastSyncAt: Date.now() }), { durable: false })

  // Records where a folder sits now and returns everything known to contain it.
  // A view that stops short of the drive root can add folders, but cannot show
  // that the folder left one that was seen before.
  const saveOneDriveAncestors = async (folderId: string, { ancestors, complete }: FolderAncestry) => {
    const merge = (state: OneDriveState) => complete ? ancestors : [...new Set([...ancestors, ...knownAncestors(state, folderId)])]
    const state = await getOneDriveState()
    if (knownAncestors(state, folderId).join('\n') === merge(state).join('\n')) return merge(state)
    return knownAncestors(await write((current) => ({
      ...current, folderAncestry: { ...current.folderAncestry, [folderId.toLowerCase()]: merge(current) },
    })), folderId)
  }

  const updateOneDriveFilePath = (filePath: string) => write((current) => current.filePath === filePath ? current : {
    ...current, filePath, folderId: null, targetMessage: null, lastSyncAt: null,
    targetGeneration: current.targetGeneration + 1,
  })

  const assertOneDriveTarget = async (target: NotebookTarget) => {
    assertMatches(await getOneDriveState(), target)
  }

  return { getOneDriveState, updateOneDriveState, recordOneDriveSync, saveOneDriveAncestors, updateOneDriveFilePath, assertOneDriveTarget }
}

export const {
  getOneDriveState, updateOneDriveState, recordOneDriveSync, saveOneDriveAncestors, updateOneDriveFilePath, assertOneDriveTarget,
} = createOneDriveState({
  getJsonSetting: lazy(() => getJsonSetting),
  updateJsonSetting: lazy(() => updateJsonSetting),
  flushDatabaseSave: lazy(() => flushDatabaseSave),
})
