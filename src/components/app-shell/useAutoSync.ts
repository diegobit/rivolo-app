import { useCallback, useEffect, useMemo, useRef } from 'react'
import { getTabSyncBlockReason } from '../../lib/tabSyncCoordinator'
import { DailyPushError, type SyncProviderId } from '../../lib/syncState'
import {
  getWorkspaceProviders,
  getWorkspaceStorage,
  isActiveWorkspace,
  useWorkspaceStore,
} from '../../lib/workspaceRuntime'
import {
  catchUpWorkspace,
  clearSyncIssue,
  pullFromSyncAndRefresh,
  pullHiddenWorkspace,
  pushToSyncAndRefresh,
  recordBlockedPush,
  recordSyncAttention,
} from '../../store/syncActions'

export type WorkspaceLiveEvent = {
  type: string
  dayId?: string
  [key: string]: unknown
}

export type WorkspaceLiveRelaySubscription = {
  workspaceId: string
  provider: SyncProviderId
  notebookChannel: string
  onEvent: (event?: WorkspaceLiveEvent) => void
  onError: (message: string) => void
  onReady: () => void
}

// Live updates attach here (see store/workspaceRelays.ts) without changing
// auto-sync itself.
export type WorkspaceLiveRelayHook = (
  subscription: WorkspaceLiveRelaySubscription,
) => (() => void) | void

let workspaceLiveRelayHook: WorkspaceLiveRelayHook | null = null

export const setWorkspaceLiveRelayHook = (hook: WorkspaceLiveRelayHook | null) => {
  workspaceLiveRelayHook = hook
}

export const registerWorkspaceLiveRelayHook = setWorkspaceLiveRelayHook

type AutoSyncStatus = {
  connected: boolean
  targetName: string | null
  localDirty: boolean
  lastRemoteVersion?: string | null
  notebookChannel?: string | null
  daily?: boolean
}

const AUTO_SYNC_INTERVAL_MS = 3 * 60 * 1000
const FOREGROUND_BACKGROUND_MIN_MS = 15 * 1000

type AutoSyncReason = 'start' | 'reconnect' | 'foreground' | 'interval' | 'queued' | 'remote-event' | 'draft-wait'

// `statusWorkspaceId` names the workspace `status` describes; right after a
// switch it still names the previous one.
export const useAutoSync = (
  status: AutoSyncStatus,
  provider: SyncProviderId | null = null,
  statusWorkspaceId: string | null = null,
) => {
  // Auto sync follows the shown notebook. A switch resets retries, queued
  // remote notices and relay subscriptions for the new one.
  const workspaceId = useWorkspaceStore((state) => state.activeId)
  const view = useWorkspaceStore((state) => state.view)
  const registry = useWorkspaceStore((state) => state.registry)
  const workspace = useMemo(() => ({
    id: workspaceId,
    providers: getWorkspaceProviders(workspaceId),
    editor: getWorkspaceStorage(workspaceId).editor,
  }), [workspaceId])
  const statusRef = useRef({ ...status, provider })
  const statusWorkspaceIdRef = useRef(statusWorkspaceId)
  const retryAt = useRef(0)
  const failures = useRef(0)
  const eventItem = status.notebookChannel ?? null
  const pendingDays = useRef(new Set<string>())
  const pendingInventory = useRef(false)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const reconcileRef = useRef<((reason: AutoSyncReason) => Promise<void>) | null>(null)
  const mounted = useRef(true)
  const scheduleRetry = useCallback((delay: number, reason: AutoSyncReason = 'queued') => {
    if (!mounted.current) return
    clearTimeout(retryTimer.current)
    retryTimer.current = setTimeout(() => { void reconcileRef.current?.(reason) }, delay)
  }, [])
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; clearTimeout(retryTimer.current) }
  }, [])
  const lastAutoSyncAt = useRef(0)
  // When the daily notebook shown now was last checked in full. Pulls of
  // announced days do not count. Replaced, not reset, so a pull still running
  // for an earlier notebook cannot mark this one as checked.
  const lastFullPull = useRef({ at: 0 })
  // One reconciliation loop per workspace: a request for the shown workspace
  // is never consumed by the loop of the one just left.
  const autoSyncRuns = useRef(new Map<string, { requested: AutoSyncReason | null }>())
  const backgroundedAt = useRef<number | null>(null)

  useEffect(() => {
    statusRef.current = { ...status, provider }
  }, [status, provider])

  useEffect(() => {
    statusWorkspaceIdRef.current = statusWorkspaceId
  }, [statusWorkspaceId])

  useEffect(() => {
    retryAt.current = 0
    failures.current = 0
    lastFullPull.current = { at: 0 }
    clearTimeout(retryTimer.current)
  }, [provider, status.targetName, status.connected, workspaceId])

  // Remote notices not yet pulled stay with the workspace they belong to:
  // on a switch they are pulled into it in the background.
  useEffect(() => () => {
    if (!pendingDays.current.size && !pendingInventory.current) return
    const dayIds = pendingInventory.current ? undefined : [...pendingDays.current]
    pendingDays.current.clear()
    pendingInventory.current = false
    void pullHiddenWorkspace(workspaceId, dayIds).catch(() => false)
  }, [workspaceId])

  const reconcileOnce = useCallback(
    async (reason: AutoSyncReason) => {
      const currentStatus = statusRef.current
      if (!mounted.current || !navigator.onLine || !isActiveWorkspace(workspace.id)) return
      if (statusWorkspaceIdRef.current !== null && statusWorkspaceIdRef.current !== workspace.id) return
      if (!currentStatus.connected || !currentStatus.targetName) return
      if (getTabSyncBlockReason()) return
      // The pass that was running when this notice arrived already pulled it.
      if (reason === 'remote-event' && !pendingDays.current.size && !pendingInventory.current) return

      const now = Date.now()
      const daily = Boolean(currentStatus.daily)
      if (daily && document.visibilityState !== 'visible') return
      if (daily && now < retryAt.current) { scheduleRetry(retryAt.current - now); return }
      // While a draft is still unsaved, the timer only checks locally whether
      // typing has paused. It checks the cloud again once the draft is saved.
      if (daily && reason === 'draft-wait' && workspace.editor.getPendingEditorDayIds().size) { scheduleRetry(1000, 'draft-wait'); return }
      const fullPull = lastFullPull.current
      const intervalDue = now - (daily ? fullPull.at : lastAutoSyncAt.current) >= AUTO_SYNC_INTERVAL_MS
      if (reason === 'interval' && !intervalDue) {
        return
      }

      lastAutoSyncAt.current = now
      // After every wait the workspace may have been left: its loop then stops
      // before it touches the shown workspace's retries, notices or stores.
      const stillShown = () => mounted.current && isActiveWorkspace(workspace.id)
      const failed = () => {
        if (daily) {
          failures.current += 1
          retryAt.current = Date.now() + Math.min(60_000, 5_000 * 2 ** Math.min(failures.current, 4))
          scheduleRetry(retryAt.current - Date.now())
        }
      }
      const succeeded = () => { failures.current = 0; retryAt.current = 0; clearTimeout(retryTimer.current) }

      let localDirty = currentStatus.localDirty
      if (daily) {
        try { localDirty = (await workspace.providers.sync.getActiveProviderStatus()).localDirty }
        catch (error) {
          if (!stillShown()) return
          failed()
          recordSyncAttention('pull', error instanceof Error ? error.message : 'Unable to read sync state.')
          return
        }
      }
      if (!stillShown()) return
      let pushFailed = false
      if (localDirty) {
        console.info('[Sync] auto-push:trigger', { reason })
        try {
          const result = await pushToSyncAndRefresh(false, workspace.id)
          if (!stillShown()) return
          pushFailed = daily && result.status === 'pushed' && Boolean(result.attention)
          if (pushFailed) failed()
          else succeeded()
          if (result.status === 'blocked') {
            recordBlockedPush(result.reason)
          }
        } catch (error: unknown) {
          if (!stillShown()) return
          pushFailed = error instanceof DailyPushError
          failed()
          recordSyncAttention(
            'push',
            error instanceof Error ? error.message : 'Automatic push failed.',
          )
          if (!pushFailed) return
        }
        if (!daily || !navigator.onLine || getTabSyncBlockReason()) return
      }

      if (!stillShown()) return
      console.info('[Sync] auto-pull:trigger', { reason })
      try {
        const dayIds = reason === 'remote-event' || reason === 'queued' || reason === 'draft-wait' ? [...pendingDays.current] : []
        // A due full check joins this pass: its own timer may have fired while
        // another pass ran, which leaves only a 'queued' request behind.
        const full = !dayIds.length || pendingInventory.current || (daily && intervalDue)
        // Claim the notices before the request: one that arrives while it runs
        // stays queued for the next pass instead of being cleared with these.
        const inventory = pendingInventory.current
        for (const id of dayIds) pendingDays.current.delete(id)
        pendingInventory.current = false
        let result
        try {
          result = await pullFromSyncAndRefresh({
            force: false,
            workspaceId: workspace.id,
            ...(pushFailed ? { skipDirty: true } : {}),
            ...(daily && !full ? { dayIds } : {}),
          })
          if (full) fullPull.at = now
        } catch (error) {
          if (!stillShown()) {
            // The notices belong to the workspace just left; it pulls them itself.
            void pullHiddenWorkspace(workspace.id, full ? undefined : dayIds).catch(() => false)
            return
          }
          for (const id of dayIds) pendingDays.current.add(id)
          pendingInventory.current ||= inventory
          throw error
        }
        // A successful catch-up must leave the failed push's warning and
        // retry timer intact. The next normal pass will revisit dirty days.
        if (pushFailed) {
          if (stillShown()) for (const id of result.deferredDayIds ?? []) pendingDays.current.add(id)
          return
        }
        if (!stillShown()) return
        succeeded()
        if (daily && (result.deferredDayIds?.length || workspace.editor.getPendingEditorDayIds().size)) {
          for (const id of result.deferredDayIds ?? []) pendingDays.current.add(id)
          scheduleRetry(1000, 'draft-wait')
        }
      } catch (error: unknown) {
        if (!stillShown() || pushFailed) return
        failed()
        recordSyncAttention(
          'pull',
          error instanceof Error ? error.message : 'Automatic pull failed.',
        )
      }
    },
    [scheduleRetry, workspace],
  )

  const maybeAutoSync = useCallback(
    async (reason: AutoSyncReason) => {
      const running = autoSyncRuns.current.get(workspace.id)
      if (running) {
        running.requested = reason === 'remote-event' ? running.requested ?? reason : 'queued'
        return
      }

      const run: { requested: AutoSyncReason | null } = { requested: null }
      autoSyncRuns.current.set(workspace.id, run)
      try {
        let next: AutoSyncReason | null = reason
        while (next) {
          run.requested = null
          await reconcileOnce(next)
          next = isActiveWorkspace(workspace.id) ? run.requested : null
        }
      } finally {
        autoSyncRuns.current.delete(workspace.id)
      }
    },
    [reconcileOnce, workspace.id],
  )

  useEffect(() => { reconcileRef.current = maybeAutoSync }, [maybeAutoSync])

  useEffect(() => {
    if (!workspaceLiveRelayHook || !provider || !status.connected || !eventItem) return
    const stop = workspaceLiveRelayHook({
      workspaceId: workspace.id,
      provider,
      notebookChannel: eventItem,
      onEvent: (event) => {
        if (event?.type === 'day-changed' && typeof event.dayId === 'string') pendingDays.current.add(event.dayId)
        else pendingInventory.current = true
        void maybeAutoSync('remote-event')
      },
      onError: (message) => { if (message) recordSyncAttention('pull', message, { category: 'relay' }) },
      onReady: () => { clearSyncIssue('relay') },
    })
    return () => {
      if (typeof stop === 'function') stop()
    }
  }, [eventItem, maybeAutoSync, provider, status.connected, workspace.id])

  // Viewing All refreshes the other connected notebooks quietly too.
  const hiddenWorkspaceIds = useMemo(
    () => view === 'all' && registry
      ? registry.workspaces.map((item) => item.id).filter((id) => id !== workspace.id)
      : [],
    [registry, view, workspace.id],
  )
  const refreshHiddenWorkspaces = useCallback(() => {
    if (!hiddenWorkspaceIds.length || !navigator.onLine || getTabSyncBlockReason()) return
    if (typeof catchUpWorkspace !== 'function') return
    for (const id of hiddenWorkspaceIds) void catchUpWorkspace(id).catch(() => false)
  }, [hiddenWorkspaceIds])
  useEffect(() => { refreshHiddenWorkspaces() }, [refreshHiddenWorkspaces])

  // One start per workspace and connection. Right after a switch the status
  // still describes the previous workspace; the start waits for its own.
  const startedFor = useRef<string | null>(null)
  useEffect(() => {
    if (statusWorkspaceId !== null && statusWorkspaceId !== workspace.id) return
    const key = `${workspace.id}|${provider ?? ''}|${status.connected}|${status.targetName ?? ''}`
    if (startedFor.current === key) return
    startedFor.current = key
    console.info('[Sync] auto-sync:event', { reason: 'start' })
    void maybeAutoSync('start')
  }, [maybeAutoSync, status.connected, status.targetName, provider, statusWorkspaceId, workspace.id])

  useEffect(() => {
    if ((!status.connected || !status.targetName) && !hiddenWorkspaceIds.length) return

    const intervalId = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      console.info('[Sync] auto-sync:event', { reason: 'interval' })
      void maybeAutoSync('interval')
      refreshHiddenWorkspaces()
    }, AUTO_SYNC_INTERVAL_MS)

    return () => window.clearInterval(intervalId)
  }, [hiddenWorkspaceIds.length, maybeAutoSync, refreshHiddenWorkspaces, status.connected, status.targetName])

  useEffect(() => {
    const handleOnline = () => {
      console.info('[Sync] auto-sync:event', { reason: 'reconnect' })
      void maybeAutoSync('reconnect')
      refreshHiddenWorkspaces()
    }
    const handleBackground = () => {
      if (backgroundedAt.current === null) {
        backgroundedAt.current = Date.now()
      }
    }
    const handleForeground = () => {
      if (document.visibilityState !== 'visible') return

      const startedAt = backgroundedAt.current
      backgroundedAt.current = null
      if (
        startedAt === null ||
        (!statusRef.current.daily && Date.now() - startedAt < FOREGROUND_BACKGROUND_MIN_MS)
      ) {
        return
      }

      console.info('[Sync] auto-sync:event', { reason: 'foreground' })
      void maybeAutoSync('foreground')
      refreshHiddenWorkspaces()
    }
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') {
        handleBackground()
        return
      }
      handleForeground()
    }

    window.addEventListener('online', handleOnline)
    window.addEventListener('blur', handleBackground)
    window.addEventListener('focus', handleForeground)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('blur', handleBackground)
      window.removeEventListener('focus', handleForeground)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [maybeAutoSync, refreshHiddenWorkspaces])
}
