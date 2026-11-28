import { useEffect } from 'react'
import {
  checkpointDatabaseSynchronously,
  flushDatabaseSave,
  listWorkspaceDatabaseRuntimes,
  warmDatabaseForVisiblePage,
} from '../lib/db'
import { claimPrimaryTabForSync, releasePrimaryTabForPageHide } from '../lib/tabSyncCoordinator'

const reportLifecycleFailure = (event: string, error: unknown) => {
  console.error(`[DB] lifecycle ${event} failed`, { error })
}

// The legacy snapshot keeps its direct bindings; other notebooks this tab
// opened get the same lifecycle checkpoints.
const otherWorkspaces = () => listWorkspaceDatabaseRuntimes()

const checkpointAll = () => {
  let failure: unknown = null
  for (const checkpoint of [checkpointDatabaseSynchronously, ...otherWorkspaces().map((database) => database.checkpointDatabaseSynchronously)]) {
    try {
      checkpoint()
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}

const flushAll = async () => {
  await flushDatabaseSave()
  await Promise.all(otherWorkspaces().map((database) => database.flushDatabaseSave()))
}

export const useDatabaseLifecycle = () => {
  useEffect(() => {
    void warmDatabaseForVisiblePage().catch((error: unknown) => {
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

      void warmDatabaseForVisiblePage()
        .then(() => flushAll())
        .catch((error: unknown) => reportLifecycleFailure('resume', error))
    }

    const handlePageHide = () => {
      try {
        checkpointAll()
      } catch (error) {
        reportLifecycleFailure('pagehide checkpoint', error)
      } finally {
        releasePrimaryTabForPageHide()
      }
    }

    const handlePageShow = () => {
      if (document.visibilityState !== 'visible') return
      void warmDatabaseForVisiblePage()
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
  }, [])
}
