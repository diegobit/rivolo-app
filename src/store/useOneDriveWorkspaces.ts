import { useEffect, useState } from 'react'
import type { DayAttributionSource } from '../components/timeline/useDayAttribution'
import { WORKSPACE_SYNC_COMPLETED_EVENT } from '../lib/workspaceEvents'
import { getWorkspaceProviders, useWorkspaceStore } from '../lib/workspaceRuntime'
import { useSyncStore } from './useSyncStore'

// The notebooks that record who wrote each line, shown or not.
export const useOneDriveWorkspaces = () => {
  const registry = useWorkspaceStore((state) => state.registry)
  const activeId = useWorkspaceStore((state) => state.activeId)
  const [sources, setSources] = useState<DayAttributionSource[]>([])
  useEffect(() => {
    let latest = 0
    const read = async () => {
      const request = ++latest
      const ids = registry?.workspaces.map((workspace) => workspace.id) ?? [activeId]
      const found = await Promise.all(ids.map(async (workspaceId) => {
        const { sync } = getWorkspaceProviders(workspaceId)
        return await sync.getActiveProviderId() === 'onedrive'
          ? { workspaceId, status: await sync.getActiveProviderStatus() } : null
      }))
      if (request === latest) setSources(found.filter((source) => source !== null))
    }
    const refresh = () => {
      void read().catch((error: unknown) => console.error('[OneDrive] could not read notebooks', { error }))
    }
    refresh()
    const stop = useSyncStore.subscribe((state, previous) => { if (state.status !== previous.status) refresh() })
    window.addEventListener(WORKSPACE_SYNC_COMPLETED_EVENT, refresh)
    return () => {
      latest = -1
      stop()
      window.removeEventListener(WORKSPACE_SYNC_COMPLETED_EVENT, refresh)
    }
  }, [activeId, registry])
  return sources
}
