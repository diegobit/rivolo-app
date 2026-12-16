import { useEffect, useRef, useState } from 'react'
import type { SyncStatus } from '../../lib/sync'
import { targetFromState } from '../../lib/oneDriveState'
import { getActiveWorkspaceId, getWorkspaceProviders, getWorkspaceStorage } from '../../lib/workspaceRuntime'
import { parseMarkdown } from '../../lib/markdown'
import { alignLineAttribution, editDayId, readNotebookAttribution, type LineAttribution } from '../../lib/oneDriveBlame'
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport'
import { useSettingsStore } from '../../store/useSettingsStore'
import { useSyncStore } from '../../store/useSyncStore'

// Authors take 36px from every line, so phones show them only when asked.
export function useShowAuthors() {
  const narrow = useIsNarrowViewport()
  return useSettingsStore((state) => state.lineAuthors) ?? !narrow
}

// The authors last shown per workspace and day, with the text they describe.
// A remounted editor with the same text, such as after a workspace switch,
// shows them at once, and a sync that refreshes the baseline keeps them
// visible until the new ones are ready.
const shownAttribution = new Map<string, { content: string; attribution: LineAttribution[] }>()

// A OneDrive notebook. Other providers do not record who wrote a line.
export type DayAttributionSource = { workspaceId: string; status: SyncStatus }

export function useDayAttribution(dayId: string, content: string, editedAt: number, enabled: boolean) {
  const [workspaceId] = useState(() => getActiveWorkspaceId())
  const status = useSyncStore((state) => state.status)
  return useWorkspaceDayAttribution(dayId, content, editedAt, enabled ? { workspaceId, status } : null)
}

export function useWorkspaceDayAttribution(dayId: string, content: string, editedAt: number, source: DayAttributionSource | null) {
  const workspaceId = source?.workspaceId
  const status = source?.status
  const memoryKey = `${workspaceId}:${dayId}`
  const baselineKey = JSON.stringify([memoryKey, status?.lastSyncAt, status?.connected, status?.accountName, status?.notebookChannel])
  const [result, setResult] = useState<{ key: string; baselineKey: string; attribution: LineAttribution[]; failed?: boolean } | null>(null)
  const cached = useRef<{ key: string; value: ReturnType<typeof loadBaseline> } | null>(null)
  const key = `${baselineKey}:${editedAt}:${content}`
  useEffect(() => {
    if (!workspaceId) return
    let cancelled = false
    const align = async () => {
      if (cached.current?.key !== baselineKey) cached.current = { key: baselineKey, value: loadBaseline(workspaceId, dayId) }
      const baseline = await cached.current.value
      if (cancelled) return
      const aligned = alignLineAttribution(baseline.content, content, baseline.attribution,
        { author: baseline.author, date: baseline.author ? editDayId(editedAt) : null })
      shownAttribution.set(memoryKey, { content, attribution: aligned })
      setResult({ key, baselineKey, attribution: aligned })
    }
    const timer = setTimeout(() => {
      void align().catch(() => {
        if (cancelled) return
        cached.current = null
        setResult({ key, baselineKey, attribution: [], failed: true })
      })
    }, 160)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [baselineKey, content, dayId, editedAt, key, memoryKey, workspaceId])
  if (!source) return { attribution: null, loading: false, failed: false }
  const current = result?.baselineKey === baselineKey && !result.failed ? result.attribution : null
  return {
    // While a sync refreshes the baseline, the authors already shown stay only
    // for the very text they describe; changed text waits for its own.
    attribution: current ?? (!result?.failed ? rememberedFor(memoryKey, content) : null),
    loading: result?.key !== key,
    failed: result?.key === key && Boolean(result.failed),
  }
}

const rememberedFor = (memoryKey: string, content: string) => {
  const remembered = shownAttribution.get(memoryKey)
  return remembered?.content === content ? remembered.attribution : null
}

// Reuse the persisted baseline while typing; refresh it after sync or a target change.
async function loadBaseline(workspaceId: string, dayId: string) {
  const state = await getWorkspaceProviders(workspaceId).oneDriveState.getOneDriveState()
  const target = targetFromState(state)
  const dayState = target ? await getWorkspaceStorage(workspaceId).dailyState.getDailyState(target, dayId) : null
  const baseline = dayState?.baseline ?? ''
  const baseDay = parseMarkdown(baseline).days.find((day) => day.dayId === dayId)
  const attribution = await readNotebookAttribution(baseline, dayId)
  return { content: baseDay?.contentMd ?? '', attribution: attribution.get(dayId) ?? [], author: target ? state.accountName : null }
}
