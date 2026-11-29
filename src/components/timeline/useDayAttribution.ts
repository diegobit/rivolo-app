import { useEffect, useRef, useState } from 'react'
import type { SyncProviderId } from '../../lib/syncState'
import { targetFromState } from '../../lib/oneDriveDailyState'
import { getActiveWorkspaceId, getActiveWorkspaceProviders, getActiveWorkspaceStorage } from '../../lib/workspaceRuntime'
import { parseMarkdown } from '../../lib/markdown'
import { alignLineAttribution, editDayId, readNotebookAttribution, type LineAttribution } from '../../lib/oneDriveBlame'
import { useSyncStore } from '../../store/useSyncStore'

// The authors last shown per workspace and day, with the text they describe.
// A remounted editor with the same text, such as after a workspace switch,
// shows them at once, and a sync that refreshes the baseline keeps them
// visible until the new ones are ready.
const shownAttribution = new Map<string, { content: string; attribution: LineAttribution[] }>()

export function useDayAttribution(dayId: string, content: string, editedAt: number, enabled: boolean) {
  const [workspaceId] = useState(() => getActiveWorkspaceId())
  const memoryKey = `${workspaceId}:${dayId}`
  const provider = useSyncStore((state) => state.activeProvider)
  const accountName = useSyncStore((state) => state.status.accountName)
  const sourceKey = useSyncStore((state) => JSON.stringify([
    state.activeProvider, state.status.lastSyncAt, state.status.lastRemoteVersion, state.status.targetName, state.status.connected,
    state.status.accountName, state.status.accountEmail, state.status.notebookChannel,
  ]))
  const [result, setResult] = useState<{ key: string; baselineKey: string; content: string; attribution: LineAttribution[]; failed?: boolean } | null>(null)
  const baselineKey = `${dayId}:${sourceKey}`
  const cached = useRef<{ key: string; value: ReturnType<typeof loadBaseline> } | null>(null)
  const key = `${baselineKey}:${editedAt}:${content}`
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const align = async () => {
      if (cached.current?.key !== baselineKey) cached.current = { key: baselineKey, value: loadBaseline(dayId, provider, accountName) }
      const baseline = await cached.current.value
      if (cancelled) return
      const aligned = alignLineAttribution(baseline.content, content, baseline.attribution,
        { author: baseline.author, date: baseline.author ? editDayId(editedAt) : null })
      shownAttribution.set(memoryKey, { content, attribution: aligned })
      setResult({ key, baselineKey, content, attribution: aligned })
    }
    const timer = setTimeout(() => {
      void align().catch(() => {
        if (!cancelled) {
          cached.current = null
          setResult({ key, baselineKey, content, attribution: [], failed: true })
        }
      })
    }, 160)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [accountName, baselineKey, content, dayId, editedAt, enabled, key, memoryKey, provider])
  const current = enabled && result?.baselineKey === baselineKey && !result.failed ? result.attribution : null
  return {
    // While a sync refreshes the baseline, the authors already shown stay only
    // for the very text they describe; changed text waits for its own.
    attribution: enabled ? current ?? (!result?.failed && result?.content === content ? result.attribution : rememberedFor(memoryKey, content)) : null,
    loading: enabled && result?.key !== key,
    failed: enabled && result?.key === key && Boolean(result.failed),
  }
}

const rememberedFor = (memoryKey: string, content: string) => {
  const remembered = shownAttribution.get(memoryKey)
  return remembered?.content === content ? remembered.attribution : null
}

// Reuse the persisted baseline while typing; refresh it after sync or a target change.
async function loadBaseline(dayId: string, provider: SyncProviderId | null, accountName: string | null) {
  const { oneDriveState, dropbox, googleDrive } = getActiveWorkspaceProviders()
  const { dailyState } = getActiveWorkspaceStorage()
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
