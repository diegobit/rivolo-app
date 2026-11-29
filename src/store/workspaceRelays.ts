import type { DailyEvent } from '../lib/dailySyncState'
import type { NotebookTarget } from '../lib/oneDriveDailyState'
import type { SyncProviderId } from '../lib/syncState'
import { targetFromState } from '../lib/oneDriveDailyState'
import { assertWorkspaceCanSync, getWorkspaceProviders } from '../lib/workspaceRuntime'
import { pullHiddenWorkspace } from './syncActions'

// One live-update connection per connected workspace. A switch does not close
// it: the shown workspace handles its events in the foreground, and a hidden
// one pulls its changes quietly, so arriving there needs no catch-up.
export type RelayHandlers = {
  receive: (event?: DailyEvent) => void
  onError: (message: string) => void
  onReady: () => void
}

type Relay = {
  folder: string
  stop: () => void
  live: boolean
  foreground: RelayHandlers | null
  pendingDays: Set<string>
  pendingFull: boolean
  timer?: ReturnType<typeof setTimeout>
}

const relays = new Map<string, Relay>()
const HIDDEN_PULL_DELAY_MS = 500

// The shown workspace already knows its provider and channel.
export type KnownRelay = { provider: SyncProviderId; notebookChannel: string }

const resolveRelay = async (workspaceId: string, known?: KnownRelay) => {
  const providers = getWorkspaceProviders(workspaceId)
  const provider = known?.provider ?? await providers.sync.getActiveProviderId()
  if (!provider) return null
  const status = known ? { connected: true, notebookChannel: known.notebookChannel } : await providers.sync.getActiveProviderStatus()
  if (!status.connected || !status.notebookChannel) return null
  await assertWorkspaceCanSync(workspaceId, provider)
  const { oneDriveState, oneDriveEvents, dropbox, googleDrive } = providers
  const target: NotebookTarget | null = provider === 'onedrive' ? targetFromState(await oneDriveState.getOneDriveState())
    : provider === 'dropbox' ? await dropbox.getDropboxDailyTarget() : await googleDrive.getGoogleDriveDailyTarget()
  if (!target || target.folder !== status.notebookChannel) return null
  const startEvents = provider === 'onedrive' ? oneDriveEvents.startDailyOneDriveEvents
    : provider === 'dropbox' ? dropbox.startDropboxDailyEvents : googleDrive.startGoogleDriveDailyEvents
  return { target, startEvents }
}

const queueHiddenPull = (workspaceId: string, relay: Relay, event?: DailyEvent) => {
  if (event?.type === 'day-changed') relay.pendingDays.add(event.dayId)
  else relay.pendingFull = true
  clearTimeout(relay.timer)
  relay.timer = setTimeout(() => {
    const dayIds = relay.pendingFull ? undefined : [...relay.pendingDays]
    relay.pendingDays.clear()
    relay.pendingFull = false
    // A change that could not be pulled means the workspace is no longer
    // current; opening it then runs a full check.
    void pullHiddenWorkspace(workspaceId, dayIds).then((pulled) => { if (!pulled) relay.live = false })
  }, HIDDEN_PULL_DELAY_MS)
}

export const stopFollowing = (workspaceId: string) => {
  const relay = relays.get(workspaceId)
  if (!relay) return
  clearTimeout(relay.timer)
  relay.stop()
  relays.delete(workspaceId)
}

// Starts or keeps the workspace's connection. With handlers, the shown
// workspace takes its events; without, the workspace is followed in the
// background. Resolves false when the workspace has no live updates.
export const followWorkspace = async (workspaceId: string, known?: KnownRelay, foreground?: RelayHandlers) => {
  const resolved = await resolveRelay(workspaceId, known).catch((error: unknown) => {
    if (foreground) foreground.onError(error instanceof Error ? error.message : String(error))
    return null
  })
  if (!resolved) {
    stopFollowing(workspaceId)
    return false
  }
  const existing = relays.get(workspaceId)
  if (existing && existing.folder === resolved.target.folder) {
    if (foreground) existing.foreground = foreground
    return true
  }
  stopFollowing(workspaceId)
  const relay: Relay = { folder: resolved.target.folder, stop: () => {}, live: false, foreground: foreground ?? null, pendingDays: new Set(), pendingFull: false }
  relays.set(workspaceId, relay)
  relay.stop = resolved.startEvents(resolved.target, (event) => {
    if (relay.foreground) relay.foreground.receive(event)
    else queueHiddenPull(workspaceId, relay, event)
  }, (message) => {
    relay.live = false
    relay.foreground?.onError(message)
  }, () => {
    relay.live = true
    relay.foreground?.onReady()
  })
  return true
}

// The shown workspace hands its events back to the background on a switch.
export const releaseForeground = (workspaceId: string) => {
  const relay = relays.get(workspaceId)
  if (relay) relay.foreground = null
}

// True while the workspace's connection has stayed up, so it has received
// every remote change since it was last current.
export const isFollowingLive = (workspaceId: string) => Boolean(relays.get(workspaceId)?.live)
