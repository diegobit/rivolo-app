import { useEffect, useState } from 'react'
import type { loadSearchAuthors } from '../../lib/searchAuthors'
import { getWorkspaceProviders, useWorkspaceStore } from '../../lib/workspaceRuntime'
import { useSyncStore } from '../../store/useSyncStore'

type SearchAuthors = Awaited<ReturnType<typeof loadSearchAuthors>>
const empty: SearchAuthors = { days: [], byDay: new Map(), names: [] }

export function useSearchAuthors(enabled: boolean, revision: number, remoteRevision: number) {
  const provider = useSyncStore((state) => state.activeProvider)
  const status = useSyncStore((state) => state.status)
  const accountName = status.accountName ?? null
  const workspaceId = useWorkspaceStore((state) => state.activeId)
  const scope = JSON.stringify([workspaceId, provider, status.accountEmail, accountName, status.targetName, status.notebookChannel])
  const key = JSON.stringify([scope, revision, remoteRevision, status.lastSyncAt, status.lastRemoteVersion, status.connected])
  const [loaded, setLoaded] = useState<{ key: string; value: SearchAuthors; failed: boolean } | null>(null)

  useEffect(() => {
    if (!enabled || !provider) return
    let cancelled = false
    void getWorkspaceProviders(workspaceId).searchAuthors.loadSearchAuthors(provider, accountName).then(
      (value) => { if (!cancelled) setLoaded({ key, value, failed: false }) },
      () => { if (!cancelled) setLoaded({ key, value: empty, failed: true }) },
    )
    return () => { cancelled = true }
  }, [enabled, provider, accountName, key, workspaceId])

  const current = provider && loaded?.key === key ? loaded : null
  return {
    scope,
    data: current?.value ?? empty,
    loading: !!provider && !current,
    failed: current?.failed ?? false,
  }
}
