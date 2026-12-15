import { useEffect } from 'react'
import { listWorkspaceDatabaseRuntimes } from '../lib/db'
import { useWorkspaceStore } from '../lib/workspaceRuntime'
import { claimPrimaryTabForSync, releasePrimaryTab } from '../lib/tabSyncCoordinator'

const reportLifecycleFailure = (event: string, error: unknown) => {
  console.error(`[DB] lifecycle ${event} failed`, { error })
}

// Only live, registered runtimes are touched. A deleted legacy notebook is
// absent from this list, so lifecycle events never recreate its snapshot.
const liveDatabases = () => listWorkspaceDatabaseRuntimes()

const checkpointAll = () => {
  let failure: unknown = null
  for (const database of liveDatabases()) {
    try {
      database.checkpointDatabaseSynchronously()
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}

const flushAll = async () => {
  const databases = liveDatabases()
  const results = await Promise.allSettled(databases.map((database) => database.flushDatabaseSave()))
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failure) throw failure.reason
}

const warmAll = async () => {
  await Promise.all(liveDatabases().map((database) => database.warmDatabaseForVisiblePage()))
}

export const useDatabaseLifecycle = () => {
  const workspaceStatus = useWorkspaceStore((state) => state.status)
  useEffect(() => {
    if (workspaceStatus !== 'ready') return
    void warmAll().catch((error: unknown) => {
      reportLifecycleFailure('warm', error)
    })

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        try {
          checkpointAll()
        } catch (error) {
          reportLifecycleFailure('hidden checkpoint', error)
        }
        return
      }

      void warmAll()
        .then(() => flushAll())
        .catch((error: unknown) => reportLifecycleFailure('resume', error))
    }

    const handlePageHide = () => {
      try {
        checkpointAll()
      } catch (error) {
        reportLifecycleFailure('pagehide checkpoint', error)
      } finally {
        releasePrimaryTab()
      }
    }

    const handlePageShow = () => {
      if (document.visibilityState !== 'visible') return
      void warmAll()
        .then(() => {
          claimPrimaryTabForSync()
          return flushAll()
        })
        .catch((error: unknown) => reportLifecycleFailure('pageshow', error))
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pagehide', handlePageHide)
    window.addEventListener('pageshow', handlePageShow)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('pagehide', handlePageHide)
      window.removeEventListener('pageshow', handlePageShow)
    }
  }, [workspaceStatus])
}
