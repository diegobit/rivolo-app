import { markOneDriveLocalDirty, markOneDriveLocalDirtyInDatabase } from './oneDriveState'
import { markDropboxLocalDirty, markDropboxLocalDirtyInDatabase } from './dropboxState'
import { markGoogleDriveLocalDirty, markGoogleDriveLocalDirtyInDatabase } from './googleDriveState'
import { lazy } from './lazy'
import type { SyncProviderId } from './syncState'
import type { RivoloDatabase } from './sqliteRuntime'

// Runs inside the note write's transaction, so the dirty flag cannot be lost
// if the tab closes between the note write and a separate settings write.
// It changes only the database it is given, so every workspace can use it.
export const markSyncLocalDirtyInDatabase = (db: RivoloDatabase, excludeProvider?: SyncProviderId) => {
  if (excludeProvider !== 'onedrive') markOneDriveLocalDirtyInDatabase(db)
  if (excludeProvider !== 'dropbox') markDropboxLocalDirtyInDatabase(db)
  if (excludeProvider !== 'google-drive') markGoogleDriveLocalDirtyInDatabase(db)
}

export type SyncDirtyStates = {
  markOneDriveLocalDirty: () => Promise<void>
  markDropboxLocalDirty: () => Promise<void>
  markGoogleDriveLocalDirty: () => Promise<void>
}

export const createSyncDirty = (states: SyncDirtyStates) => {
  const markSyncLocalDirty = async (_dayIds?: string[], options: { excludeProvider?: SyncProviderId } = {}) => {
    // Per-day intent is captured transactionally by the SQLite journal. Other
    // providers deliberately keep their existing whole-notebook dirty flag.
    await Promise.all([
      options.excludeProvider !== 'onedrive' && states.markOneDriveLocalDirty(),
      options.excludeProvider !== 'dropbox' && states.markDropboxLocalDirty(),
      options.excludeProvider !== 'google-drive' && states.markGoogleDriveLocalDirty(),
    ])
  }
  return { markSyncLocalDirty, markSyncLocalDirtyInDatabase }
}

export const { markSyncLocalDirty } = createSyncDirty({
  markOneDriveLocalDirty: lazy(() => markOneDriveLocalDirty),
  markDropboxLocalDirty: lazy(() => markDropboxLocalDirty),
  markGoogleDriveLocalDirty: lazy(() => markGoogleDriveLocalDirty),
})
