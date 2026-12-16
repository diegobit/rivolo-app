import { useState } from 'react'
import { isImportSafetyError } from '../../lib/importExport'
import type { SyncProviderId } from '../../lib/sync'
import {
  getActiveWorkspaceId,
  getWorkspaceProviders,
  isActiveWorkspace,
  isProviderAccountSharedWithOtherWorkspace,
} from '../../lib/workspaceRuntime'
import { prepareGoogleDriveAuth } from '../../lib/googleDriveAuth'
import { isWorkspaceRegistered } from '../../lib/workspaceRegistry'
import { SYNC_PROVIDER_LABELS } from '../../lib/syncState'
import { claimPrimaryTabForSync } from '../../lib/tabSyncCoordinator'
import { blockedPushMessage, pullFromSyncAndRefresh, pushToSyncAndRefresh, recordSyncAttention } from '../../store/syncActions'

type UseSyncProviderActionsParams = {
  // The notebook these actions change. Settings names it explicitly; it may
  // be one the Timeline does not show.
  workspaceId?: string
  provider: SyncProviderId
  activeProvider: SyncProviderId | null
  connected: boolean
  localDirty: boolean
  daily?: boolean
  online: boolean
  setStatus: (value: string | null) => void
  loadProviderStates: () => Promise<void>
  loadSyncState: () => Promise<void>
  setActiveProvider: (providerId: SyncProviderId | null) => Promise<void>
  onConnected?: () => void | Promise<void>
}

export const useSyncProviderActions = ({
  workspaceId: targetWorkspaceId,
  provider,
  activeProvider,
  connected,
  localDirty,
  daily,
  online,
  setStatus,
  loadProviderStates,
  loadSyncState,
  setActiveProvider,
  onConnected,
}: UseSyncProviderActionsParams) => {
  const label = SYNC_PROVIDER_LABELS[provider]
  const isActive = activeProvider === provider
  const workspaceFor = () => targetWorkspaceId ?? getActiveWorkspaceId()
  // A notebook the Timeline does not show syncs quietly; its results show here.
  const quiet = () => !isActiveWorkspace(workspaceFor())

  // Real reveal state for the Advanced force buttons: each flag records that
  // the last manual attempt was refused/blocked, and clears once a later sync
  // succeeds — the UI never parses status strings to decide what to show.
  const [pullRefused, setPullRefused] = useState(false)
  const [pushBlocked, setPushBlocked] = useState(false)

  // The flags describe one provider's last attempt; forget them when the
  // panel switches provider (adjusting state during render, per
  // https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes).
  const [flagsProvider, setFlagsProvider] = useState(provider)
  if (flagsProvider !== provider) {
    setFlagsProvider(provider)
    setPullRefused(false)
    setPushBlocked(false)
  }

  const clearRefusals = () => {
    setPullRefused(false)
    setPushBlocked(false)
  }

  // A daily message may ask for a choice between the copies. Offer both here.
  const offerBothCopies = () => {
    setPullRefused(true)
    setPushBlocked(true)
  }

  const requireSafeSyncTab = () => {
    const reason = claimPrimaryTabForSync()
    if (reason) setStatus(reason)
    return !reason
  }

  const handleConnect = () => {
    setStatus(null)
    if (!online) {
      setStatus(`Connect to the internet to link ${label}.`)
      return
    }
    if (!requireSafeSyncTab()) return
    // Sign-in completes into this notebook, even after a redirect or a
    // change of selection, and into that workspace's own credential.
    const workspaceId = workspaceFor()
    const { dropboxAuth, googleDriveAuth, oneDriveAuth, sync } = getWorkspaceProviders(workspaceId)

    if (provider !== 'google-drive') {
      void (provider === 'dropbox' ? dropboxAuth.startDropboxAuth() : oneDriveAuth.startOneDriveAuth()).catch((error) => {
        setStatus(error instanceof Error ? error.message : `${label} connect failed.`)
      })
      return
    }

    try {
      void googleDriveAuth.startGoogleDriveAuth()
        .then(async () => {
          if (!(await isWorkspaceRegistered(workspaceId))) {
            setStatus('This workspace was deleted. Google Drive was not connected.')
            return
          }
          await sync.setActiveProviderId('google-drive')
          if (!(await isWorkspaceRegistered(workspaceId))) {
            setStatus('This workspace was deleted. Google Drive was not connected.')
            return
          }
          await loadProviderStates()
          await loadSyncState()
          setStatus('Google Drive connected and activated.')
          await onConnected?.()
        })
        .catch((error) => {
          setStatus(error instanceof Error ? error.message : 'Google Drive connect failed.')
        })
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Google Drive connect failed.')
      void prepareGoogleDriveAuth().catch(() => undefined)
    }
  }

  const handleDisconnect = async () => {
    setStatus(null)
    if (!requireSafeSyncTab()) return
    try {
      const workspaceId = workspaceFor()
      const keepGrant = provider === 'google-drive' &&
        await isProviderAccountSharedWithOtherWorkspace(workspaceId, provider)
      await getWorkspaceProviders(workspaceId).sync.disconnectProvider(provider, { keepGrant })
      await loadProviderStates()
      await loadSyncState()
      setStatus(`${label} disconnected.`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : `${label} disconnect failed.`)
    }
  }

  const handleActivate = async () => {
    setStatus(null)
    if (!requireSafeSyncTab()) return
    if (!connected) {
      setStatus(`Connect ${label} first.`)
      return
    }
    await setActiveProvider(provider)
    setStatus(`${label} is now the active sync provider.`)
  }

  const requireActive = () => {
    if (!connected) {
      setStatus(`Connect ${label} first.`)
      return false
    }
    if (!isActive) {
      setStatus(`Activate ${label} before syncing.`)
      return false
    }
    return true
  }

  const reportSyncFailure = (operation: 'pull' | 'push', error: unknown) => {
    const message = error instanceof Error ? error.message : `${label} ${operation} failed.`
    setStatus(message)
    // Attention belongs to the shown notebook; another one reports here.
    if (!daily) return
    if (!quiet()) recordSyncAttention(operation, message)
    else offerBothCopies()
  }

  const runPull = async (options: { force: boolean; allowUnsafeImport: boolean }) => {
    const result = await pullFromSyncAndRefresh({
      ...options,
      workspaceId: workspaceFor(),
      quiet: quiet(),
    })
    await loadProviderStates()
    clearRefusals()
    setStatus(result.status === 'noop' ? `No changes on ${label}.` : 'Pulled and imported.')
  }

  // Safe pull: never replaces unsynced local edits and never overrides an
  // import safety block — both cases point at the explicit Force pull instead.
  const handlePull = async () => {
    setStatus(null)
    if (!requireActive()) return
    if (!requireSafeSyncTab()) return
    if (localDirty && !daily) {
      setPullRefused(true)
      setStatus(
        `You have unsynced local edits here. Use “Force pull (overwrite local)” to replace them with the ${label} copy — a rollback backup is saved first.`,
      )
      return
    }

    try {
      await runPull({ force: false, allowUnsafeImport: false })
    } catch (error) {
      if (
        isImportSafetyError(error) &&
        !error.reasons.includes('no-day-markers') &&
        !error.reasons.includes('no-valid-days')
      ) {
        setPullRefused(true)
        setStatus(
          `${error.message} Use “Force pull (overwrite local)” to replace local notes anyway — a rollback backup is saved first.`,
        )
        return
      }
      reportSyncFailure('pull', error)
    }
  }

  const handleForcePull = async () => {
    setStatus(null)
    if (!requireActive()) return
    if (!requireSafeSyncTab()) return

    try {
      await runPull({ force: true, allowUnsafeImport: true })
    } catch (error) {
      reportSyncFailure('pull', error)
    }
  }

  const handlePush = async (force = false) => {
    setStatus(null)
    if (!requireActive()) return
    if (!requireSafeSyncTab()) return

    try {
      const result = await pushToSyncAndRefresh(force, workspaceFor(), { quiet: quiet() })
      await loadProviderStates()
      if (result.status === 'blocked') {
        setPushBlocked(true)
        setStatus(blockedPushMessage(result.reason, label))
        return
      }
      // Some days uploaded and others still need attention. The shown notebook
      // has its own alert for them.
      if (result.status === 'pushed' && result.attention && daily && quiet()) offerBothCopies()
      else clearRefusals()
      setStatus(result.status === 'clean' ? 'No local changes to push.' : result.attention ?? `Uploaded to ${label}.`)
    } catch (error) {
      reportSyncFailure('push', error)
    }
  }

  return {
    handleConnect,
    handleDisconnect,
    handleActivate,
    handlePull,
    handleForcePull,
    handlePush,
    pullRefused,
    pushBlocked,
  }
}
