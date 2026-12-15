import type { SetupNotice, SetupNoticeId } from './setupAttention'
import { SYNC_PROVIDER_LABELS, type SyncProviderId } from './syncState'

export type AttentionItem = {
  id: string
  title: string
  description: string
  settingsSectionId: 'settings-ai' | 'settings-sync' | 'settings-data'
  dismissibleSetupNoticeId?: SetupNoticeId
  syncProvider?: SyncProviderId
}

export const getAttentionSettingsHref = (item: AttentionItem) =>
  `/settings${item.syncProvider ? `?syncProvider=${item.syncProvider}` : ''}#${item.settingsSectionId}`

type BuildAttentionItemsOptions = {
  persistFailureMessage: string | null
  syncAttentionMessage: string | null
  setupNotices: SetupNotice[]
  activeSyncProvider?: SyncProviderId | null
  // False when the chosen provider lost its sign-in. A deliberate Disconnect
  // clears the provider instead, so this is never the person's own choice.
  syncConnected?: boolean
}

export const buildAttentionItems = ({
  persistFailureMessage,
  syncAttentionMessage,
  setupNotices,
  activeSyncProvider,
  syncConnected = true,
}: BuildAttentionItemsOptions): AttentionItem[] => {
  const disconnectedProvider = activeSyncProvider && !syncConnected ? activeSyncProvider : null
  const providerLabel = disconnectedProvider ? SYNC_PROVIDER_LABELS[disconnectedProvider] : ''
  return [
    ...(persistFailureMessage
      ? [
          {
            id: 'persist-attention',
            title: "Notes aren't saving",
            description: persistFailureMessage,
            settingsSectionId: 'settings-data' as const,
          },
        ]
      : []),
    ...(disconnectedProvider
      ? [
          {
            id: 'sync-disconnected',
            title: `${providerLabel} is disconnected`,
            description: `Sign in to ${providerLabel} again to sync. Until then, notes stay on this device.`,
            settingsSectionId: 'settings-sync' as const,
            syncProvider: disconnectedProvider,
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
            description: syncAttentionMessage,
            settingsSectionId: 'settings-sync' as const,
            syncProvider: activeSyncProvider ?? undefined,
          },
        ]
      : []),
    ...setupNotices.map((notice) => ({
      ...notice,
      dismissibleSetupNoticeId: notice.id,
    })),
  ]
}
