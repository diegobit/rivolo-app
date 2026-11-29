import { SYNC_PROVIDER_LABELS } from '../lib/syncState'
import { claimPrimaryTabForSync, getTabSyncBlockReason } from '../lib/tabSyncCoordinator'
import {
  getActiveWorkspaceId,
  getWorkspaceProviders,
  getWorkspaceStorage,
  assertWorkspaceCanSync,
  isActiveWorkspace,
  registerWorkspaceLeaveHook,
  useWorkspaceStore,
} from '../lib/workspaceRuntime'
import { workspaceIdForRole } from '../lib/workspaceRegistry'
import { useDaysStore } from './useDaysStore'
import { useSyncStore } from './useSyncStore'

// Every queued operation names the notebook it was started for. Results only
// refresh the visible stores while that notebook is still shown.
const bindWorkspace = (id = getActiveWorkspaceId()) => {
  const sync = getWorkspaceProviders(id).sync
  // Every remote operation first checks that this notebook may sync now: its
  // workspaces are open and the device's provider sign-in is its account.
  const guarded = {
    ...sync,
    pullFromSync: async (...args: Parameters<typeof sync.pullFromSync>) => {
      await assertWorkspaceCanSync(id)
      return sync.pullFromSync(...args)
    },
    pushToSync: async (...args: Parameters<typeof sync.pushToSync>) => {
      await assertWorkspaceCanSync(id)
      return sync.pushToSync(...args)
    },
    migrateActiveNotebook: async () => {
      await assertWorkspaceCanSync(id)
      return sync.migrateActiveNotebook()
    },
  }
  return {
    id,
    sync: guarded,
    editor: getWorkspaceStorage(id).editor,
    isActive: () => isActiveWorkspace(id),
  }
}

type SyncQueueOperation = 'pull' | 'push'

const AUTO_PUSH_DELAY_MS = 7_000

let syncQueueTail: Promise<void> = Promise.resolve()

const enqueueSyncOperation = async <T>(operation: SyncQueueOperation, runner: () => Promise<T>, options: { quiet?: boolean } = {}) => {
  const run = async () => {
    // A notebook that is not shown syncs without the visible indicator.
    if (options.quiet) return runner()
    useSyncStore.getState().setSyncing(true, operation)
    try {
      return await runner()
    } finally {
      useSyncStore.getState().setSyncing(false)
    }
  }

  const queuedRun = syncQueueTail.then(run, run)
  syncQueueTail = queuedRun.then(
    () => undefined,
    () => undefined,
  )
  return queuedRun
}

const requirePrimarySyncTab = () => {
  const reason = claimPrimaryTabForSync()
  if (reason) throw new Error(reason)
}

const canRunAutoSync = () => getTabSyncBlockReason() === null

const activeProviderLabel = () => {
  const providerId = useSyncStore.getState().activeProvider
  return providerId ? SYNC_PROVIDER_LABELS[providerId] : 'Sync provider'
}

// OneDrive keeps one issue per category (files, relay) so clearing one does not
// hide another; other providers keep a single attention item.
export const recordSyncAttention = (
  operation: 'pull' | 'push',
  message: string,
  options: { category?: string; blocked?: boolean } = {},
) => {
  const { category = 'files', blocked = false } = options
  const state = useSyncStore.getState()
  if (
    state.syncAttention?.operation === operation &&
    state.syncAttention.message === message &&
    (state.syncAttention.blocked ?? false) === blocked
  ) {
    return
  }
  const attention = { operation, message, at: Date.now(), ...(blocked ? { blocked } : {}) }
  if ((state.activeProvider === 'onedrive' || state.status.daily)) state.setSyncIssue(`${state.activeProvider}:${state.status.targetName}:${category}`, attention)
  else state.setSyncAttention(attention)
}

export const clearSyncIssue = (category: string) => {
  const state = useSyncStore.getState()
  state.setSyncIssue?.(`${state.activeProvider}:${state.status.targetName}:${category}`, null)
}

const clearSyncAttention = () => {
  if (useSyncStore.getState().syncAttention) {
    if (usesDailySync()) clearSyncIssue('files')
    else useSyncStore.getState().setSyncAttention(null)
  }
}

// These messages render inside the sync-attention alert, which shows its own
// recovery buttons in both Basic and Advanced mode — so they describe the
// situation without naming any button that could be absent from the mode.
export const blockedPushMessage = (reason: 'remote_missing' | 'remote_changed') => {
  const label = activeProviderLabel()
  return reason === 'remote_missing'
    ? `${label} file is missing. Local data is safe — keep this device's notes to recreate it.`
    : `${label} changed remotely. Choose which copy to keep.`
}

export const recordBlockedPush = (reason: 'remote_missing' | 'remote_changed') =>
  recordSyncAttention('push', blockedPushMessage(reason), { blocked: true })

export const pullFromSyncAndRefresh = async (options?: {
  force?: boolean
  allowUnsafeImport?: boolean
  dayIds?: string[]
}) => {
  const workspace = bindWorkspace()
  return enqueueSyncOperation('pull', async () => {
    requirePrimarySyncTab()
    const force = options?.force ?? false
    if (!force) {
      const status = await workspace.sync.getActiveProviderStatus()
      if (status.localDirty && !status.daily && !usesDailySync()) {
        if (workspace.isActive()) await useSyncStore.getState().loadState()
        return { status: 'noop' as const }
      }
    }

    let result
    try { result = await workspace.sync.pullFromSync({
      force,
      allowUnsafeImport: options?.allowUnsafeImport,
      ...(options?.dayIds ? { dayIds: options.dayIds } : {}),
    }) } catch (error) {
      if (workspace.isActive() && usesDailySync()) {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
        await useSyncStore.getState().loadState()
      }
      throw error
    }
    if (!workspace.isActive()) return result
    if (result.status === 'pulled') {
      if (usesDailySync()) {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
      } else {
        await useDaysStore.getState().loadTimeline()
      }
    }
    await useSyncStore.getState().loadState()
    if (result.status === 'pulled' || (!workspace.editor.getPendingEditorDayIds().size && !(await workspace.sync.getActiveProviderStatus()).localDirty)) {
      clearSyncAttention()
    }
    return result
  })
}

export const pushToSyncAndRefresh = async (force = false, workspaceId?: string) => {
  const workspace = bindWorkspace(workspaceId)
  return enqueueSyncOperation('push', async () => {
    requirePrimarySyncTab()
    const result = await workspace.sync.pushToSync(force)
    if (!workspace.isActive()) return result
    if (result.status === 'pushed' && result.localUpdated) {
      await useDaysStore.getState().loadTimeline({ preserveWindow: true })
    }
    await useSyncStore.getState().loadState()
    if (result.status === 'pushed' && result.attention) {
      recordSyncAttention('push', result.attention)
    } else if (result.status === 'pushed' ||
      (result.status === 'clean' && useSyncStore.getState().syncAttention?.operation !== 'pull' &&
        !workspace.editor.getPendingEditorDayIds().size && !(await workspace.sync.getActiveProviderStatus()).localDirty)) {
      clearSyncAttention()
    }
    return result
  })
}

// Each notebook keeps its own delayed push and in-flight run, so an edit in
// one workspace never schedules, retargets or waits on another one's push.
const autoPushTimers = new Map<string, number>()
const autoPushRuns = new Map<string, Promise<void>>()
const autoPushRequested = new Set<string>()

const pushOnce = (workspaceId: string) => pushToSyncAndRefresh(false, workspaceId).then(
  (result) => {
    if (result.status === 'blocked' && isActiveWorkspace(workspaceId)) {
      recordBlockedPush(result.reason)
    }
  },
  (error: unknown) => {
    if (!isActiveWorkspace(workspaceId)) return
    recordSyncAttention(
      'push',
      error instanceof Error ? error.message : 'Automatic push failed.',
    )
  },
)

// One drain per notebook covers follow-up pushes requested while it runs, so
// a flush resolves only after the last requested push has finished.
const runAutoPush = (workspaceId: string): Promise<void> => {
  if (!canRunAutoSync()) {
    return Promise.resolve()
  }

  const drain = autoPushRuns.get(workspaceId)
  if (drain) {
    autoPushRequested.add(workspaceId)
    return drain
  }

  const run = (async () => {
    do {
      autoPushRequested.delete(workspaceId)
      await pushOnce(workspaceId)
    } while (autoPushRequested.has(workspaceId))
  })().finally(() => {
    autoPushRuns.delete(workspaceId)
  })
  autoPushRuns.set(workspaceId, run)
  return run
}

// The editor passes the notebook it was mounted for; without one, the shown
// notebook scheduled the push.
export const scheduleAutoPushToSync = (workspaceId = getActiveWorkspaceId()) => {
  if (!canRunAutoSync()) {
    return
  }

  const pending = autoPushTimers.get(workspaceId)
  if (pending !== undefined) window.clearTimeout(pending)
  autoPushTimers.set(workspaceId, window.setTimeout(() => {
    autoPushTimers.delete(workspaceId)
    void runAutoPush(workspaceId)
  }, AUTO_PUSH_DELAY_MS))
}

const flushWorkspaceAutoPush = async (workspaceId: string) => {
  const pending = autoPushTimers.get(workspaceId)
  if (pending === undefined) {
    await autoPushRuns.get(workspaceId)
    return
  }
  window.clearTimeout(pending)
  autoPushTimers.delete(workspaceId)
  await runAutoPush(workspaceId)
}

export const flushAutoPushToSync = async (workspaceId?: string) => {
  if (!canRunAutoSync()) {
    return
  }
  if (workspaceId) {
    await flushWorkspaceAutoPush(workspaceId)
    return
  }
  const ids = new Set([...autoPushTimers.keys(), ...autoPushRuns.keys()])
  await Promise.all([...ids].map((id) => flushWorkspaceAutoPush(id)))
}

const usesDailySync = () => {
  const { activeProvider, status } = useSyncStore.getState()
  return activeProvider === 'onedrive' || Boolean(status.daily)
}

export const migrateActiveNotebookAndRefresh = () => {
  const workspace = bindWorkspace()
  return enqueueSyncOperation('push', async () => {
    requirePrimarySyncTab()
    try {
      const result = await workspace.sync.migrateActiveNotebook()
      if (workspace.isActive() && result.status === 'pushed' && result.attention) recordSyncAttention('push', result.attention)
      return result
    } finally {
      if (workspace.isActive()) {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
        await useSyncStore.getState().loadState()
      }
    }
  })
}

// Before another notebook is shown, start pushing this one's saved edits.
// The switch does not wait for the network: pushes and queued syncs are bound
// to their workspace and finish in the background.
registerWorkspaceLeaveHook((workspaceId) => {
  void flushAutoPushToSync(workspaceId).catch((error: unknown) => {
    console.error('[Sync] push after leaving a workspace failed', { error })
  })
}, 'sync')

// A remote change for a workspace that is not shown is pulled into it
// quietly, so it is current when opened. If it was opened meanwhile, the pull
// refreshes the timeline like any other.
// Resolves false when the change could not be pulled, so the workspace is no
// longer known to be current.
export const pullHiddenWorkspace = async (workspaceId: string, dayIds?: string[]) => {
  if (!canRunAutoSync() || !navigator.onLine) return false
  if (isActiveWorkspace(workspaceId)) {
    return pullFromSyncAndRefresh(dayIds?.length ? { dayIds } : {}).then(() => true, (error: unknown) => {
      console.warn('[Sync] remote change pull failed', { workspaceId, error })
      return false
    })
  }
  const { sync } = bindWorkspace(workspaceId)
  try {
    return await enqueueSyncOperation('pull', async () => {
      if (getTabSyncBlockReason()) return false
      const result = await sync.pullFromSync({ force: false, ...(dayIds?.length ? { dayIds } : {}) })
      // Opened while the pull ran: show what it brought.
      if (isActiveWorkspace(workspaceId) && result.status === 'pulled') {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
        await useSyncStore.getState().loadState()
      }
      return true
    }, { quiet: true })
  } catch (error) {
    console.warn('[Sync] hidden workspace pull failed', { workspaceId, error })
    return false
  }
}

// Workspaces that are not shown catch up when the app returns to the
// foreground or reconnects; the shown one syncs through useAutoSync. Their
// problems surface when the workspace is opened and runs its own sync.
export const catchUpInactiveWorkspaces = async () => {
  const { registry, activeId } = useWorkspaceStore.getState()
  if (!registry || !canRunAutoSync() || !navigator.onLine) return
  const inactive = (['personal', 'team'] as const)
    .map((role) => workspaceIdForRole(registry, role))
    .filter((id) => id !== activeId)
  for (const id of inactive) {
    const { sync } = bindWorkspace(id)
    try {
      await enqueueSyncOperation('pull', async () => {
        if (isActiveWorkspace(id) || getTabSyncBlockReason()) return
        const status = await sync.getActiveProviderStatus()
        if (!status.connected || !status.targetName) return
        if (status.localDirty) {
          const pushed = await sync.pushToSync(false)
          // A single-file notebook with unpushed edits must not pull over them.
          if (pushed.status === 'blocked' && !status.daily) return
        }
        await sync.pullFromSync({ force: false })
      }, { quiet: true })
    } catch (error) {
      console.warn('[Sync] inactive workspace catch-up failed', { workspaceId: id, error })
    }
  }
}