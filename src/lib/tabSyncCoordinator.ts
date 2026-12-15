const PRIMARY_LEASE_KEY = 'rivolo.sync.primary-tab'
const PRIMARY_HEARTBEAT_MS = 5_000
const PRIMARY_LEASE_TTL_MS = 20_000

type PrimaryLease = {
  ownerId: string
  expiresAt: number
}

export type TabSyncSnapshot = {
  isPrimary: boolean
  databaseStale: boolean
}

export const DATABASE_STALE_RELOAD_MESSAGE =
  'This tab has older local data. Reload before editing or syncing.'
export const SYNC_PAUSED_SECONDARY_MESSAGE =
  'Sync is paused in this tab because another Rivolo tab is active.'

const TAB_ID =
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`

let coordinatorStarted = false

const listeners = new Set<() => void>()
const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined'

const getStorage = () => {
  if (!isBrowser()) return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

const readLease = (): PrimaryLease | null => {
  try {
    const raw = getStorage()?.getItem(PRIMARY_LEASE_KEY)
    if (!raw) return null
    const lease = JSON.parse(raw) as Partial<PrimaryLease>
    if (typeof lease.ownerId !== 'string' || typeof lease.expiresAt !== 'number') return null
    return lease.expiresAt > Date.now() ? (lease as PrimaryLease) : null
  } catch {
    return null
  }
}

export const isPrimaryTab = () => {
  if (!isBrowser()) return true
  if (!getStorage()) return false
  const lease = readLease()
  return lease?.ownerId === TAB_ID
}

let snapshot: TabSyncSnapshot = {
  isPrimary: isPrimaryTab(),
  databaseStale: false,
}

type DatabaseRevisionScopeEntry = {
  isStale: () => boolean
  checkPersistedRevision: () => void
  dispose?: () => void
}

const revisionScopes = new Set<DatabaseRevisionScopeEntry>()

// A lock can be granted before the previous tab's storage event arrives.
export const assertCurrentSyncSnapshots = () => {
  for (const scope of revisionScopes) scope.checkPersistedRevision()
  if (anyDatabaseStale()) throw new Error(DATABASE_STALE_RELOAD_MESSAGE)
}
const anyDatabaseStale = () => [...revisionScopes].some((scope) => scope.isStale())

const refreshSnapshot = () => {
  const next = { isPrimary: isPrimaryTab(), databaseStale: anyDatabaseStale() }
  if (
    next.isPrimary === snapshot.isPrimary &&
    next.databaseStale === snapshot.databaseStale
  ) {
    return
  }
  snapshot = next
  listeners.forEach((listener) => listener())
}

export const createDatabaseRevisionScope = (databaseKey?: string, onStale?: () => void) => {
  // Use the original names for the legacy snapshot so an already-open app
  // still hears its writes. Other snapshots never publish to the legacy scope.
  const suffix = databaseKey ? `:${databaseKey}` : ''
  const revisionKey = `rivolo.db.persisted-revision${suffix}`
  const channelName = `rivolo-db${suffix}`
  let loaded = false
  let stale = false
  let revision = 0
  let persistedRevision: string | null = null
  const readPersistedRevision = () => {
    try {
      return getStorage()?.getItem(revisionKey) ?? null
    } catch {
      return null
    }
  }
  let listening = false
  let disposed = false
  let channel: BroadcastChannel | null = null
  let storageListener: ((event: StorageEvent) => void) | null = null

  const receive = (value: unknown) => {
    if (disposed || !loaded || stale || !value || typeof value !== 'object') return
    const message = value as { sourceTabId?: unknown; revision?: unknown }
    if (typeof message.sourceTabId !== 'string' || message.sourceTabId === TAB_ID ||
        typeof message.revision !== 'number') return
    stale = true
    onStale?.()
    refreshSnapshot()
  }

  const start = () => {
    if (disposed || !isBrowser() || listening) return
    listening = true
    storageListener = (event: StorageEvent) => {
      if (event.key !== revisionKey || !event.newValue) return
      try {
        receive(JSON.parse(event.newValue))
      } catch {
        // Ignore malformed cross-tab state.
      }
    }
    window.addEventListener('storage', storageListener)
    if (typeof BroadcastChannel === 'undefined') return
    try {
      channel = new BroadcastChannel(channelName)
      channel.onmessage = (event: MessageEvent<unknown>) => receive(event.data)
    } catch {
      channel = null
    }
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    revisionScopes.delete(scope)
    if (storageListener && typeof window !== 'undefined') {
      window.removeEventListener('storage', storageListener)
    }
    storageListener = null
    try {
      channel?.close()
    } catch {
      // A channel already closed by the browser needs no further cleanup.
    }
    channel = null
    refreshSnapshot()
  }

  const scope = {
    isStale: () => !disposed && stale,
    checkPersistedRevision: () => {
      if (disposed || !loaded || stale) return
      const current = readPersistedRevision()
      if (!current || current === persistedRevision) return
      try {
        receive(JSON.parse(current))
      } catch {
        // Ignore malformed cross-tab state.
      }
    },
    beginDatabaseSnapshotLoad: () => {
      if (disposed) throw new Error('This workspace was deleted.')
      persistedRevision = readPersistedRevision()
      loaded = true
      start()
    },
    broadcastDatabasePersisted: () => {
      if (disposed) return
      const message = { sourceTabId: TAB_ID, revision: ++revision }
      start()
      try {
        channel?.postMessage(message)
      } catch {
        // localStorage below remains the fallback path.
      }
      try {
        persistedRevision = JSON.stringify(message)
        getStorage()?.setItem(revisionKey, persistedRevision)
      } catch {
        // BroadcastChannel already handled capable browsers.
      }
    },
    assertDatabaseWritable: () => {
      if (disposed) throw new Error('This workspace was deleted.')
      if (stale) throw new Error(DATABASE_STALE_RELOAD_MESSAGE)
    },
    dispose,
  }
  // Any notebook saved by a newer tab makes this tab read-only: sync and the
  // workspace chooser can write either notebook.
  revisionScopes.add(scope)
  return scope
}

const legacyDatabaseRevision = createDatabaseRevisionScope()
const startCrossTabEvents = () => {
  window.addEventListener('storage', (event) => {
    if (event.key === PRIMARY_LEASE_KEY) refreshSnapshot()
  })
}

export const claimPrimaryTab = () => {
  const storage = getStorage()
  if (!isBrowser()) return true
  if (!storage) return false

  const activeLease = readLease()
  if (activeLease && activeLease.ownerId !== TAB_ID) {
    refreshSnapshot()
    return false
  }

  try {
    storage.setItem(
      PRIMARY_LEASE_KEY,
      JSON.stringify({ ownerId: TAB_ID, expiresAt: Date.now() + PRIMARY_LEASE_TTL_MS }),
    )
  } catch {
    refreshSnapshot()
    return false
  }

  const claimed = readLease()?.ownerId === TAB_ID
  refreshSnapshot()
  return claimed
}

export const releasePrimaryTab = () => {
  const storage = getStorage()
  if (!storage || readLease()?.ownerId !== TAB_ID) return
  try {
    storage.removeItem(PRIMARY_LEASE_KEY)
  } catch {
    // Storage may be unavailable while the page is closing.
  }
  refreshSnapshot()
}

export const startPrimaryTabCoordinator = () => {
  if (!isBrowser() || coordinatorStarted) return
  coordinatorStarted = true
  startCrossTabEvents()

  const heartbeat = () => {
    if (document.visibilityState === 'visible') {
      claimPrimaryTab()
    } else {
      refreshSnapshot()
    }
  }
  heartbeat()
  window.setInterval(heartbeat, PRIMARY_HEARTBEAT_MS)
  document.addEventListener('visibilitychange', heartbeat)
}

export const subscribeTabSync = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const getTabSyncSnapshot = () => snapshot

export const getTabSyncBlockReason = () => {
  if (anyDatabaseStale()) return DATABASE_STALE_RELOAD_MESSAGE
  return isPrimaryTab() ? null : SYNC_PAUSED_SECONDARY_MESSAGE
}

export const claimPrimaryTabForSync = () => {
  if (anyDatabaseStale()) return DATABASE_STALE_RELOAD_MESSAGE
  return claimPrimaryTab() ? null : SYNC_PAUSED_SECONDARY_MESSAGE
}

export const {
  beginDatabaseSnapshotLoad,
  broadcastDatabasePersisted,
  assertDatabaseWritable,
} = legacyDatabaseRevision
