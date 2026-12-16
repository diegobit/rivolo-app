import { startLiveUpdates } from '../lib/liveUpdates'
import { targetKey, type NotebookTarget } from '../lib/dailySyncState'
import { targetFromState } from '../lib/oneDriveState'
import { getTabSyncBlockReason, subscribeTabSync } from '../lib/tabSyncCoordinator'
import { subscribeDailyEventQueued, subscribeWorkspaceSyncCompleted } from '../lib/workspaceEvents'
import { isWorkspaceDeleting, subscribeWorkspaceSyncCancelled } from '../lib/workspaceLifecycle'
import { assertWorkspaceCanSync, getWorkspaceProviders, isActiveWorkspace, useWorkspaceStore } from '../lib/workspaceRuntime'
import { getWorkspaceSyncStorage } from '../lib/workspaceSyncStorage'
import type { WorkspaceLiveRelayHook, WorkspaceLiveRelaySubscription } from '../components/app-shell/useAutoSync'
import { pullHiddenWorkspace } from './syncActions'

// One live connection per workspace that syncs by day, shown or not. The shown
// workspace hands its notices to auto-sync; the others pull them quietly, so a
// switch neither reconnects nor brings another notebook's days into the editor.
type Relay = {
  key: string
  updates: ReturnType<typeof startLiveUpdates>
  days: Set<string>
  everyDay: boolean
  timer?: ReturnType<typeof setTimeout>
  failures: number
}

// Edits made together on another device arrive as one notice per day.
const COLLECT_MS = 300
const MAX_HIDDEN_RETRIES = 3

const relays = new Map<string, Relay>()
const shown = new Map<string, WorkspaceLiveRelaySubscription>()
// A refresh that finishes after a newer one, or after a stop, changes nothing.
const refreshes = new Map<string, number>()
const nextRefresh = (workspaceId: string) => {
  const refresh = (refreshes.get(workspaceId) ?? 0) + 1
  refreshes.set(workspaceId, refresh)
  return refresh
}

const stopRelay = (workspaceId: string) => {
  nextRefresh(workspaceId)
  const relay = relays.get(workspaceId)
  if (!relay) return
  relays.delete(workspaceId)
  clearTimeout(relay.timer)
  relay.updates.stop()
}

const readTarget = async (workspaceId: string) => {
  const { sync, oneDriveState, dropbox, googleDrive } = getWorkspaceProviders(workspaceId)
  const provider = await sync.getActiveProviderId()
  if (provider === 'onedrive') {
    const state = await oneDriveState.getOneDriveState()
    return state.connected ? targetFromState(state) : null
  }
  return provider === 'dropbox' ? dropbox.getDropboxDailyTarget()
    : provider === 'google-drive' ? googleDrive.getGoogleDriveDailyTarget() : null
}
const relayKey = (target: NotebookTarget) => `${targetKey(target)}#${target.generation}`

const deliver = (workspaceId: string, relay: Relay) => {
  const days = relay.everyDay ? undefined : [...relay.days]
  relay.days.clear()
  relay.everyDay = false
  const subscription = shown.get(workspaceId)
  if (subscription && isActiveWorkspace(workspaceId)) {
    if (!days) subscription.onEvent()
    else for (const dayId of days) subscription.onEvent({ type: 'day-changed', dayId })
    return
  }
  void pullHiddenWorkspace(workspaceId, days).then((pulled) => {
    if (relays.get(workspaceId) !== relay) return
    if (pulled) { relay.failures = 0; return }
    // Opening the workspace, or All, checks every day anyway.
    if (relay.failures >= MAX_HIDDEN_RETRIES) return
    for (const dayId of days ?? []) relay.days.add(dayId)
    relay.everyDay ||= !days
    collect(workspaceId, relay, 5_000 * 2 ** relay.failures++)
  })
}
const collect = (workspaceId: string, relay: Relay, delay = COLLECT_MS) => {
  clearTimeout(relay.timer)
  relay.timer = setTimeout(() => deliver(workspaceId, relay), delay)
}

const startRelay = (workspaceId: string, target: NotebookTarget) => {
  const providers = getWorkspaceProviders(workspaceId)
  const { state } = getWorkspaceSyncStorage(workspaceId)
  const key = relayKey(target)
  const relay: Relay = { key, days: new Set(), everyDay: false, failures: 0, updates: startLiveUpdates({
    target,
    authorizedFetch: target.provider === 'onedrive' ? providers.oneDriveAuth.authorizedOneDriveFetch
      : target.provider === 'dropbox' ? providers.dropboxAuth.authorizedDropboxFetch : providers.googleDriveAuth.authorizedGoogleDriveFetch,
    assertCurrent: async () => {
      const blocked = getTabSyncBlockReason()
      if (blocked) throw new Error(blocked)
      await assertWorkspaceCanSync(workspaceId, target.provider)
      const current = await readTarget(workspaceId)
      if (!current || relayKey(current) !== key) throw new Error('This workspace now syncs with another notebook.')
    },
    readOutbox: () => state.readDailyOutbox(target),
    acknowledge: (entry) => state.acknowledgeDailyEvent(target, entry),
    onChanged: (dayId) => {
      if (relays.get(workspaceId) !== relay) return
      if (dayId) relay.days.add(dayId)
      else relay.everyDay = true
      relay.failures = 0
      collect(workspaceId, relay)
    },
    onReady: () => {
      if (relays.get(workspaceId) !== relay) return
      // Days that changed while disconnected were not announced here. A
      // workspace outside the view checks them when it is opened.
      if (!isActiveWorkspace(workspaceId) && useWorkspaceStore.getState().view !== 'all') return
      relay.everyDay = true
      collect(workspaceId, relay)
    },
  }) }
  relays.set(workspaceId, relay)
}

// Starts, keeps or stops one workspace's connection, from what it syncs with now.
export const refreshWorkspaceRelay = async (workspaceId: string) => {
  const refresh = nextRefresh(workspaceId)
  const { status, registry } = useWorkspaceStore.getState()
  const usable = status === 'ready' && registry?.workspaces.some(({ id }) => id === workspaceId) &&
    !isWorkspaceDeleting(workspaceId) && !getTabSyncBlockReason()
  const target = usable ? await assertWorkspaceCanSync(workspaceId).then(() => readTarget(workspaceId)).catch(() => null) : null
  if (refreshes.get(workspaceId) !== refresh) return
  if (target && relays.get(workspaceId)?.key === relayKey(target)) return
  stopRelay(workspaceId)
  if (target) startRelay(workspaceId, target)
}

const refreshAllRelays = () => {
  const ids = new Set([...relays.keys(), ...(useWorkspaceStore.getState().registry?.workspaces ?? []).map(({ id }) => id)])
  for (const id of ids) void refreshWorkspaceRelay(id)
}

const followShownWorkspace: WorkspaceLiveRelayHook = (subscription) => {
  const { workspaceId } = subscription
  shown.set(workspaceId, subscription)
  void refreshWorkspaceRelay(workspaceId)
  return () => {
    if (shown.get(workspaceId) === subscription) shown.delete(workspaceId)
    void refreshWorkspaceRelay(workspaceId)
  }
}

// Returns a function that closes every connection and stops following.
export const startWorkspaceRelays = (attach: (hook: WorkspaceLiveRelayHook | null) => void) => {
  attach(followShownWorkspace)
  const stops = [
    subscribeTabSync(refreshAllRelays),
    subscribeWorkspaceSyncCancelled(stopRelay),
    // A first sync is what resolves and verifies the cloud folder.
    subscribeWorkspaceSyncCompleted(({ workspaceId }) => { void refreshWorkspaceRelay(workspaceId) }),
    subscribeDailyEventQueued((workspaceId) => { void relays.get(workspaceId)?.updates.flush() }),
    useWorkspaceStore.subscribe((state, previous) => {
      if (state.status !== previous.status || state.registry !== previous.registry) refreshAllRelays()
    }),
  ]
  refreshAllRelays()
  return () => {
    attach(null)
    for (const stop of stops) stop()
    shown.clear()
    for (const id of [...relays.keys()]) stopRelay(id)
    // Also ends refreshes that have not opened a connection yet.
    for (const id of refreshes.keys()) nextRefresh(id)
  }
}
