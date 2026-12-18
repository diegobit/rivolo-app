import { moveAgentAccessToDailyNotebook, type AgentAccessEnableTarget } from '../lib/agentAccess'
import { fixedWorkspacesEnabled } from '../lib/deploymentPolicy'
import { migrateActiveNotebookAndRefresh, runSyncTargetChange } from '../store/syncActions'
import { useCallback, useEffect, useMemo, useReducer, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import AppearanceSection from '../components/settings/AppearanceSection'
import DataSection, { type CloudVersionHistory } from '../components/settings/DataSection'
import LlmSection from '../components/settings/LlmSection'
import AttentionBanner from '../components/settings/AttentionBanner'
import McpOAuthPendingBanner from '../components/settings/McpOAuthPendingBanner'
import SyncSection from '../components/settings/SyncSection'
import WorkspacesSection from '../components/settings/WorkspacesSection'
import WorkspaceAgentAccessSection from '../components/settings/WorkspaceAgentAccessSection'
import AgentAccessPanel from '../components/settings/AgentAccessPanel'
import { getBodyFontChoice, getFontPreset } from '../lib/fonts'
import { shareOrDownload } from '../lib/share'
import { DEFAULT_DROPBOX_PATH } from '../lib/dropbox'
import { prepareGoogleDriveAuth } from '../lib/googleDriveAuth'
import { isProviderReady } from '../lib/llm/readiness'
import { getSetupNotices } from '../lib/setupAttention'
import { buildAttentionItems, getAttentionSettingsHref } from '../lib/attention'
import { DEFAULT_GOOGLE_DRIVE_FILE_NAME, getGoogleDrivePath } from '../lib/googleDriveState'
import { claimPrimaryTabForSync } from '../lib/tabSyncCoordinator'
import { useTabSyncState } from '../hooks/useTabSyncState'
import {
  agentAccessDisableWarning,
  agentAccessRemoveNotebookWarning,
  runConfirmedAgentAccessDisable,
  runWithAgentAccessSafety,
  useAgentAccess,
} from './settings/useAgentAccess'
import {
  claimAgentAccessWorkspace,
  loadWorkspaceAgentCandidates,
  oneDriveAgentAccessBlock,
  prepareWorkspaceDeleteAgentAccess,
  resolveLegacyProfileWorkspaceKey,
  storedAgentAccessWorkspaceMarker,
  workspaceHasActiveAgentAccess,
  type LegacyProfileWorkspaceResolution,
  type WorkspaceAgentCandidate,
} from '../lib/workspaceAgentAccess'
import { useDatabasePersistFailure } from '../hooks/useDatabasePersistFailure'
import { useMcpOAuthPending } from './settings/useMcpOAuthPending'
import { useSyncProviderActions } from './settings/useSyncProviderActions'
import { useSyncPanelNavigation } from './settings/useSyncPanelNavigation'
import {
  NOTEBOOK_PROGRESS_EVENTS,
  readNotebookSyncView,
  useNotebookSyncView,
  type NotebookSyncView,
} from './settings/useNotebookSyncView'
import {
  findNotebookTargetConflict,
  getWorkspaceProviders,
  getWorkspaceStorage,
  isActiveWorkspace,
  useWorkspaceStore,
  workspaceByKey,
} from '../lib/workspaceRuntime'
import { useDaysStore } from '../store/useDaysStore'
import { updateDropboxTarget, useDropboxStore } from '../store/useDropboxStore'
import { updateGoogleDriveTarget, useGoogleDriveStore } from '../store/useGoogleDriveStore'
import { useSettingsStore } from '../store/useSettingsStore'
import { updateOneDriveTarget, useOneDriveStore } from '../store/useOneDriveStore'
import { useSyncStore } from '../store/useSyncStore'
import { useShowAuthors } from '../components/timeline/useDayAttribution'
import { useOneDriveWorkspaces } from '../store/useOneDriveWorkspaces'
import { useOneDriveAvailable, type OneDriveAvailability } from './settings/useOneDriveAvailable'
import { DEFAULT_ONEDRIVE_PATH, validateOneDriveTarget } from '../lib/oneDriveGraph'
import { SYNC_PROVIDER_IDS, type SyncProviderId } from '../lib/syncState'

const formatSyncTime = (timestamp: number | null) => {
  if (!timestamp) return 'Never'
  return new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(timestamp))
}

// What Agent access would be given for this notebook. Null until its cloud copy
// is known.
const agentAccessTarget = (view: NotebookSyncView, provider: SyncProviderId): AgentAccessEnableTarget | null => {
  const { dropbox, googleDrive, oneDrive, activeProvider, status } = view
  if (provider === 'onedrive') {
    const { hasAuth, folderId, accountId } = oneDrive
    return hasAuth && folderId && accountId ? { provider, folder: folderId, accountId } : null
  }
  const dailyFolderId = activeProvider === provider && status.daily ? status.notebookChannel ?? undefined : undefined
  if (provider === 'dropbox') {
    return dropbox.hasAuth ? { provider, path: dropbox.filePath || DEFAULT_DROPBOX_PATH, dailyFolderId } : null
  }
  const fileId = googleDrive.fileId ?? dailyFolderId
  return googleDrive.connected && fileId ? { provider, fileId, dailyFolderId } : null
}

type SettingsTab = 'workspaces' | 'appearance' | 'assistant'

const settingsTabs = ['workspaces', 'appearance', 'assistant'] as const
const workspaceDeepLinks = ['#settings-sync', '#settings-data']
const assistantDeepLinks = ['#settings-ai', '#settings-agent-access']

function getSettingsTab(search: string, hash: string): SettingsTab {
  if (assistantDeepLinks.includes(hash)) return 'assistant'
  if (workspaceDeepLinks.includes(hash)) return 'workspaces'
  const params = new URLSearchParams(search)
  const requested = params.get('tab')
  return settingsTabs.find((tab) => tab === requested) ??
    (params.has('mcp_oauth') ? 'assistant' : 'workspaces')
}

// Banners for the whole page. Sync problems and setup reminders describe the
// notebook the Timeline shows, whichever notebook Settings has selected.
function SettingsNotices({ ready, oauthPending }: {
  ready: boolean
  oauthPending: ReturnType<typeof useMcpOAuthPending>
}) {
  const navigate = useNavigate()
  const dismissSetupNotice = useSettingsStore((state) => state.dismissSetupNotice)
  const provider = useSettingsStore((state) => state.provider)
  const providerSettings = useSettingsStore((state) => state.providerSettings)
  const llmSecrets = useSettingsStore((state) => state.llmSecrets)
  const dismissedSetupNotices = useSettingsStore((state) => state.dismissedSetupNotices)
  const activeProvider = useSyncStore((state) => state.activeProvider)
  const syncAttention = useSyncStore((state) => state.syncAttention)
  const syncConnected = useSyncStore((state) => state.status.connected)
  const persistFailureMessage = useDatabasePersistFailure()
  const workspaceRegistry = useWorkspaceStore((state) => state.registry)
  const activeId = useWorkspaceStore((state) => state.activeId)
  const shownWorkspace = workspaceRegistry && workspaceRegistry.workspaces.length >= 2
    ? workspaceRegistry.workspaces.find((workspace) => workspace.id === activeId) ?? null
    : null

  const setupNotices = getSetupNotices({
    aiNeedsSetup: !isProviderReady(provider, providerSettings, llmSecrets),
    syncNeedsSetup: activeProvider === null,
    dismissed: dismissedSetupNotices,
  })
  const attentionItems = buildAttentionItems({
    persistFailureMessage,
    syncAttentionMessage: syncAttention?.message ?? null,
    activeSyncProvider: activeProvider,
    syncConnected,
    setupNotices,
    workspaceKey: shownWorkspace?.key ?? null,
    workspaceName: shownWorkspace?.name ?? null,
  })

  return (
    <>
      {(oauthPending.view.state === 'pending' ||
        oauthPending.view.state === 'restart' ||
        oauthPending.view.state === 'error') && (
        <McpOAuthPendingBanner
          view={oauthPending.view}
          onContinue={oauthPending.continueNow}
          onCancel={oauthPending.cancel}
          onRetry={() => {
            void oauthPending.load()
          }}
        />
      )}

      {ready &&
        attentionItems.map((item) => (
          <AttentionBanner
            key={item.id}
            item={item}
            // Opens the named workspace's sync or data, selecting it in
            // Settings; the Timeline stays as it is.
            onOpen={() => navigate(getAttentionSettingsHref(item), { replace: true })}
            onDismiss={
              item.dismissibleSetupNoticeId
                ? () => {
                    void dismissSetupNotice(item.dismissibleSetupNoticeId!).catch((error) => {
                      console.error('[Setup reminder dismissal failed]', error)
                    })
                  }
                : undefined
            }
          />
        ))}
    </>
  )
}

type NotebookSettingsProps = {
  // The notebook these controls read and change, named by ID. It may be one
  // the Timeline does not show.
  workspaceId: string
  workspaceKey: string | null
  workspaceName: string | null
  workspaceCount: number
  resolvedLegacyWorkspaceKey: LegacyProfileWorkspaceResolution
  online: boolean
  oneDriveAvailable: OneDriveAvailability
  agentAccess: ReturnType<typeof useAgentAccess>
  oauthPending: ReturnType<typeof useMcpOAuthPending>
  disableAgentAccess: () => Promise<void>
  onChanged: () => void
}

// Cloud sync and Data for one notebook. Settings remounts it for another
// notebook, so drafts and statuses never carry over.
function NotebookSettings(props: NotebookSettingsProps) {
  const { view, refresh } = useNotebookSyncView(props.workspaceId, props.onChanged)
  if (!view) return <p role="status" className="mx-3 text-sm text-slate-500 sm:mx-0">Loading notebook settings…</p>
  return <LoadedNotebookSettings {...props} notebook={view} refresh={refresh} />
}

function LoadedNotebookSettings({
  workspaceId: settingsWorkspaceId,
  workspaceKey,
  workspaceName,
  workspaceCount,
  resolvedLegacyWorkspaceKey,
  online,
  oneDriveAvailable,
  agentAccess,
  oauthPending,
  disableAgentAccess,
  notebook,
  refresh,
}: NotebookSettingsProps & { notebook: NotebookSyncView; refresh: () => Promise<void> }) {
  const location = useLocation()
  const { dropbox, googleDrive, oneDrive, activeProvider, status: activeSyncStatus } = notebook
  // Kept for a notebook that already uses OneDrive, so it can be disconnected.
  const showOneDrive = oneDriveAvailable.signIn || oneDrive.hasAuth || activeProvider === 'onedrive'
  const workspaceRegistry = useWorkspaceStore((state) => state.registry)
  const [running, setRunning] = useState(false)
  // Only the shown notebook drives the Timeline's sync indicator and
  // attention; another notebook reports its own runs here.
  const shown = useWorkspaceStore((state) => state.activeId === settingsWorkspaceId)
  const shownSyncing = useSyncStore((state) => state.syncing)
  const shownAttention = useSyncStore((state) => state.syncAttention)
  const syncAttention = shown ? shownAttention : null
  const syncing = (shown && shownSyncing) || running
  const tabSync = useTabSyncState()

  const [syncStatus, setSyncStatus] = useState<string | null>(null)
  const [dropboxPathDraft, setDropboxPathDraft] = useState<string | null>(null)
  const [googleDriveFileNameDraft, setGoogleDriveFileNameDraft] = useState<string | null>(null)
  const [oneDriveTargetDraft, setOneDriveTargetDraft] = useState<string | null>(null)

  const { provider: selectedSyncProvider, selectProvider: setSyncProviderDraft, openRequest: syncOpenRequest } =
    useSyncPanelNavigation(activeProvider, true, 'dropbox')

  const savedDropboxPath = dropbox.filePath || DEFAULT_DROPBOX_PATH
  const dropboxPath = dropboxPathDraft ?? savedDropboxPath
  const isDropboxPathDirty = dropboxPath.trim() !== savedDropboxPath
  const savedGoogleDriveFileName = googleDrive.fileName || DEFAULT_GOOGLE_DRIVE_FILE_NAME
  const googleFileName = googleDriveFileNameDraft ?? savedGoogleDriveFileName
  const isGoogleFileNameDirty = googleFileName.trim() !== savedGoogleDriveFileName

  const savedOneDriveTarget = oneDrive.filePath || DEFAULT_ONEDRIVE_PATH
  const oneDriveTarget = oneDriveTargetDraft ?? savedOneDriveTarget

  useEffect(() => {
    if (selectedSyncProvider !== 'google-drive') return
    void prepareGoogleDriveAuth().catch(() => undefined)
  }, [selectedSyncProvider])

  const accountLabel = (name: string | null, email: string | null) =>
    name && email ? `${name} · ${email}` : email ?? name ?? '—'

  const dropboxSummary = {
    connected: dropbox.hasAuth,
    lastSync: formatSyncTime(dropbox.lastSyncAt),
    remoteVersion: dropbox.lastRemoteRev ?? '—',
    dirty: dropbox.localDirty,
    account: accountLabel(dropbox.accountName, dropbox.accountEmail),
    target: activeProvider === 'dropbox' && activeSyncStatus.daily ? activeSyncStatus.targetName ?? savedDropboxPath : savedDropboxPath,
  }

  const googleDriveSummary = {
    connected: googleDrive.connected,
    lastSync: formatSyncTime(googleDrive.lastSyncAt),
    remoteVersion: googleDrive.lastRemoteVersion ?? '—',
    dirty: googleDrive.localDirty,
    account: accountLabel(googleDrive.accountName, googleDrive.accountEmail),
    target: activeProvider === 'google-drive' && activeSyncStatus.daily ? activeSyncStatus.targetName ?? getGoogleDrivePath(savedGoogleDriveFileName) : getGoogleDrivePath(savedGoogleDriveFileName),
  }

  const oneDriveSummary = {
    connected: oneDrive.hasAuth,
    lastSync: formatSyncTime(oneDrive.lastSyncAt),
    remoteVersion: '—',
    dirty: oneDrive.localDirty,
    account: accountLabel(oneDrive.accountName, oneDrive.accountEmail),
    target: savedOneDriveTarget,
  }

  const summaries = { dropbox: dropboxSummary, 'google-drive': googleDriveSummary, onedrive: oneDriveSummary }
  const selectedSummary = summaries[selectedSyncProvider]
  const { value: selectedTarget, dirty: selectedTargetDirty, setDraft: setTargetDraft } = {
    dropbox: { value: dropboxPath, dirty: isDropboxPathDirty, setDraft: setDropboxPathDraft },
    'google-drive': { value: googleFileName, dirty: isGoogleFileNameDirty, setDraft: setGoogleDriveFileNameDraft },
    onedrive: { value: oneDriveTarget, dirty: oneDriveTarget.trim() !== savedOneDriveTarget, setDraft: setOneDriveTargetDraft },
  }[selectedSyncProvider]

  const activeMember = useMemo(() => {
    if (agentAccess.view.state !== 'enabled') return null
    if (agentAccess.view.mode === 'connection') {
      if (!workspaceKey) return null
      return (
        agentAccess.view.members?.find((member) => member.workspaceKey === workspaceKey)
          ?.profile ?? null
      )
    }
    if (workspaceCount === 1) return workspaceKey ? agentAccess.view.profile : null
    if (
      workspaceKey &&
      (resolvedLegacyWorkspaceKey === workspaceKey ||
        resolvedLegacyWorkspaceKey === 'ambiguous')
    ) {
      return agentAccess.view.profile
    }
    return null
  }, [
    agentAccess.view,
    resolvedLegacyWorkspaceKey,
    workspaceCount,
    workspaceKey,
  ])
  const agentAccessEnabledHere = Boolean(activeMember)
  const agentAccessBoundToSelectedProvider = Boolean(
    activeMember && activeMember.provider === selectedSyncProvider,
  )
  const otherWorkspaceMember =
    agentAccess.view.state === 'enabled' && agentAccess.view.mode === 'connection'
      ? agentAccess.view.members?.find((member) => member.workspaceKey !== workspaceKey)
      : null
  const otherWorkspaceLabel = otherWorkspaceMember
    ? workspaceRegistry?.workspaces.find(
        (workspace) => workspace.key === otherWorkspaceMember.workspaceKey,
      )?.name ?? otherWorkspaceMember.workspaceLabel
    : null

  const runWithAgentSafety = async (
    actionLabel: string,
    action: () => Promise<void>,
    requiresDisable = agentAccessEnabledHere,
  ) => {
    const useScopedWorkspaceDisable = Boolean(
      workspaceKey &&
        agentAccess.view.state === 'enabled' &&
        agentAccess.view.mode === 'connection',
    )
    const confirmMessage =
      useScopedWorkspaceDisable && workspaceName && otherWorkspaceLabel
        ? agentAccessRemoveNotebookWarning(
            workspaceName,
            otherWorkspaceLabel,
            `This will ${actionLabel}`,
          )
        : agentAccessDisableWarning(`This will ${actionLabel} and disable Agent access`)
    const result = await runWithAgentAccessSafety({
      statusKnown: agentAccess.statusKnown,
      enabled: requiresDisable,
      confirmDisable: () => window.confirm(confirmMessage),
      disable:
        useScopedWorkspaceDisable && workspaceKey
          ? () => agentAccess.disableWorkspace(workspaceKey, workspaceName ?? undefined)
          : agentAccess.disable,
      action,
    })
    if (result === 'cancelled') {
      setSyncStatus('No changes were made.')
      return false
    }
    if (result === 'status-unknown') {
      setSyncStatus(`Check Agent access before you ${actionLabel}.`)
      return false
    }
    if (result === 'disable-failed') {
      setSyncStatus(`Agent access must be disabled before you ${actionLabel}.`)
      return false
    }
    return true
  }

  const handleSaveSyncTarget = async () => {
    setSyncStatus(null)
    const blockedReason = claimPrimaryTabForSync()
    if (blockedReason) {
      setSyncStatus(blockedReason)
      return
    }

    if (selectedSyncProvider === 'dropbox') {
      const nextPath = dropboxPath.trim() || DEFAULT_DROPBOX_PATH
      const conflict = await findNotebookTargetConflict('dropbox', nextPath, settingsWorkspaceId)
      if (conflict) {
        setSyncStatus(conflict)
        return
      }
      if (
        !(await runWithAgentSafety(
          'change the sync target',
          () => runSyncTargetChange(() => updateDropboxTarget(settingsWorkspaceId, nextPath)),
          agentAccessBoundToSelectedProvider && selectedTargetDirty,
        ))
      ) {
        return
      }
      setDropboxPathDraft(null)
    } else if (selectedSyncProvider === 'onedrive') {
      const nextTarget = validateOneDriveTarget(oneDriveTarget)
      const conflict = await findNotebookTargetConflict('onedrive', nextTarget, settingsWorkspaceId)
      if (conflict) {
        setSyncStatus(conflict)
        return
      }
      if (
        !(await runWithAgentSafety(
          'change the sync target',
          () => runSyncTargetChange(() => updateOneDriveTarget(settingsWorkspaceId, nextTarget)),
          agentAccessBoundToSelectedProvider && selectedTargetDirty,
        ))
      ) {
        return
      }
      setOneDriveTargetDraft(null)
    } else {
      const nextFileName = googleFileName.trim() || DEFAULT_GOOGLE_DRIVE_FILE_NAME
      if (nextFileName.includes('/') || !nextFileName.toLowerCase().endsWith('.md')) {
        setSyncStatus('Google Drive file name must be a Markdown file name without folders.')
        return
      }
      const conflict = await findNotebookTargetConflict('google-drive', nextFileName, settingsWorkspaceId)
      if (conflict) {
        setSyncStatus(conflict)
        return
      }
      if (
        !(await runWithAgentSafety(
          'change the sync target',
          () => runSyncTargetChange(() => updateGoogleDriveTarget(settingsWorkspaceId, nextFileName)),
          agentAccessBoundToSelectedProvider && selectedTargetDirty,
        ))
      ) {
        return
      }
      setGoogleDriveFileNameDraft(null)
    }
    await refresh()
  }

  const setActiveProvider = async (providerId: typeof activeProvider) => {
    await getWorkspaceProviders(settingsWorkspaceId).sync.setActiveProviderId(providerId)
    await refresh()
  }

  const {
    handleConnect,
    handleDisconnect,
    handleActivate,
    handlePull,
    handleForcePull,
    handlePush,
    pullRefused,
    pushBlocked,
  } = useSyncProviderActions({
    workspaceId: settingsWorkspaceId,
    provider: selectedSyncProvider,
    activeProvider,
    connected: selectedSummary.connected,
    localDirty: selectedSummary.dirty,
    daily: activeProvider === selectedSyncProvider && activeSyncStatus.daily,
    online,
    setStatus: setSyncStatus,
    loadProviderStates: refresh,
    loadSyncState: refresh,
    setActiveProvider,
    onConnected: async () => {
      await oauthPending.continueAfterEnable()
    },
  })

  // Runs for a notebook the Timeline does not show have no header indicator;
  // this keeps its buttons busy while they run.
  const whileRunning = (action: () => Promise<void>) => async () => {
    setRunning(true)
    try {
      await action()
    } finally {
      setRunning(false)
    }
  }

  const finishAgentUpgrade = async () => {
    const { activeProvider: active, status } = await readNotebookSyncView(settingsWorkspaceId)
    if (!active || active === 'onedrive' || active !== selectedSyncProvider ||
      !status.daily || !status.notebookChannel) return false
    if (status.localDirty || !status.offlineReady) throw new Error('Finish syncing your days before moving Agent access.')
    await moveAgentAccessToDailyNotebook({
      provider: active,
      dailyFolderId: status.notebookChannel,
      ...(workspaceKey ? { workspaceKey } : {}),
    })
    await agentAccess.load()
    return true
  }

  const handleDailyUpgrade = async () => {
    if (activeProvider !== selectedSyncProvider || !online) return
    setSyncStatus(null)
    try {
      const result = await migrateActiveNotebookAndRefresh({
        workspaceId: settingsWorkspaceId,
        quiet: !isActiveWorkspace(settingsWorkspaceId),
      })
      if (result.status === 'pushed' && result.attention) {
        setSyncStatus(result.attention)
        return
      }
      if (agentAccessBoundToSelectedProvider) await finishAgentUpgrade()
    } catch (error) {
      setSyncStatus(error instanceof Error ? error.message : 'Daily sync upgrade failed. Retry when online.')
    } finally {
      await refresh()
    }
  }

  const handleAgentUpgrade = async () => {
    try {
      const moved = await finishAgentUpgrade()
      if (!moved) {
        await refresh()
        setSyncStatus('Agent access could not be updated because this provider is no longer active for daily sync.')
        return
      }
      setSyncStatus('Agent access now uses the daily notebook.')
    } catch (error) {
      setSyncStatus(error instanceof Error ? error.message : 'Agent access could not be updated.')
    }
  }

  const handleDisconnectWithAgentSafety = async () => {
    if (activeProvider !== selectedSyncProvider && !agentAccessBoundToSelectedProvider) {
      await handleDisconnect()
      return
    }
    await runWithAgentSafety(`disconnect ${selectedSyncProvider}`, handleDisconnect)
  }

  const handleActivateWithAgentSafety = async () => {
    await runWithAgentSafety(
      'switch sync providers',
      handleActivate,
      agentAccessEnabledHere && activeProvider !== selectedSyncProvider,
    )
  }

  const handleEnableAgentAccess = async () => {
    let restoreOwner = () => {}
    if (workspaceKey) {
      try {
        restoreOwner = claimAgentAccessWorkspace(workspaceKey)
      } catch (error) {
        setSyncStatus(error instanceof Error ? error.message : 'Agent access could not be enabled.')
        return
      }
    }
    const target = agentAccessTarget(notebook, selectedSyncProvider)
    const enabled = target !== null && await agentAccess.enable(target, settingsWorkspaceId)
    if (!enabled) {
      restoreOwner()
      return
    }
    await oauthPending.continueAfterEnable()
  }

  // Sync attention belongs to the active provider of the shown notebook; only
  // surface it (and the force action it calls for) while that provider's
  // panel is the one shown.
  const selectedAttention = activeProvider === selectedSyncProvider ? syncAttention : null

  // Deep links to this notebook's sections land once its controls exist.
  useEffect(() => {
    const sectionId = location.hash.slice(1)
    if (sectionId !== 'settings-sync' && sectionId !== 'settings-data') return
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [location.hash, location.key, syncOpenRequest])

  const selectedProviderIsActive = activeProvider === selectedSyncProvider
  const selectedProviderDaily = selectedProviderIsActive && activeSyncStatus.daily
  const canMigrateAgentToDaily = Boolean(
    selectedProviderDaily &&
    selectedSummary.connected &&
    selectedSyncProvider !== 'onedrive' &&
    activeSyncStatus.notebookChannel &&
    agentAccessBoundToSelectedProvider &&
    activeMember &&
    !activeMember.dailyFolderId,
  )

  return (
    <>
      <div id="settings-sync" className="scroll-mt-24 space-y-3">
        <SyncSection
          activeProvider={activeProvider}
          provider={selectedSyncProvider}
          summaries={summaries}
          providers={SYNC_PROVIDER_IDS.filter((id) => id !== 'onedrive' || showOneDrive)}
          targetMessage={selectedSyncProvider === 'onedrive' ? oneDrive.targetMessage : null}
          online={online}
          syncPaused={!tabSync.isPrimary}
          attention={selectedAttention?.message ?? null}
          targetDraft={selectedTarget}
          targetDirty={selectedTargetDirty}
          syncBusy={syncing}
          status={syncStatus}
          advanced
          daily={selectedProviderDaily}
          openRequest={syncOpenRequest}
          onMigrate={whileRunning(handleDailyUpgrade)}
          onMigrateAgent={canMigrateAgentToDaily ? whileRunning(handleAgentUpgrade) : undefined}
          showForcePull={pullRefused || selectedAttention?.operation === 'pull'}
          showForcePush={pushBlocked || selectedAttention?.operation === 'push'}
          onProviderChange={(nextProvider) => {
            setSyncProviderDraft(nextProvider)
            setSyncStatus(null)
          }}
          onConnect={handleConnect}
          onDisconnect={handleDisconnectWithAgentSafety}
          onActivate={handleActivateWithAgentSafety}
          onTargetChange={setTargetDraft}
          onSaveTarget={whileRunning(async () => {
            try {
              await handleSaveSyncTarget()
            } catch (error) {
              setSyncStatus(error instanceof Error ? error.message : 'Could not save the sync target.')
            }
          })}
          onPull={whileRunning(handlePull)}
          onForcePull={whileRunning(handleForcePull)}
          onPush={(force?: boolean) => whileRunning(() => handlePush(force))()}
          agentAccess={{
            view: agentAccess.view,
            busy: agentAccess.busy,
            online,
            targetReady: agentAccessTarget(notebook, selectedSyncProvider) !== null,
            statusKnown: agentAccess.statusKnown,
            enabled: agentAccessEnabledHere,
            boundToProvider: agentAccessBoundToSelectedProvider,
            hidePanel: true,
            onEnable: handleEnableAgentAccess,
            onDisable: disableAgentAccess,
            onRetry: agentAccess.load,
          }}
        />
      </div>
      <NotebookDataSettings
        workspaceId={settingsWorkspaceId}
        workspaceName={workspaceName}
        notebook={notebook}
        refresh={refresh}
      />
    </>
  )
}

function NotebookDataSettings({ workspaceId: settingsWorkspaceId, workspaceName, notebook, refresh }: {
  workspaceId: string
  workspaceName: string | null
  notebook: NotebookSyncView
  refresh: () => Promise<void>
}) {
  const [importStatus, setImportStatus] = useState<string | null>(null)
  const loadTimeline = useDaysStore((state) => state.loadTimeline)
  const { dropbox, googleDrive, oneDrive, activeProvider, status: activeSyncStatus } = notebook
  const savedDropboxPath = dropbox.filePath || DEFAULT_DROPBOX_PATH
  const savedGoogleDriveFileName = googleDrive.fileName || DEFAULT_GOOGLE_DRIVE_FILE_NAME
  const cloudHistory: CloudVersionHistory | null =
    activeProvider === 'dropbox' && dropbox.hasAuth
      ? {
          provider: 'dropbox',
          fileName: savedDropboxPath.split('/').pop() || DEFAULT_DROPBOX_PATH.slice(1),
          url: 'https://www.dropbox.com/home',
        }
      : activeProvider === 'google-drive' && googleDrive.connected
        ? {
            provider: 'google-drive',
            fileName: savedGoogleDriveFileName,
            url: googleDrive.folderId
              ? `https://drive.google.com/drive/folders/${googleDrive.folderId}`
              : 'https://drive.google.com/drive/my-drive',
          }
        : activeProvider === 'onedrive' && oneDrive.hasAuth
          ? { provider: 'onedrive' }
          : null

  // The Timeline reloads only when it shows the notebook that changed.
  const reloadShownTimeline = async () => {
    if (isActiveWorkspace(settingsWorkspaceId)) await loadTimeline()
  }

  const handleImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    const blockedReason = claimPrimaryTabForSync()
    if (blockedReason) {
      setImportStatus(blockedReason)
      event.target.value = ''
      return
    }

    const content = await file.text()
    try {
      const workspace = getWorkspaceStorage(settingsWorkspaceId)
      const result = await workspace.importer.importMarkdownToDb(content)
      await reloadShownTimeline()
      await refresh()
      const warningText = result.warnings.length ? ` Warnings: ${result.warnings.join(' ')}` : ''
      setImportStatus(`Imported ${result.imported} day(s).${warningText}`)
    } catch (error) {
      setImportStatus(error instanceof Error ? error.message : 'Import failed.')
    }
    event.target.value = ''
  }

  const exportFileName =
    activeProvider === 'onedrive'
      ? 'rivolo-notes.md'
      : (activeSyncStatus.targetName || savedDropboxPath).split('/').pop() || 'inbox.md'

  const handleExport = async () => {
    const content = await getWorkspaceStorage(settingsWorkspaceId).importer.exportMarkdownFromDb()
    await shareOrDownload(exportFileName, content)
  }

  return (
    <div id="settings-data" className="scroll-mt-24">
      <DataSection
        workspaceId={settingsWorkspaceId}
        exportFileName={exportFileName}
        importStatus={importStatus}
        onImport={handleImport}
        onExport={handleExport}
        cloudHistory={cloudHistory}
        targetName={workspaceName}
        onRestored={async () => {
          await reloadShownTimeline()
          await refresh()
        }}
      />
    </div>
  )
}

function AssistantAgentAccess({ workspaceId, workspaceKey, workspaceName, online, oneDriveAvailable, agentAccess, oauthPending }: {
  workspaceId: string
  workspaceKey: string | null
  workspaceName: string | null
  online: boolean
  oneDriveAvailable: OneDriveAvailability
  agentAccess: ReturnType<typeof useAgentAccess>
  oauthPending: ReturnType<typeof useMcpOAuthPending>
}) {
  const { view } = useNotebookSyncView(workspaceId)
  const [enableError, setEnableError] = useState<string | null>(null)
  if (!view) {
    return (
      <section id="settings-agent-access" className="settings-card scroll-mt-24" aria-label="Agent access">
        <p role="status" className="text-sm text-slate-500">Loading notebook settings…</p>
      </section>
    )
  }
  const provider = view.activeProvider ?? 'dropbox'
  const target = agentAccessTarget(view, provider)
  const notReadyReason = provider === 'onedrive' && view.oneDrive.hasAuth
    ? oneDriveAgentAccessBlock(view.oneDrive.accountId && view.oneDrive.folderId, oneDriveAvailable.agentAccess)
    : null

  const handleEnable = async () => {
    setEnableError(null)
    let restoreOwner = () => {}
    if (workspaceKey) {
      try {
        restoreOwner = claimAgentAccessWorkspace(workspaceKey)
      } catch (error) {
        setEnableError(
          error instanceof Error ? error.message : 'Agent access could not be enabled.',
        )
        return
      }
    }
    const enabled = target !== null && await agentAccess.enable(target, workspaceId)
    if (!enabled) {
      restoreOwner()
      return
    }
    await oauthPending.continueAfterEnable()
  }

  const handleDisable = async () => {
    await runConfirmedAgentAccessDisable({
      confirmDisable: window.confirm,
      disable: agentAccess.disable,
    })
  }

  return (
    <section id="settings-agent-access" className="settings-card scroll-mt-24" aria-label="Agent access">
      <p className="text-xs text-slate-500">
        {workspaceName ? `${workspaceName}: ` : ''}Let connected agents read and write this
        notebook through its cloud sync.
      </p>
      {enableError && (
        <p className="mt-2 text-xs text-rose-700" role="alert">
          {enableError}
        </p>
      )}
      <div className="mt-3">
        <AgentAccessPanel
          provider={provider}
          view={agentAccess.view}
          busy={agentAccess.busy}
          online={online}
          targetReady={target !== null && notReadyReason === null}
          notReadyReason={notReadyReason}
          advanced
          onEnable={handleEnable}
          onDisable={handleDisable}
          onRetry={agentAccess.load}
        />
      </div>
    </section>
  )
}

// Agent access manages the cloud notebook and stays mounted when the selection
// or the Timeline changes. Sync drafts and data controls reset with their
// notebook.
export default function Settings() {
  const location = useLocation()
  const tab = getSettingsTab(location.search, location.hash)
  const requestedKey = new URLSearchParams(location.search).get('workspace')
  const workspaceView = useWorkspaceStore((state) => state.view)
  const workspaceStatus = useWorkspaceStore((state) => state.status)
  const workspaceRegistry = useWorkspaceStore((state) => state.registry)
  const activeId = useWorkspaceStore((state) => state.activeId)
  const workspacesReady = workspaceStatus === 'ready' && Boolean(workspaceRegistry)
  const requestedWorkspace = requestedKey && workspaceRegistry
    ? workspaceByKey(workspaceRegistry, requestedKey)
    : null
  const selectedWorkspace = workspacesReady && workspaceRegistry
    ? requestedWorkspace ??
      workspaceRegistry.workspaces.find((workspace) => workspace.id === activeId) ??
      workspaceRegistry.workspaces[0] ??
      null
    : null
  // The notebook Settings edits: the selected one with workspaces, the only
  // one otherwise. It need not be the one the Timeline shows.
  const settingsWorkspaceId = workspacesReady
    ? selectedWorkspace?.id ?? null
    : activeId
  const [online, setOnline] = useState(navigator.onLine)
  const [initialLoadDone, setInitialLoadDone] = useState(false)
  const [workspaceCandidates, setWorkspaceCandidates] =
    useState<WorkspaceAgentCandidate[] | null>(null)
  const [chosenLegacyWorkspaceKey, setChosenLegacyWorkspaceKey] = useState<string | null>(null)
  const [agentActionStatus, setAgentActionStatus] = useState<string | null>(null)
  const [notebookVersion, notebookChanged] = useReducer((version: number) => version + 1, 0)
  const onNotebookChanged = useCallback(() => notebookChanged(), [])
  const oneDriveAvailable = useOneDriveAvailable(online)
  const agentAccess = useAgentAccess(online)
  const oauthPending = useMcpOAuthPending(online)

  const loadSettings = useSettingsStore((state) => state.loadSettings)
  const activeProvider = useSyncStore((state) => state.activeProvider)
  const loadSyncState = useSyncStore((state) => state.loadState)
  const syncing = useSyncStore((state) => state.syncing)
  const activeSyncStatus = useSyncStore((state) => state.status)
  const loadDropboxState = useDropboxStore((state) => state.loadState)
  const loadGoogleDriveState = useGoogleDriveStore((state) => state.loadState)
  const loadOneDriveState = useOneDriveStore((state) => state.loadState)

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [])

  // The visible stores describe the Timeline's notebook for the banners and
  // the app shell.
  useEffect(() => {
    void Promise.all([
      loadSettings(),
      loadDropboxState(),
      loadGoogleDriveState(),
      loadOneDriveState(),
      loadSyncState(),
    ]).finally(() => setInitialLoadDone(true))
  }, [loadDropboxState, loadGoogleDriveState, loadOneDriveState, loadSettings, loadSyncState])

  // A notebook the Timeline does not show syncs quietly; its progress still
  // refreshes the workspace rows.
  useEffect(() => {
    let timer: number | undefined
    const changed = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(notebookChanged, 300)
    }
    const events = [...NOTEBOOK_PROGRESS_EVENTS, 'rivolo:workspace-sync-completed']
    for (const event of events) window.addEventListener(event, changed)
    return () => {
      window.clearTimeout(timer)
      for (const event of events) window.removeEventListener(event, changed)
    }
  }, [])

  useEffect(() => {
    if (!initialLoadDone) return
    const sectionId = location.hash.slice(1)
    if (sectionId !== 'settings-ai' && sectionId !== 'settings-agent-access') return
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [initialLoadDone, location.hash, location.key])

  useEffect(() => {
    const handleStatus = () => setOnline(navigator.onLine)
    window.addEventListener('online', handleStatus)
    window.addEventListener('offline', handleStatus)
    return () => {
      window.removeEventListener('online', handleStatus)
      window.removeEventListener('offline', handleStatus)
    }
  }, [])

  const workspaceCount = workspaceRegistry?.workspaces.length ?? 0
  const workspacesReadyWithRegistry = workspacesReady && Boolean(workspaceRegistry)

  useEffect(() => {
    if (!workspacesReadyWithRegistry || !workspaceRegistry) return
    let cancelled = false
    void loadWorkspaceAgentCandidates(workspaceRegistry, oneDriveAvailable.agentAccess)
      .then((next) => {
        if (!cancelled) setWorkspaceCandidates(next)
      })
      .catch((error) => {
        console.error('[AgentAccess] candidate load failed', { error })
      })
    return () => {
      cancelled = true
    }
  }, [
    workspacesReadyWithRegistry,
    workspaceRegistry,
    workspaceCount,
    activeId,
    notebookVersion,
    syncing,
    activeProvider,
    activeSyncStatus.lastSyncAt,
    activeSyncStatus.daily,
    activeSyncStatus.notebookChannel,
    agentAccess.view,
    oneDriveAvailable.agentAccess,
  ])

  const resolvedLegacyWorkspaceKey = useMemo<LegacyProfileWorkspaceResolution>(() => {
    if (
      !workspacesReady ||
      !workspaceRegistry ||
      !workspaceCandidates ||
      agentAccess.view.state !== 'enabled' ||
      agentAccess.view.mode === 'connection'
    ) {
      return null
    }
    if (chosenLegacyWorkspaceKey) return chosenLegacyWorkspaceKey
    return resolveLegacyProfileWorkspaceKey(
      agentAccess.view.profile,
      workspaceCandidates,
      storedAgentAccessWorkspaceMarker(),
    )
  }, [
    agentAccess.view,
    chosenLegacyWorkspaceKey,
    workspaceCandidates,
    workspaceRegistry,
    workspacesReady,
  ])

  const showWorkspaceAgentAccess =
    workspacesReadyWithRegistry &&
    (workspaceCount >= 2 ||
      (agentAccess.view.state === 'enabled' &&
        agentAccess.view.mode === 'connection' &&
        (agentAccess.view.members?.length ?? 0) >= 2))

  const isWorkspaceInAgentAccess = useCallback(
    (workspaceKey: string) =>
      workspaceHasActiveAgentAccess(agentAccess.view, workspaceKey, resolvedLegacyWorkspaceKey),
    [agentAccess.view, resolvedLegacyWorkspaceKey],
  )

  const performDeleteWorkspace = useCallback(
    async (workspace: { key: string; name: string }, deleteLocal: () => Promise<void>) => {
      const priorProfileId =
        agentAccess.view.state === 'enabled' && agentAccess.view.mode !== 'connection'
          ? agentAccess.view.profile.profileId
          : null
      await agentAccess.runExclusive(async (operations) => {
        await prepareWorkspaceDeleteAgentAccess({
          workspaceKey: workspace.key,
          workspaceName: workspace.name,
          workspaceCount,
          resolveLegacyWorkspaceKey: async (refreshedProfile) => {
            if (chosenLegacyWorkspaceKey && refreshedProfile.profileId === priorProfileId) {
              return chosenLegacyWorkspaceKey
            }
            const latestRegistry = useWorkspaceStore.getState().registry ?? workspaceRegistry
            if (!latestRegistry) return null
            const freshCandidates = await loadWorkspaceAgentCandidates(latestRegistry)
            return resolveLegacyProfileWorkspaceKey(
              refreshedProfile,
              freshCandidates,
              storedAgentAccessWorkspaceMarker(),
            )
          },
          online,
          view: operations.getView(),
          refresh: async () => {
            await operations.load()
            return operations.getView()
          },
          disable: operations.disable,
          disableWorkspace: operations.disableWorkspace,
        })
        await deleteLocal()
      })
    },
    [
      agentAccess,
      chosenLegacyWorkspaceKey,
      workspaceRegistry,
      workspaceCount,
      online,
    ],
  )

  const handleEnableWorkspaceAgentAccess = async (workspaceKeys: string[]) => {
    if (!workspaceCandidates) return
    setAgentActionStatus(null)
    const selections = workspaceKeys
      .map((workspaceKey) => {
        const candidate = workspaceCandidates.find((item) => item.workspaceKey === workspaceKey)
        return candidate?.ready && candidate.enableTarget && candidate.provider
          ? {
              workspaceKey: candidate.workspaceKey,
              workspaceLabel: candidate.label,
              displayOrder: candidate.displayOrder,
              workspaceId: candidate.workspaceId,
              target: candidate.enableTarget,
              provider: candidate.provider,
            }
          : null
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
    if (!selections.length || selections.length !== workspaceKeys.length) return
    const enabled = await agentAccess.enableWorkspaces(selections)
    if (enabled) {
      setChosenLegacyWorkspaceKey(null)
      await oauthPending.continueAfterEnable()
    }
  }

  const handleRemoveWorkspaceAgent = async (workspaceKey: string) => {
    setAgentActionStatus(null)
    const candidate = workspaceCandidates?.find((item) => item.workspaceKey === workspaceKey)
    const currentMember =
      agentAccess.view.state === 'enabled' && agentAccess.view.mode === 'connection'
        ? agentAccess.view.members?.find((member) => member.workspaceKey === workspaceKey)
        : null
    const label =
      candidate?.label ??
      currentMember?.workspaceLabel ??
      workspaceRegistry?.workspaces.find((workspace) => workspace.key === workspaceKey)?.name ??
      'Notebook'
    const otherMembers =
      agentAccess.view.state === 'enabled' && agentAccess.view.mode === 'connection'
        ? (agentAccess.view.members ?? []).filter((member) => member.workspaceKey !== workspaceKey)
        : []
    const otherLabels = otherMembers.map(
      (member) =>
        workspaceCandidates?.find((item) => item.workspaceKey === member.workspaceKey)?.label ??
        workspaceRegistry?.workspaces.find((workspace) => workspace.key === member.workspaceKey)
          ?.name ??
        member.workspaceLabel,
    )
    const prompt =
      otherLabels.length > 0
        ? agentAccessRemoveNotebookWarning(label, otherLabels.join(' and '))
        : agentAccessDisableWarning(`Removing ${label} from Agent access`)
    if (!window.confirm(prompt)) return
    if (agentAccess.view.state === 'enabled' && agentAccess.view.mode === 'connection') {
      await agentAccess.disableWorkspace(workspaceKey, label)
    } else {
      await agentAccess.disable()
    }
  }

  const handleMigrateWorkspaceAgentDaily = async (workspaceKey: string) => {
    const candidate = workspaceCandidates?.find((item) => item.workspaceKey === workspaceKey)
    if (!candidate || !candidate.provider || candidate.provider === 'onedrive' || !candidate.dailyFolderId) return
    if (candidate.localDirty || !candidate.offlineReady) {
      setAgentActionStatus(
        `Finish syncing ${candidate.label} before moving Agent access to daily sync.`,
      )
      return
    }
    try {
      await moveAgentAccessToDailyNotebook({
        provider: candidate.provider,
        dailyFolderId: candidate.dailyFolderId,
        workspaceKey: candidate.workspaceKey,
      })
      await agentAccess.load()
      setAgentActionStatus(`${candidate.label} Agent access now uses the daily notebook.`)
    } catch (error) {
      setAgentActionStatus(
        error instanceof Error ? error.message : 'Agent access could not be updated.',
      )
    }
  }

  const handleDisableAgentAccess = async () => {
    setAgentActionStatus(null)
    await runConfirmedAgentAccessDisable({
      confirmDisable: window.confirm,
      disable: agentAccess.disable,
    })
  }

  return (
    <div className="w-full space-y-4">
      {/* A centred masthead; the tabs read as page navigation (text and an
          underline), so they never look like the capsule controls below. */}
      <header className="mx-3 pt-2 text-center sm:mx-0">
        <h1 className="settings-masthead sm:text-[2rem]">Settings</h1>
        <nav aria-label="Settings" className="mx-auto mt-2 grid max-w-sm grid-cols-3 gap-1 border-b border-[var(--theme-border)]">
          {settingsTabs.map((item) => (
            <Link
              key={item}
              replace
              to={item === 'workspaces' ? '/settings?tab=workspaces' : `/settings?tab=${item}`}
              aria-current={tab === item ? 'page' : undefined}
              className="settings-tab group flex min-h-11 items-center justify-center px-0.5 text-center text-[13px] font-semibold outline-none sm:text-sm"
            >
              {/* The focus ring hugs the label, clear of the active underline. */}
              <span className="rounded-md px-1.5 py-1 group-focus-visible:ring-2 group-focus-visible:ring-[var(--theme-accent-text)]">
                {item === 'workspaces'
                  ? (workspaceCount >= 2 || fixedWorkspacesEnabled() ? 'Workspaces' : 'Sync & Data')
                  : item === 'appearance' ? 'Appearance' : 'Assistant'}
              </span>
            </Link>
          ))}
        </nav>
      </header>
      <SettingsNotices ready={initialLoadDone} oauthPending={oauthPending} />
      {typeof (location.state as { notice?: unknown } | null)?.notice === 'string' && (
        <p role="alert" className="settings-card mx-3 text-sm text-slate-700 sm:mx-0">
          {(location.state as { notice: string }).notice}
        </p>
      )}
      {tab === 'workspaces' && (() => {
        const notebookSettings = settingsWorkspaceId && (
          <NotebookSettings
            key={settingsWorkspaceId}
            workspaceId={settingsWorkspaceId}
            workspaceKey={selectedWorkspace?.key ?? null}
            workspaceName={selectedWorkspace?.name ?? null}
            workspaceCount={workspaceCount}
            resolvedLegacyWorkspaceKey={resolvedLegacyWorkspaceKey}
            online={online}
            oneDriveAvailable={oneDriveAvailable}
            agentAccess={agentAccess}
            oauthPending={oauthPending}
            disableAgentAccess={handleDisableAgentAccess}
            onChanged={onNotebookChanged}
          />
        )
        return workspacesReady ? (
          <WorkspacesSection
            selectedWorkspaceId={selectedWorkspace?.id ?? null}
            refreshKey={`${notebookVersion}:${activeId}:${syncing}:${activeSyncStatus.lastSyncAt ?? ''}:${activeProvider ?? ''}:${workspaceView}`}
            isWorkspaceInAgentAccess={isWorkspaceInAgentAccess}
            onDeleteWorkspace={performDeleteWorkspace}
          >
            {notebookSettings}
          </WorkspacesSection>
        ) : <div className="space-y-4">{notebookSettings}</div>
      })()}
      {tab === 'assistant' && (
        <div className="space-y-4">
          <LlmSettings />
          {showWorkspaceAgentAccess ? (
            <WorkspaceAgentAccessSection
              view={agentAccess.view}
              actionStatus={agentActionStatus}
              busy={agentAccess.busy}
              online={online}
              advanced
              candidates={workspacesReadyWithRegistry ? workspaceCandidates : null}
              legacyWorkspaceKey={resolvedLegacyWorkspaceKey}
              setupFailure={agentAccess.setupFailure}
              onChooseLegacyWorkspace={setChosenLegacyWorkspaceKey}
              onEnableSelected={handleEnableWorkspaceAgentAccess}
              onRemoveWorkspace={handleRemoveWorkspaceAgent}
              onDisableAll={handleDisableAgentAccess}
              onRetryStatus={agentAccess.load}
              onMigrateWorkspaceDaily={handleMigrateWorkspaceAgentDaily}
            />
          ) : (
            <AssistantAgentAccess
              workspaceId={settingsWorkspaceId ?? activeId}
              workspaceKey={
                selectedWorkspace?.key ?? workspaceRegistry?.workspaces[0]?.key ?? null
              }
              workspaceName={selectedWorkspace?.name ?? null}
              online={online}
              oneDriveAvailable={oneDriveAvailable}
              agentAccess={agentAccess}
              oauthPending={oauthPending}
            />
          )}
        </div>
      )}
      {tab === 'appearance' && <AppearanceSettings />}
      <SettingsFooter />
    </div>
  )
}

function LlmSettings() {
  const selectProvider = useSettingsStore((state) => state.selectProvider)
  const saveProviderSettings = useSettingsStore((state) => state.saveProviderSettings)
  const saveProviderKey = useSettingsStore((state) => state.saveProviderKey)
  const clearProviderKey = useSettingsStore((state) => state.clearProviderKey)
  const updateAllowWebSearch = useSettingsStore((state) => state.updateAllowWebSearch)
  const updateAiLanguage = useSettingsStore((state) => state.updateAiLanguage)
  const provider = useSettingsStore((state) => state.provider)
  const providerSettings = useSettingsStore((state) => state.providerSettings)
  const llmSecrets = useSettingsStore((state) => state.llmSecrets)
  const settingsError = useSettingsStore((state) => state.settingsError)
  const allowWebSearch = useSettingsStore((state) => state.allowWebSearch)
  const aiLanguage = useSettingsStore((state) => state.aiLanguage)

  return (
    <div id="settings-ai" className="scroll-mt-24">
      <LlmSection
        provider={provider}
        providerSettings={providerSettings}
        llmSecrets={llmSecrets}
        aiLanguage={aiLanguage}
        allowWebSearch={allowWebSearch}
        settingsError={settingsError}
        advanced
        onSelectProvider={selectProvider}
        onSaveProviderSettings={saveProviderSettings}
        onSaveProviderKey={saveProviderKey}
        onClearProviderKey={clearProviderKey}
        onFollowLanguage={() => {
          void updateAiLanguage('follow')
        }}
        onAiLanguageChange={(value) => {
          const nextValue = value.trim()
          void updateAiLanguage(nextValue || 'follow')
        }}
        onAllowWebSearchChange={updateAllowWebSearch}
      />
    </div>
  )
}

function AppearanceSettings() {
  const updateThemePreference = useSettingsStore((state) => state.updateThemePreference)
  const updateWallpaper = useSettingsStore((state) => state.updateWallpaper)
  const updateLineAuthors = useSettingsStore((state) => state.updateLineAuthors)
  const updateAutocorrection = useSettingsStore((state) => state.updateAutocorrection)
  const updateAnimations = useSettingsStore((state) => state.updateAnimations)
  const updateFontPreset = useSettingsStore((state) => state.updateFontPreset)
  const updateTitleFont = useSettingsStore((state) => state.updateTitleFont)
  const updateBodyFontChoice = useSettingsStore((state) => state.updateBodyFontChoice)
  const themePreference = useSettingsStore((state) => state.themePreference)
  const wallpaper = useSettingsStore((state) => state.wallpaper)
  const autocorrection = useSettingsStore((state) => state.autocorrection)
  const showAuthors = useShowAuthors()
  const recordsAuthors = useOneDriveWorkspaces().length > 0
  const animations = useSettingsStore((state) => state.animations)
  const fontPreference = useSettingsStore((state) => state.fontPreference)
  const bodyFont = useSettingsStore((state) => state.bodyFont)
  const monospaceFont = useSettingsStore((state) => state.monospaceFont)
  const titleFont = useSettingsStore((state) => state.titleFont)
  const fontPreset = getFontPreset(fontPreference, bodyFont, monospaceFont, titleFont)
  const bodyFontChoice = getBodyFontChoice(fontPreference, monospaceFont)

  return (
    <AppearanceSection
      advanced
      themePreference={themePreference}
      wallpaper={wallpaper}
      autocorrection={autocorrection}
      lineAuthors={recordsAuthors ? showAuthors : undefined}
      onLineAuthorsChange={(enabled) => {
        void updateLineAuthors(enabled)
      }}
      animations={animations}
      fontPreset={fontPreset}
      titleFont={titleFont}
      bodyFontChoice={bodyFontChoice}
      onThemePreferenceChange={(value) => {
        void updateThemePreference(value)
      }}
      onWallpaperChange={(value) => {
        void updateWallpaper(value)
      }}
      onAutocorrectionChange={(enabled) => {
        void updateAutocorrection(enabled)
      }}
      onAnimationsChange={(enabled) => {
        void updateAnimations(enabled)
      }}
      onFontPresetChange={(value) => {
        void updateFontPreset(value)
      }}
      onTitleFontChange={(value) => {
        void updateTitleFont(value)
      }}
      onBodyFontChoiceChange={(value) => {
        void updateBodyFontChoice(value)
      }}
    />
  )
}

function SettingsFooter() {
  return (
    <p className="mx-3 text-center text-xs text-slate-400 sm:mx-0">
      Rivolo v{__APP_VERSION__} •{' '}
      <Link to="/privacy" className="underline hover:text-slate-600">
        Privacy Policy
      </Link>{' '}
      •{' '}
      <a
        href="https://github.com/diegobit/rivolo-app"
        target="_blank"
        rel="noreferrer"
        className="underline hover:text-slate-600"
      >
        Open source
      </a>{' '}
      • Made by{' '}
      <a
        href="https://diegobit.com"
        target="_blank"
        rel="noreferrer"
        className="underline hover:text-slate-600"
      >
        diegobit
      </a>
    </p>
  )
}
