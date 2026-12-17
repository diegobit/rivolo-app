import { useCallback, useEffect, useRef, useState } from 'react'
import type { SyncProviderId, SyncStatus } from '../../lib/sync'
import { getWorkspaceProviders, isActiveWorkspace } from '../../lib/workspaceRuntime'
import { readDropboxView, useDropboxStore, type DropboxView } from '../../store/useDropboxStore'
import { readGoogleDriveView, useGoogleDriveStore, type GoogleDriveView } from '../../store/useGoogleDriveStore'
import { readOneDriveView, useOneDriveStore, type OneDriveView } from '../../store/useOneDriveStore'
import { useSyncStore } from '../../store/useSyncStore'
import { refreshWorkspaceRelay } from '../../store/workspaceRelays'

// Every notebook reports sync progress through these, shown or not.
export const NOTEBOOK_PROGRESS_EVENTS = ['rivolo:dropbox-progress', 'rivolo:google-drive-progress', 'rivolo:onedrive-progress'] as const

export type NotebookSyncView = {
  dropbox: DropboxView
  googleDrive: GoogleDriveView
  oneDrive: OneDriveView
  activeProvider: SyncProviderId | null
  status: SyncStatus
}

// One notebook's sync bindings, read by workspace ID whether or not the
// Timeline shows it.
export const readNotebookSyncView = async (workspaceId: string): Promise<NotebookSyncView> => {
  const { sync } = getWorkspaceProviders(workspaceId)
  const [dropbox, googleDrive, oneDrive, activeProvider, status] = await Promise.all([
    readDropboxView(workspaceId),
    readGoogleDriveView(workspaceId),
    readOneDriveView(workspaceId),
    sync.getActiveProviderId(),
    sync.getActiveProviderStatus(),
  ])
  return { dropbox, googleDrive, oneDrive, activeProvider, status }
}

// The visible stores describe the notebook the Timeline shows. After a change
// to that notebook they reload too, so the Timeline and header agree.
const reloadShownStores = async (workspaceId: string) => {
  if (!isActiveWorkspace(workspaceId)) return
  await Promise.all([
    useDropboxStore.getState().loadState(),
    useGoogleDriveStore.getState().loadState(),
    useOneDriveStore.getState().loadState(),
  ])
  await useSyncStore.getState().loadState()
}

// Settings' view of the notebook it edits. Background syncs and progress
// events re-read it; `refresh` also reloads the visible stores after a change.
// `onChange` hears every reload, for summaries kept outside this notebook.
export const useNotebookSyncView = (workspaceId: string, onChange?: () => void) => {
  const [view, setView] = useState<NotebookSyncView | null>(null)
  const latest = useRef(0)
  const changed = useRef(onChange)
  useEffect(() => {
    changed.current = onChange
  }, [onChange])

  const reload = useCallback(async () => {
    const request = ++latest.current
    const next = await readNotebookSyncView(workspaceId)
    // A slower, older read never replaces a newer one.
    if (request !== latest.current) return
    setView(next)
    changed.current?.()
  }, [workspaceId])

  // Reads still running when this notebook closes are dropped.
  const dropPendingReads = useCallback(() => {
    latest.current++
  }, [])

  const refresh = useCallback(async () => {
    // A notebook disconnected or pointed elsewhere stops hearing the old one.
    void refreshWorkspaceRelay(workspaceId)
    await reloadShownStores(workspaceId)
    await reload()
  }, [reload, workspaceId])

  useEffect(() => {
    const read = () => {
      void reload().catch((error: unknown) => console.error('[Settings] notebook state failed', { workspaceId, error }))
    }
    read()
    // The visible stores change with syncs of the shown notebook; progress
    // events come from every notebook.
    const stops = [
      useSyncStore.subscribe(read),
      useDropboxStore.subscribe(read),
      useGoogleDriveStore.subscribe(read),
      useOneDriveStore.subscribe(read),
    ]
    for (const event of NOTEBOOK_PROGRESS_EVENTS) window.addEventListener(event, read)
    return () => {
      for (const stop of stops) stop()
      for (const event of NOTEBOOK_PROGRESS_EVENTS) window.removeEventListener(event, read)
      dropPendingReads()
    }
  }, [dropPendingReads, reload, workspaceId])

  return { view, refresh }
}
