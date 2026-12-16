import { create } from 'zustand'
import { getEmptySyncStatus } from '../lib/sync'
import {
  getActiveWorkspaceId,
  getWorkspaceProviders,
  isActiveWorkspace,
  useWorkspaceStore,
} from '../lib/workspaceRuntime'
import type { SyncProviderId, SyncStatus } from '../lib/sync'

export type SyncOperation = 'pull' | 'push' | null

export type SyncAttention = {
  operation: 'pull' | 'push'
  message: string
  at: number
  // A push the cloud refused (changed or missing remote), as opposed to an
  // error that a plain retry might fix.
  blocked?: boolean
}

export type SyncViewState = {
  // The workspace the status below belongs to; it lags a switch until loaded.
  statusWorkspaceId: string | null
  activeProvider: SyncProviderId | null
  status: SyncStatus
  syncing: boolean
  syncOperation: SyncOperation
  syncAttention: SyncAttention | null
  syncIssues: Record<string, SyncAttention>
  loadState: () => Promise<void>
  setActiveProvider: (providerId: SyncProviderId | null) => Promise<void>
  setSyncing: (syncing: boolean, operation?: SyncOperation) => void
  setSyncAttention: (attention: SyncAttention | null) => void
  setSyncIssue: (id: string, attention: SyncAttention | null) => void
}

export const useSyncStore = create<SyncViewState>((set) => ({
  statusWorkspaceId: null,
  activeProvider: null,
  status: getEmptySyncStatus(),
  syncing: false,
  syncOperation: null,
  syncAttention: null,
  syncIssues: {},

  loadState: async () => {
    const workspaceId = getActiveWorkspaceId()
    const { sync } = getWorkspaceProviders(workspaceId)
    const activeProvider = await sync.getActiveProviderId()
    const status = await sync.getActiveProviderStatus()
    if (!isActiveWorkspace(workspaceId)) return
    set((current) => ({ statusWorkspaceId: workspaceId, activeProvider, status,
      syncAttention: current.activeProvider === activeProvider && current.status.targetName === status.targetName ? current.syncAttention : null,
      syncIssues: current.activeProvider === activeProvider && current.status.targetName === status.targetName ? current.syncIssues : {},
    }))
  },

  setActiveProvider: async (providerId: SyncProviderId | null) => {
    const workspaceId = getActiveWorkspaceId()
    const { sync } = getWorkspaceProviders(workspaceId)
    await sync.setActiveProviderId(providerId)
    const status = providerId ? await sync.getActiveProviderStatus() : getEmptySyncStatus()
    if (!isActiveWorkspace(workspaceId)) return
    set((current) => ({ statusWorkspaceId: workspaceId, activeProvider: providerId, status,
      syncAttention: current.activeProvider === providerId && current.status.targetName === status.targetName ? current.syncAttention : null,
      syncIssues: current.activeProvider === providerId && current.status.targetName === status.targetName ? current.syncIssues : {},
    }))
  },

  setSyncing: (syncing: boolean, operation?: SyncOperation) => {
    set({ syncing, syncOperation: syncing ? operation ?? null : null })
  },

  setSyncAttention: (attention: SyncAttention | null) => {
    set({ syncAttention: attention })
  },
  setSyncIssue: (id: string, attention: SyncAttention | null) => {
    set((current) => {
      const syncIssues = { ...current.syncIssues }
      if (attention) syncIssues[id] = attention
      else delete syncIssues[id]
      const issues = Object.values(syncIssues)
      return { syncIssues, syncAttention: issues.length ? { ...issues[0], message: issues.map((issue) => issue.message).join(' ') } : null }
    })
  },
}))

type SyncSnapshot = Pick<SyncViewState, 'activeProvider' | 'status' | 'syncAttention' | 'syncIssues'>
const snapshots = new Map<string, SyncSnapshot>()

// Each notebook keeps its own provider, status and unresolved sync issues
// while another workspace is shown.
useWorkspaceStore.subscribe((state, previous) => {
  if (state.activeId === previous.activeId) return
  const { activeProvider, status, syncAttention, syncIssues } = useSyncStore.getState()
  snapshots.set(previous.activeId, { activeProvider, status, syncAttention, syncIssues })
  useSyncStore.setState(snapshots.get(state.activeId) ?? {
    activeProvider: null,
    status: getEmptySyncStatus(),
    syncAttention: null,
    syncIssues: {},
  })
  void useSyncStore.getState().loadState()
})
