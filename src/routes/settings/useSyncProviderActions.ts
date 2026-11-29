import { useState } from 'react'
import { isImportSafetyError } from '../../lib/importExport'
import type { SyncProviderId } from '../../lib/sync'
import {
  beginProviderSignIn,
  cancelProviderSignIn,
  failProviderSignIn,
  finishProviderSignIn,
  markProviderExchange,
  getActiveWorkspaceId,
  getWorkspaceProviders,
  isActiveWorkspace,
  isProviderUsedByOtherWorkspace,
} from '../../lib/workspaceRuntime'
import { prepareGoogleDriveAuth } from '../../lib/googleDriveAuth'
import { discardOneDriveSetup } from '../../lib/workspaceSetup'
import { SYNC_PROVIDER_LABELS } from '../../lib/syncState'
import { claimPrimaryTabForSync } from '../../lib/tabSyncCoordinator'
import { blockedPushMessage, pullFromSyncAndRefresh, pushToSyncAndRefresh, recordSyncAttention } from '../../store/syncActions'

type UseSyncProviderActionsParams = {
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
    // Sign-in completes into the notebook shown now, even after a redirect.
    // Until it confirms the account, sync on this provider pauses wherever
    // the sign-in is shared.
    const workspaceId = getActiveWorkspaceId()
    const { oneDriveAuth, dropboxAuth, googleDriveAuth, sync } = getWorkspaceProviders(workspaceId)

    let attemptId: string
    try {
      attemptId = beginProviderSignIn(provider)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : `${label} connect failed.`)
      return
    }
    // A sign-in from Settings never completes an earlier first-run setup.
    if (provider === 'onedrive') discardOneDriveSetup()

    if (provider === 'onedrive') {
      void oneDriveAuth.startOneDriveAuth().catch((error) => {
        cancelProviderSignIn('onedrive', attemptId)
        setStatus(error instanceof Error ? error.message : 'OneDrive connect failed.')
      })
      return
    }

    if (provider === 'dropbox') {
      void dropboxAuth.startDropboxAuth().catch((error) => {
        cancelProviderSignIn('dropbox', attemptId)
        setStatus(error instanceof Error ? error.message : 'Dropbox connect failed.')
      })
      return
    }

    try {
      let exchanged = false
      let signInSettled = false
      // Marks the exchange before Google's code replaces the credential; a
      // failure to store that stops the exchange.
      const onExchange = () => {
        markProviderExchange('google-drive', attemptId)
        exchanged = true
      }
      void googleDriveAuth.startGoogleDriveAuth({ onExchange })
        .then(async (verifiedAccount) => {
          finishProviderSignIn('google-drive', attemptId, verifiedAccount)
          signInSettled = true
          await sync.setActiveProviderId('google-drive')
          if (!isActiveWorkspace(workspaceId)) return
          await loadProviderStates()
          await loadSyncState()
          setStatus('Google Drive connected and activated.')
          await onConnected?.()
        })
        .catch((error) => {
          if (exchanged && !signInSettled) failProviderSignIn('google-drive', attemptId)
          else if (!exchanged) cancelProviderSignIn('google-drive', attemptId)
          setStatus(error instanceof Error ? error.message : 'Google Drive connect failed.')
        })
    } catch (error) {
      cancelProviderSignIn('google-drive', attemptId)
      setStatus(error instanceof Error ? error.message : 'Google Drive connect failed.')
      void prepareGoogleDriveAuth().catch(() => undefined)
    }
  }

  const handleDisconnect = async () => {
    setStatus(null)
    if (!requireSafeSyncTab()) return
    try {
      const workspaceId = getActiveWorkspaceId()
      const keepConnection = await isProviderUsedByOtherWorkspace(workspaceId, provider)
      await getWorkspaceProviders(workspaceId).sync.disconnectProvider(provider, { keepConnection })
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
    if (provider === 'onedrive' || daily) recordSyncAttention(operation, message)
  }

  const runPull = async (options: { force: boolean; allowUnsafeImport: boolean }) => {
    const result = await pullFromSyncAndRefresh(options)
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
    if (localDirty && provider !== 'onedrive' && !daily) {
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
      const result = await pushToSyncAndRefresh(force)
      await loadProviderStates()
      if (result.status === 'blocked') {
        setPushBlocked(true)
        setStatus(blockedPushMessage(result.reason))
        return
      }
      clearRefusals()
      setStatus(result.status === 'clean' ? 'No local changes to push.' : `Uploaded to ${label}.`)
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
