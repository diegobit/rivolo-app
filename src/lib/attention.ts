import type { SetupNotice, SetupNoticeId } from './setupAttention'
import { SYNC_PROVIDER_LABELS, type SyncProviderId } from './syncState'

export type AttentionItem = {
  id: string
  title: string
  description: string
  settingsSectionId: 'settings-ai' | 'settings-sync' | 'settings-data'
  dismissibleSetupNoticeId?: SetupNoticeId
  syncProvider?: SyncProviderId
  // The notebook it belongs to. Settings opens this workspace's sync or data
  // without switching the Timeline's active notebook.
  workspaceKey?: string
}

export const getAttentionSettingsHref = (item: AttentionItem) => {
  if (item.settingsSectionId === 'settings-ai') return '/settings#settings-ai'
  const params = new URLSearchParams()
  params.set('tab', 'workspaces')
  if (item.workspaceKey) params.set('workspace', item.workspaceKey)
  if (item.syncProvider) params.set('syncProvider', item.syncProvider)
  return `/settings?${params.toString()}#${item.settingsSectionId}`
}

type BuildAttentionItemsOptions = {
  persistFailureMessage: string | null
  syncAttentionMessage: string | null
  setupNotices: SetupNotice[]
  activeSyncProvider?: SyncProviderId | null
  // False when the chosen provider lost its sign-in. A deliberate Disconnect
  // clears the provider instead, so this is never the person's own choice.
  syncConnected?: boolean
  // The shown notebook, when there are workspaces.
  workspaceKey?: string | null
  workspaceName?: string | null
}

export const buildAttentionItems = ({
  persistFailureMessage,
  syncAttentionMessage,
  setupNotices,
  activeSyncProvider,
  syncConnected = true,
  workspaceKey,
  workspaceName,
}: BuildAttentionItemsOptions): AttentionItem[] => {
  const disconnectedProvider = activeSyncProvider && !syncConnected ? activeSyncProvider : null
  const providerLabel = disconnectedProvider ? SYNC_PROVIDER_LABELS[disconnectedProvider] : ''
  const notebook = workspaceKey ? { workspaceKey } : {}
  const prefixWorkspace = (message: string) => workspaceName ? `${workspaceName}: ${message}` : message
  return [
    ...(persistFailureMessage
      ? [
          {
            id: 'persist-attention',
            title: "Notes aren't saving",
            description: prefixWorkspace(persistFailureMessage),
            settingsSectionId: 'settings-data' as const,
            ...notebook,
          },
        ]
      : []),
    ...(disconnectedProvider
      ? [
          {
            id: 'sync-disconnected',
            title: workspaceName
              ? `${workspaceName} notebook is disconnected`
              : `${providerLabel} is disconnected`,
            description: `Sign in to ${providerLabel} again to sync. Until then, notes stay on this device.`,
            settingsSectionId: 'settings-sync' as const,
            syncProvider: disconnectedProvider,
            ...notebook,
          },
        ]
      : []),
    // Kept beside the disconnection: it may say why, such as a sign-in to
    // another account, and which account to sign in with.
    ...(syncAttentionMessage
      ? [
          {
            id: 'sync-attention',
            title: 'Sync needs attention',
            description: prefixWorkspace(syncAttentionMessage),
            settingsSectionId: 'settings-sync' as const,
            syncProvider: activeSyncProvider ?? undefined,
            ...notebook,
          },
        ]
      : []),
    ...setupNotices.map((notice) => ({
      ...notice,
      title:
        notice.id === 'sync' && workspaceName
          ? `${workspaceName}: ${notice.title}`
          : notice.title,
      ...(notice.id === 'sync' ? notebook : {}),
      dismissibleSetupNoticeId: notice.id,
    })),
  ]
}
