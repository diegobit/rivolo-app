import { getJsonSetting, setJsonSetting } from './settingsRepository'
import { lazy } from './lazy'

// Only recorded per-day failures allow a read of unaffected days. A failed
// sign-in, notebook preparation or workspace guard must stop the whole pass.
export class DailyPushError extends Error {}

export const SYNC_PROVIDER_IDS = ['dropbox', 'google-drive', 'onedrive'] as const
export type SyncProviderId = (typeof SYNC_PROVIDER_IDS)[number]

export const SYNC_PROVIDER_LABELS: Record<SyncProviderId, string> = {
  dropbox: 'Dropbox',
  'google-drive': 'Google Drive',
  onedrive: 'OneDrive',
}

export const isSyncProviderId = (value: unknown): value is SyncProviderId =>
  typeof value === 'string' && SYNC_PROVIDER_IDS.includes(value as SyncProviderId)

type SyncState = {
  activeProvider: SyncProviderId | null
}

const DEFAULT_STATE: SyncState = {
  activeProvider: null,
}

export type SyncStateSettings = Pick<typeof import('./settingsRepository'), 'getJsonSetting' | 'setJsonSetting'>

export const createSyncState = ({ getJsonSetting, setJsonSetting }: SyncStateSettings) => {
  const getSyncState = async () => {
    const stored = await getJsonSetting<SyncState>('sync.state')
    return {
      ...DEFAULT_STATE,
      ...stored,
      activeProvider: isSyncProviderId(stored?.activeProvider) ? stored.activeProvider : null,
    }
  }

  const updateSyncState = async (updates: Partial<SyncState>) => {
    const current = await getSyncState()
    const next = { ...current, ...updates }
    await setJsonSetting('sync.state', next)
    return next
  }

  return { getSyncState, updateSyncState }
}

export const { getSyncState, updateSyncState } = createSyncState({
  getJsonSetting: lazy(() => getJsonSetting),
  setJsonSetting: lazy(() => setJsonSetting),
})
