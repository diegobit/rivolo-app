import { create } from 'zustand'
import type { getDropboxState } from '../lib/dropboxState'
import {
  getActiveWorkspaceId,
  getWorkspaceProviders,
  isActiveWorkspace,
  useWorkspaceStore,
} from '../lib/workspaceRuntime'

export type DropboxViewState = {
  filePath: string
  lastRemoteRev: string | null
  lastSyncAt: number | null
  localDirty: boolean
  hasAuth: boolean
  accountId: string | null
  accountEmail: string | null
  accountName: string | null
  loadState: () => Promise<void>
  updateFilePath: (path: string) => Promise<void>
}

const stateToView = (state: Awaited<ReturnType<typeof getDropboxState>>) => ({
  filePath: state.filePath ?? '',
  lastRemoteRev: state.lastRemoteRev,
  lastSyncAt: state.lastSyncAt,
  localDirty: state.localDirty,
  hasAuth: state.connected,
  accountId: state.accountId,
  accountEmail: state.accountEmail,
  accountName: state.accountName,
})

export type DropboxView = ReturnType<typeof stateToView>

// One notebook's Dropbox state, read by its workspace ID whether or not it is shown.
export const readDropboxView = async (workspaceId: string) =>
  stateToView(await getWorkspaceProviders(workspaceId).dropboxState.getDropboxState())

export const updateDropboxTarget = async (workspaceId: string, path: string) =>
  stateToView(await getWorkspaceProviders(workspaceId).dropboxState.updateDropboxFilePath(path))

export const useDropboxStore = create<DropboxViewState>((set) => ({
  filePath: '',
  lastRemoteRev: null,
  lastSyncAt: null,
  localDirty: false,
  hasAuth: false,
  accountId: null,
  accountEmail: null,
  accountName: null,

  loadState: async () => {
    const workspaceId = getActiveWorkspaceId()
    const view = await readDropboxView(workspaceId)
    if (isActiveWorkspace(workspaceId)) set(view)
  },
  updateFilePath: async (path: string) => {
    const workspaceId = getActiveWorkspaceId()
    const view = await updateDropboxTarget(workspaceId, path)
    if (isActiveWorkspace(workspaceId)) set(view)
  },
}))

useWorkspaceStore.subscribe((state, previous) => {
  if (state.activeId !== previous.activeId) void useDropboxStore.getState().loadState()
})
