import { useSyncExternalStore } from 'react'
import { getDatabasePersistFailureSnapshot, subscribeDatabasePersistFailure } from '../lib/db'
import { getWorkspaceStorage, useWorkspaceStore } from '../lib/workspaceRuntime'

export const useDatabasePersistFailure = () => {
  const activeId = useWorkspaceStore((state) => state.activeId)
  const { database } = getWorkspaceStorage(activeId)
  const legacyFailure = useSyncExternalStore(
    subscribeDatabasePersistFailure,
    getDatabasePersistFailureSnapshot,
    getDatabasePersistFailureSnapshot,
  )
  const activeFailure = useSyncExternalStore(
    database.subscribeDatabasePersistFailure,
    database.getDatabasePersistFailureSnapshot,
    database.getDatabasePersistFailureSnapshot,
  )
  return activeFailure ?? legacyFailure
}
