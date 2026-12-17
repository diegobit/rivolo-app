import { create } from 'zustand'
import {
  getActiveWorkspaceId,
  getWorkspaceProviders,
  isActiveWorkspace,
  useWorkspaceStore,
} from '../lib/workspaceRuntime'

// One notebook's OneDrive state, read by its workspace ID whether or not it is shown.
export const readOneDriveView = async (workspaceId: string) => {
  const { oneDrive, oneDriveState } = getWorkspaceProviders(workspaceId)
  const [state, status] = await Promise.all([oneDriveState.getOneDriveState(), oneDrive.getOneDriveStatus()])
  return {
    filePath: state.filePath ?? '',
    // Set once Rivolo has verified the folder behind filePath.
    folderId: state.folderId,
    targetMessage: state.targetMessage,
    lastSyncAt: state.lastSyncAt,
    localDirty: status.localDirty,
    hasAuth: state.connected,
    accountId: state.accountId,
    accountEmail: state.accountEmail,
    accountName: state.accountName,
  }
}

export type OneDriveView = Awaited<ReturnType<typeof readOneDriveView>>

export const updateOneDriveTarget = async (workspaceId: string, path: string) => {
  await getWorkspaceProviders(workspaceId).oneDriveState.updateOneDriveFilePath(path)
}

export const useOneDriveStore = create<OneDriveView & { loadState: () => Promise<void> }>((set) => ({
  filePath: '',
  folderId: null,
  targetMessage: null,
  lastSyncAt: null,
  localDirty: false,
  hasAuth: false,
  accountId: null,
  accountEmail: null,
  accountName: null,

  loadState: async () => {
    const workspaceId = getActiveWorkspaceId()
    const view = await readOneDriveView(workspaceId)
    if (isActiveWorkspace(workspaceId)) set(view)
  },
}))

useWorkspaceStore.subscribe((state, previous) => {
  if (state.activeId !== previous.activeId) void useOneDriveStore.getState().loadState()
})
