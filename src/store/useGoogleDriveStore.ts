import { create } from 'zustand'
import { DEFAULT_GOOGLE_DRIVE_FILE_NAME, type getGoogleDriveState } from '../lib/googleDriveState'
import {
  getActiveWorkspaceId,
  getWorkspaceProviders,
  isActiveWorkspace,
  useWorkspaceStore,
} from '../lib/workspaceRuntime'

export type GoogleDriveViewState = {
  connected: boolean
  fileId: string | null
  folderId: string | null
  fileName: string
  lastRemoteVersion: string | null
  lastSyncAt: number | null
  localDirty: boolean
  accountId: string | null
  accountEmail: string | null
  accountName: string | null
  loadState: () => Promise<void>
  updateFileName: (fileName: string) => Promise<void>
}

const stateToView = (state: Awaited<ReturnType<typeof getGoogleDriveState>>) => ({
  connected: state.connected,
  fileId: state.fileId,
  folderId: state.folderId,
  fileName: state.fileName,
  lastRemoteVersion: state.lastRemoteVersion,
  lastSyncAt: state.lastSyncAt,
  localDirty: state.localDirty,
  accountId: state.accountId,
  accountEmail: state.accountEmail,
  accountName: state.accountName,
})

export const useGoogleDriveStore = create<GoogleDriveViewState>((set) => ({
  connected: false,
  fileId: null,
  folderId: null,
  fileName: DEFAULT_GOOGLE_DRIVE_FILE_NAME,
  lastRemoteVersion: null,
  lastSyncAt: null,
  localDirty: false,
  accountId: null,
  accountEmail: null,
  accountName: null,

  loadState: async () => {
    const workspaceId = getActiveWorkspaceId()
    const view = stateToView(await getWorkspaceProviders(workspaceId).googleDriveState.getGoogleDriveState())
    if (isActiveWorkspace(workspaceId)) set(view)
  },
  updateFileName: async (fileName) => {
    const workspaceId = getActiveWorkspaceId()
    const view = stateToView(await getWorkspaceProviders(workspaceId).googleDriveState.updateGoogleDriveFileName(fileName))
    if (isActiveWorkspace(workspaceId)) set(view)
  },
}))

useWorkspaceStore.subscribe((state, previous) => {
  if (state.activeId !== previous.activeId) void useGoogleDriveStore.getState().loadState()
})
