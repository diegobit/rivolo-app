import { DailyPushError, SYNC_PROVIDER_LABELS } from '../lib/syncState'
import { claimPrimaryTabForSync, getTabSyncBlockReason } from '../lib/tabSyncCoordinator'
import {
  assertWorkspaceCanSync,
  getActiveWorkspaceId,
  getWorkspaceProviders,
  getWorkspaceStorage,
  isActiveWorkspace,
  registerWorkspaceLeaveHook,
} from '../lib/workspaceRuntime'
import { emitWorkspaceSyncCompleted } from '../lib/workspaceEvents'
import { isWorkspaceDeleting, setWorkspaceSyncCancelHook } from '../lib/workspaceLifecycle'
import { useDaysStore } from './useDaysStore'
import { useSyncStore } from './useSyncStore'

export {
  emitWorkspaceSyncCompleted,
  subscribeWorkspaceSyncCompleted,
  WORKSPACE_SYNC_COMPLETED_EVENT,
} from '../lib/workspaceEvents'

// Every queued operation names the notebook it was started for. Results only
// refresh the visible stores while that notebook is still shown.
const bindWorkspace = (id = getActiveWorkspaceId()) => {
  const sync = getWorkspaceProviders(id).sync
  // Every remote operation first checks that this notebook may sync now: its
  // workspaces are open and no other workspace uses the same cloud notebook.
  const assertUsable = async () => {
    if (isWorkspaceDeleting(id)) throw new Error('This workspace was deleted.')
    await assertWorkspaceCanSync(id)
    if (isWorkspaceDeleting(id)) throw new Error('This workspace was deleted.')
  }
  const guarded = {
    ...sync,
    pullFromSync: async (...args: Parameters<typeof sync.pullFromSync>) => {
      await assertUsable()
      return sync.pullFromSync(...args)
    },
    pushToSync: async (...args: Parameters<typeof sync.pushToSync>) => {
      await assertUsable()
      return sync.pushToSync(...args)
    },
    migrateActiveNotebook: async () => {
      await assertUsable()
      return sync.migrateActiveNotebook()
    },
  }
  return {
    id,
    sync: guarded,
    editor: getWorkspaceStorage(id).editor,
    isActive: () => isActiveWorkspace(id) && !isWorkspaceDeleting(id),
  }
}

type SyncQueueOperation = 'pull' | 'push'

const AUTO_PUSH_DELAY_MS = 7_000

let syncQueueTail: Promise<void> = Promise.resolve()

const enqueueSyncOperation = async <T>(
  operation: SyncQueueOperation | null,
  runner: () => Promise<T>,
  options: { quiet?: boolean } = {},
) => {
  const run = async () => {
    // A notebook that is not shown syncs without the visible indicator.
    if (options.quiet || operation === null) return runner()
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

// Retargeting must wait for pulls and pushes that already read the old binding.
export const runSyncTargetChange = (change: () => Promise<unknown>) => enqueueSyncOperation(null, async () => {
  requirePrimarySyncTab()
  await change()
})

const canRunAutoSync = () => getTabSyncBlockReason() === null

const activeProviderLabel = () => {
  const providerId = useSyncStore.getState().activeProvider
  return providerId ? SYNC_PROVIDER_LABELS[providerId] : 'Sync provider'
}

type WorkspaceRunOptions = { workspaceId?: string; quiet?: boolean }

// Daily sync keeps one issue per category so clearing one does not hide
// another; single-file sync keeps a single attention item.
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
  if (state.status.daily) state.setSyncIssue(`${state.activeProvider}:${state.status.targetName}:${category}`, attention)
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
export const blockedPushMessage = (reason: 'remote_missing' | 'remote_changed', label = activeProviderLabel()) => {
  return reason === 'remote_missing'
    ? `${label} file is missing. Local data is safe — keep this device's notes to recreate it.`
    : `${label} changed remotely. Choose which copy to keep.`
}

export const recordBlockedPush = (reason: 'remote_missing' | 'remote_changed') =>
  recordSyncAttention('push', blockedPushMessage(reason), { blocked: true })

// A refused sign-in stores connected: false; the shell warns from the stored
// status, so it is read again at once. The run's own error still surfaces.
const reloadSyncStateAfterFailure = async () => {
  try {
    await useSyncStore.getState().loadState()
  } catch (error) {
    console.error('[Sync state reload failed]', error)
  }
}

export const pullFromSyncAndRefresh = async (options?: {
  force?: boolean
  allowUnsafeImport?: boolean
  dayIds?: string[]
  skipDirty?: boolean
} & WorkspaceRunOptions) => {
  const workspace = bindWorkspace(options?.workspaceId)
  return enqueueSyncOperation('pull', async () => {
    requirePrimarySyncTab()
    const force = options?.force ?? false
    if (!force) {
      const status = await workspace.sync.getActiveProviderStatus()
      const daily = workspace.isActive()
        ? usesDailySync() || Boolean(status.daily)
        : Boolean(status.daily)
      if (status.localDirty && !status.daily && !daily) {
        if (workspace.isActive()) await useSyncStore.getState().loadState()
        return { status: 'noop' as const }
      }
    }

    let result
    try {
      result = await workspace.sync.pullFromSync({
        force,
        allowUnsafeImport: options?.allowUnsafeImport,
        ...(options?.skipDirty ? { skipDirty: true } : {}),
        ...(options?.dayIds ? { dayIds: options.dayIds } : {}),
      })
    } catch (error) {
      if (workspace.isActive()) {
        const status = await workspace.sync.getActiveProviderStatus().catch(() => null)
        if (workspace.isActive()) {
          if (usesDailySync() || status?.daily) {
            await useDaysStore.getState().loadTimeline({ preserveWindow: true })
          }
          if (workspace.isActive()) await reloadSyncStateAfterFailure()
        }
      }
      throw error
    }
    if (!workspace.isActive()) {
      emitWorkspaceSyncCompleted(workspace.id)
      return result
    }
    const daily = usesDailySync()
    if (result.status === 'pulled') {
      if (daily) {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
      } else {
        await useDaysStore.getState().loadTimeline()
      }
      if (!workspace.isActive()) {
        emitWorkspaceSyncCompleted(workspace.id)
        return result
      }
    }
    await useSyncStore.getState().loadState()
    if (!workspace.isActive()) {
      emitWorkspaceSyncCompleted(workspace.id)
      return result
    }
    if (!options?.skipDirty) {
      let shouldClear = result.status === 'pulled'
      if (!shouldClear && !workspace.editor.getPendingEditorDayIds().size) {
        const status = await workspace.sync.getActiveProviderStatus()
        if (!workspace.isActive()) {
          emitWorkspaceSyncCompleted(workspace.id)
          return result
        }
        shouldClear = !status.localDirty
      }
      if (workspace.isActive() && shouldClear) clearSyncAttention()
    }
    emitWorkspaceSyncCompleted(workspace.id)
    return result
  }, { quiet: options?.quiet || !workspace.isActive() })
}

export const pushToSyncAndRefresh = async (
  force = false,
  workspaceId?: string,
  options: Pick<WorkspaceRunOptions, 'quiet'> = {},
) => {
  const workspace = bindWorkspace(workspaceId)
  return enqueueSyncOperation('push', async () => {
    requirePrimarySyncTab()
    let result
    try {
      result = await workspace.sync.pushToSync(force)
    } catch (error) {
      if (workspace.isActive()) await reloadSyncStateAfterFailure()
      throw error
    }
    if (!workspace.isActive()) {
      emitWorkspaceSyncCompleted(workspace.id)
      return result
    }
    if (result.status === 'pushed' && result.localUpdated) {
      await useDaysStore.getState().loadTimeline({ preserveWindow: true })
      if (!workspace.isActive()) {
        emitWorkspaceSyncCompleted(workspace.id)
        return result
      }
    }
    await useSyncStore.getState().loadState()
    if (!workspace.isActive()) {
      emitWorkspaceSyncCompleted(workspace.id)
      return result
    }
    if (result.status === 'pushed' && result.attention) {
      recordSyncAttention('push', result.attention)
    } else if (result.status === 'pushed' ||
      (result.status === 'clean' && useSyncStore.getState().syncAttention?.operation !== 'pull' &&
        !workspace.editor.getPendingEditorDayIds().size)) {
      let shouldClear = result.status === 'pushed'
      if (!shouldClear) {
        const status = await workspace.sync.getActiveProviderStatus()
        if (!workspace.isActive()) {
          emitWorkspaceSyncCompleted(workspace.id)
          return result
        }
        shouldClear = !status.localDirty
      }
      if (workspace.isActive() && shouldClear) clearSyncAttention()
    }
    emitWorkspaceSyncCompleted(workspace.id)
    return result
  }, { quiet: options.quiet || !workspace.isActive() })
}

// Each notebook keeps its own delayed push and in-flight run, so an edit in
// one workspace never schedules, retargets or waits on another one's push.
const autoPushTimers = new Map<string, number>()
const autoPushRuns = new Map<string, Promise<void>>()
const autoPushRequested = new Set<string>()

const pushOnce = (workspaceId: string) => {
  if (isWorkspaceDeleting(workspaceId)) return Promise.resolve()
  return pushToSyncAndRefresh(false, workspaceId).then(
  (result) => {
    if (result.status === 'blocked' && isActiveWorkspace(workspaceId) && !isWorkspaceDeleting(workspaceId)) {
      recordBlockedPush(result.reason)
    }
  },
  (error: unknown) => {
    if (!isActiveWorkspace(workspaceId) || isWorkspaceDeleting(workspaceId)) return
    recordSyncAttention(
      'push',
      error instanceof Error ? error.message : 'Automatic push failed.',
    )
  },
  )
}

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
  if (!canRunAutoSync() || isWorkspaceDeleting(workspaceId)) {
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
  if (!canRunAutoSync() || (workspaceId !== undefined && isWorkspaceDeleting(workspaceId))) {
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
  return Boolean(useSyncStore.getState().status.daily)
}

export const migrateActiveNotebookAndRefresh = (options: WorkspaceRunOptions = {}) => {
  const workspace = bindWorkspace(options.workspaceId)
  return enqueueSyncOperation('push', async () => {
    requirePrimarySyncTab()
    let result
    try {
      result = await workspace.sync.migrateActiveNotebook()
      if (workspace.isActive() && result.status === 'pushed' && result.attention) {
        recordSyncAttention('push', result.attention)
      }
      emitWorkspaceSyncCompleted(workspace.id)
      return result
    } finally {
      if (workspace.isActive()) {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
        if (workspace.isActive()) await useSyncStore.getState().loadState()
      }
    }
  }, { quiet: options.quiet || !workspace.isActive() })
}

setWorkspaceSyncCancelHook((workspaceId) => {
  const pending = autoPushTimers.get(workspaceId)
  if (pending !== undefined) {
    window.clearTimeout(pending)
    autoPushTimers.delete(workspaceId)
  }
  autoPushRequested.delete(workspaceId)
  // Detach the drain so deletion is never held open by a suspended provider
  // request; the disposed runtime makes its late writes fail.
  autoPushRuns.delete(workspaceId)
})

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
  if (!canRunAutoSync() || !navigator.onLine || isWorkspaceDeleting(workspaceId)) return false
  if (isActiveWorkspace(workspaceId)) {
    return pullFromSyncAndRefresh(dayIds?.length ? { dayIds, workspaceId } : { workspaceId }).then(() => true, (error: unknown) => {
      console.warn('[Sync] remote change pull failed', { workspaceId, error })
      return false
    })
  }
  const { sync } = bindWorkspace(workspaceId)
  try {
    return await enqueueSyncOperation('pull', async () => {
      if (getTabSyncBlockReason()) return false
      const result = await sync.pullFromSync({ force: false, ...(dayIds?.length ? { dayIds } : {}) })
      if (isWorkspaceDeleting(workspaceId)) return false
      if (result.status === 'pulled') {
        emitWorkspaceSyncCompleted(workspaceId)
      }
      // Opened while the pull ran: show what it brought.
      if (isActiveWorkspace(workspaceId) && result.status === 'pulled') {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
        if (isActiveWorkspace(workspaceId)) await useSyncStore.getState().loadState()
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
// One workspace that is not shown pushes its edits and pulls, quietly.
// Resolves whether it completed a pull.
export const catchUpWorkspace = async (id: string) => {
  if (!canRunAutoSync() || !navigator.onLine || isWorkspaceDeleting(id)) return false
  const { sync } = bindWorkspace(id)
  try {
    return await enqueueSyncOperation('pull', async () => {
      if (isActiveWorkspace(id) || getTabSyncBlockReason()) return false
      const status = await sync.getActiveProviderStatus()
      if (!status.connected || !status.targetName) return false
      let skipDirty = false
      if (status.localDirty) {
        try {
          const pushed = await sync.pushToSync(false)
          if (pushed.status === 'blocked') return false
          if (pushed.status === 'pushed' && pushed.attention) {
            if (!status.daily) return false
            skipDirty = true
          }
        } catch (error) {
          if (!(error instanceof DailyPushError)) throw error
          skipDirty = true
        }
      }
      const result = await sync.pullFromSync({ force: false, ...(skipDirty ? { skipDirty: true } : {}) })
      if (isWorkspaceDeleting(id)) return false
      emitWorkspaceSyncCompleted(id)
      // Opened while the pull ran: show what it brought.
      if (isActiveWorkspace(id) && result.status === 'pulled') {
        await useDaysStore.getState().loadTimeline({ preserveWindow: true })
        if (isActiveWorkspace(id)) await useSyncStore.getState().loadState()
      }
      return !skipDirty
    }, { quiet: true })
  } catch (error) {
    console.warn('[Sync] inactive workspace catch-up failed', { workspaceId: id, error })
    return false
  }
}
