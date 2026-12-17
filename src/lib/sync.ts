import { dropboxProvider } from './dropbox'
import { googleDriveProvider } from './googleDrive'
import { oneDriveProvider } from './oneDrive'
import { getSyncState, updateSyncState } from './syncState'
import { lazy } from './lazy'
import type { SyncProviderId } from './syncState'

export type { SyncProviderId } from './syncState'

export type SyncStatus = {
  connected: boolean
  targetName: string | null
  lastRemoteVersion: string | null
  lastSyncAt: number | null
  lastPullAt: number | null
  lastPushAt: number | null
  localDirty: boolean
  accountName: string | null
  accountEmail: string | null
  notebookChannel?: string | null
  offlineReady?: boolean
  daily?: boolean
}

export type SyncPullResult = {
  status: 'noop' | 'pulled'
  deferredDayIds?: string[]
}

export type SyncPullOptions = {
  force?: boolean
  allowUnsafeImport?: boolean
  dayIds?: string[]
  // After a failed daily push, catch up without retrying its writes.
  skipDirty?: boolean
}

export type SyncPushResult =
  | {
      status: 'clean'
    }
  | {
      status: 'blocked'
      reason: 'remote_missing' | 'remote_changed'
    }
  | {
      status: 'pushed'
      attention?: string
      localUpdated?: boolean
    }

export type SyncProvider = {
  id: SyncProviderId
  getStatus: () => Promise<SyncStatus>
  pull: (options?: SyncPullOptions) => Promise<SyncPullResult>
  push: (force?: boolean) => Promise<SyncPushResult>
  // Disconnect clears this workspace's own sign-in. keepGrant leaves a Google
  // grant in place that the other workspace's sign-in shares.
  disconnect: (options?: { keepGrant?: boolean }) => Promise<void>
  migrate?: () => Promise<void>
}

export type SyncRouterDeps = {
  providers: Record<SyncProviderId, SyncProvider>
  getSyncState: typeof getSyncState
  updateSyncState: typeof updateSyncState
}

// One router per workspace: the active provider and push coalescing belong to
// that workspace's notebook.
export const createSync = ({ providers, getSyncState, updateSyncState }: SyncRouterDeps) => {
  let pushInFlight: Promise<SyncPushResult> | null = null
  let queuedForcePush: Promise<SyncPushResult> | null = null

  const EMPTY_STATUS: SyncStatus = {
    connected: false,
    targetName: null,
    lastRemoteVersion: null,
    lastSyncAt: null,
    lastPullAt: null,
    lastPushAt: null,
    localDirty: false,
    accountName: null,
    accountEmail: null,
  }

  const getProviderStatus = async (providerId: SyncProviderId) => providers[providerId].getStatus()

  const getActiveProviderId = async () => {
    const state = await getSyncState()
    return state.activeProvider
  }

  const setActiveProviderId = async (providerId: SyncProviderId | null) => {
    const state = await updateSyncState({ activeProvider: providerId })
    return state.activeProvider
  }

  const getActiveProvider = async () => {
    const providerId = await getActiveProviderId()
    return providerId ? providers[providerId] : null
  }

  const getActiveProviderStatus = async () => {
    const provider = await getActiveProvider()
    if (!provider) return EMPTY_STATUS
    return provider.getStatus()
  }

  const pullFromSync = async (options: SyncPullOptions = {}) => {
    const provider = await getActiveProvider()
    if (!provider) {
      throw new Error('No sync provider connected.')
    }
    return provider.pull(options)
  }

  const pushToSync = async (force = false) => {
    const provider = await getActiveProvider()
    if (!provider) {
      throw new Error('No sync provider connected.')
    }

    const trackPush = (pushPromise: Promise<SyncPushResult>) => {
      pushInFlight = pushPromise
      pushPromise.then(
        () => {
          if (pushInFlight === pushPromise) {
            pushInFlight = null
          }
          if (queuedForcePush === pushPromise) {
            queuedForcePush = null
          }
        },
        () => {
          if (pushInFlight === pushPromise) {
            pushInFlight = null
          }
          if (queuedForcePush === pushPromise) {
            queuedForcePush = null
          }
        },
      )
      return pushPromise
    }

    if (pushInFlight) {
      if (force && !queuedForcePush) {
        console.info('[Sync] push:force-queued')
        const currentPush = pushInFlight
        queuedForcePush = currentPush.then(
          () => provider.push(true),
          () => provider.push(true),
        )
        return trackPush(queuedForcePush)
      }

      console.info(force ? '[Sync] push:force-coalesced' : '[Sync] push:coalesced')
      return pushInFlight
    }

    return trackPush(provider.push(force))
  }

  const disconnectProvider = async (providerId: SyncProviderId, options?: { keepGrant?: boolean }) => {
    await providers[providerId].disconnect(options)
    if ((await getActiveProviderId()) === providerId) {
      await setActiveProviderId(null)
    }
  }

  const getEmptySyncStatus = () => EMPTY_STATUS

  const migrateActiveNotebook = async () => {
    const provider = await getActiveProvider()
    if (!provider?.migrate) throw new Error('This provider does not need a daily sync upgrade.')
    await provider.migrate()
    await provider.pull()
    return provider.push()
  }

  return {
    getProviderStatus, getActiveProviderId, setActiveProviderId, getActiveProviderStatus, pullFromSync,
    pushToSync, disconnectProvider, getEmptySyncStatus, migrateActiveNotebook,
  }
}

export const {
  getProviderStatus, getActiveProviderId, setActiveProviderId, getActiveProviderStatus, pullFromSync,
  pushToSync, disconnectProvider, getEmptySyncStatus, migrateActiveNotebook,
} = createSync({
  providers: {
    dropbox: dropboxProvider,
    'google-drive': googleDriveProvider,
    onedrive: oneDriveProvider,
  },
  getSyncState: lazy(() => getSyncState),
  updateSyncState: lazy(() => updateSyncState),
})
