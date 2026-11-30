import { useEffect, useRef, useState } from 'react'
import type { SyncProviderId } from '../../lib/syncState'
import type { SyncStatus } from '../../lib/sync'
import { targetFromState } from '../../lib/oneDriveDailyState'
import { getActiveWorkspaceId, getWorkspaceProviders, getWorkspaceStorage } from '../../lib/workspaceRuntime'
import { parseMarkdown } from '../../lib/markdown'
import { alignLineAttribution, editDayId, readNotebookAttribution, type LineAttribution } from '../../lib/oneDriveBlame'
import { useSyncStore } from '../../store/useSyncStore'

// The authors last shown per workspace and day, with the text they describe.
// A remounted editor with the same text, such as after a workspace switch,
// shows them at once, and a sync that refreshes the baseline keeps them
// visible until the new ones are ready.
const shownAttribution = new Map<string, { content: string; attribution: LineAttribution[] }>()

export type DayAttributionSource = { workspaceId: string; provider: SyncProviderId | null; status: SyncStatus }

export function useDayAttribution(dayId: string, content: string, editedAt: number, enabled: boolean) {
  const [workspaceId] = useState(() => getActiveWorkspaceId())
  const provider = useSyncStore((state) => state.activeProvider)
  const status = useSyncStore((state) => state.status)
  return useWorkspaceDayAttribution(dayId, content, editedAt, { workspaceId, provider, status }, enabled)
}

export function useWorkspaceDayAttribution(dayId: string, content: string, editedAt: number, source: DayAttributionSource | null, enabled = true) {
  const workspaceId = source?.workspaceId
  const provider = source?.provider ?? null
  const status = source?.status
  const accountName = status?.accountName ?? null
  const memoryKey = `${workspaceId}:${dayId}`
  const sourceKey = JSON.stringify([
    provider, status?.lastSyncAt, status?.lastRemoteVersion, status?.targetName, status?.connected,
    accountName, status?.accountEmail, status?.notebookChannel,
  ])
  const [result, setResult] = useState<{ key: string; baselineKey: string; attribution: LineAttribution[]; failed?: boolean } | null>(null)
  const baselineKey = `${memoryKey}:${sourceKey}`
  const cached = useRef<{ key: string; value: ReturnType<typeof loadBaseline> } | null>(null)
  const key = `${baselineKey}:${editedAt}:${content}`
  useEffect(() => {
    if (!enabled || !workspaceId) return
    let cancelled = false
    const align = async () => {
      if (cached.current?.key !== baselineKey) cached.current = { key: baselineKey, value: loadBaseline(workspaceId, dayId, provider, accountName) }
      const baseline = await cached.current.value
      if (cancelled) return
      const aligned = alignLineAttribution(baseline.content, content, baseline.attribution,
        { author: baseline.author, date: baseline.author ? editDayId(editedAt) : null })
      shownAttribution.set(memoryKey, { content, attribution: aligned })
      setResult({ key, baselineKey, attribution: aligned })
    }
    const timer = setTimeout(() => {
      void align().catch(() => {
        if (!cancelled) {
          cached.current = null
          setResult({ key, baselineKey, attribution: [], failed: true })
        }
      })
    }, 160)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [accountName, baselineKey, content, dayId, editedAt, enabled, key, memoryKey, provider, workspaceId])
  const visible = enabled && Boolean(source)
  const current = result?.baselineKey === baselineKey && !result.failed ? result.attribution : null
  return {
    // While a sync refreshes the baseline, the authors already shown stay only
    // for the very text they describe; changed text waits for its own.
    attribution: visible ? current ?? (!result?.failed ? rememberedFor(memoryKey, content) : null) : null,
    loading: visible && result?.key !== key,
    failed: visible && result?.key === key && Boolean(result.failed),
  }
}

const rememberedFor = (memoryKey: string, content: string) => {
  const remembered = shownAttribution.get(memoryKey)
  return remembered?.content === content ? remembered.attribution : null
}

// Reuse the persisted baseline while typing; refresh it after sync or a target change.
async function loadBaseline(workspaceId: string, dayId: string, provider: SyncProviderId | null, accountName: string | null) {
  const { oneDriveState, dropbox, googleDrive } = getWorkspaceProviders(workspaceId)
  const { dailyState } = getWorkspaceStorage(workspaceId)
  const oneDrive = provider === 'onedrive' ? await oneDriveState.getOneDriveState() : null
  const target = provider === 'dropbox' ? await dropbox.getDropboxDailyTarget()
    : provider === 'google-drive' ? await googleDrive.getGoogleDriveDailyTarget()
      : oneDrive ? targetFromState(oneDrive) : null
  const dayState = target ? await dailyState.getDailyState(target, dayId) : null
  const baseline = dayState?.baseline ?? oneDrive?.mergeBaseContent ?? ''
  const baseDay = parseMarkdown(baseline).days.find((day) => day.dayId === dayId)
  const attribution = await readNotebookAttribution(baseline, dayId)
  const author = target || oneDrive?.mergeBaseContent ? oneDrive?.accountName ?? accountName ?? null : null
  return { content: baseDay?.contentMd ?? '', attribution: attribution.get(dayId) ?? [], author }
}
