import { beforeEach, describe, expect, it, vi } from 'vitest'
const sync = vi.hoisted(() => ({ getActiveProviderId: vi.fn(), getActiveProviderStatus: vi.fn(),
  getEmptySyncStatus: vi.fn(() => ({ connected: false, localDirty: false })), setActiveProviderId: vi.fn() }))
const runtime = vi.hoisted(() => {
  const state = { activeId: 'legacy' }
  const providers = new Map<string, typeof sync>()
  const listeners = new Set<(state: { activeId: string }, previous: { activeId: string }) => void>()
  return {
    state,
    providers,
    useWorkspaceStore: {
      getState: () => state,
      subscribe: (listener: (state: { activeId: string }, previous: { activeId: string }) => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    getActiveWorkspaceId: () => state.activeId,
    isActiveWorkspace: (workspaceId: string) => state.activeId === workspaceId,
    getWorkspaceProviders: (workspaceId: string) => ({ sync: providers.get(workspaceId) ?? sync }),
    switchTo(workspaceId: string) {
      const previous = { ...state }
      state.activeId = workspaceId
      for (const listener of listeners) listener({ ...state }, previous)
    },
  }
})
vi.mock('../lib/sync', () => sync)
vi.mock('../lib/workspaceRuntime', () => runtime)
import { useSyncStore } from './useSyncStore'

describe('sync notification lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runtime.state.activeId = 'legacy'
    runtime.providers.clear()
    useSyncStore.setState({ activeProvider: 'dropbox',
      status: { connected: true, localDirty: false, targetName: '/old-notes.md', lastRemoteVersion: null, lastSyncAt: null, accountName: null, accountEmail: null }, syncIssues: {},
      syncAttention: { operation: 'push', message: 'Dropbox changed remotely.', at: 1 } })
    sync.getActiveProviderStatus.mockResolvedValue({ connected: true, localDirty: false, targetName: '/old-notes.md' })
  })
  it('clears Dropbox attention when disconnecting the active provider', async () => {
    sync.getActiveProviderId.mockResolvedValue(null)
    await useSyncStore.getState().loadState()
    expect(useSyncStore.getState().syncAttention).toBeNull()
    expect(useSyncStore.getState().statusWorkspaceId).toBe('legacy')
  })
  it('clears old attention when activating another provider', async () => {
    await useSyncStore.getState().setActiveProvider('google-drive')
    expect(useSyncStore.getState().syncAttention).toBeNull()
  })
  it('preserves an unresolved issue during an ordinary state refresh', async () => {
    sync.getActiveProviderId.mockResolvedValue('dropbox')
    await useSyncStore.getState().loadState()
    expect(useSyncStore.getState().syncAttention?.message).toBe('Dropbox changed remotely.')
  })
  it('removes errors from the previous target after changing the target, while preserving separate current issues', async () => {
    const store = useSyncStore.getState()
    store.setSyncIssue('dropbox:/old-notes.md:files', { operation: 'push', message: 'Owner must finish migration.', at: 1 })
    store.setSyncIssue('dropbox:/old-notes.md:upgrade', { operation: 'pull', message: 'Upgrade paused.', at: 2 })
    sync.getActiveProviderId.mockResolvedValue('dropbox')
    sync.getActiveProviderStatus.mockResolvedValue({ connected: true, localDirty: false, targetName: '/Rivolo' })
    await store.loadState()
    expect(useSyncStore.getState().syncAttention).toBeNull()
    expect(useSyncStore.getState().syncIssues).toEqual({})
    store.setSyncIssue('dropbox:/Rivolo:files', { operation: 'push', message: 'Day malformed.', at: 3 })
    store.setSyncIssue('dropbox:/Rivolo:upgrade', { operation: 'pull', message: 'Upgrade paused.', at: 4 })
    store.setSyncIssue('dropbox:/Rivolo:upgrade', null)
    expect(useSyncStore.getState().syncAttention?.message).toBe('Day malformed.')
  })

  it('loads and restores each notebook’s sync status when the active workspace changes', async () => {
    const workSync = {
      getActiveProviderId: vi.fn(async () => 'google-drive'),
      getActiveProviderStatus: vi.fn(async () => ({
        connected: true, localDirty: false, targetName: '/rivolo/work.md',
        lastRemoteVersion: null, lastSyncAt: null, accountName: null, accountEmail: null,
      })),
      getEmptySyncStatus: vi.fn(),
      setActiveProviderId: vi.fn(),
    }
    runtime.providers.set('work', workSync)
    sync.getActiveProviderId.mockResolvedValue('dropbox')

    runtime.switchTo('work')
    await vi.waitFor(() => {
      expect(useSyncStore.getState()).toMatchObject({
        statusWorkspaceId: 'work',
        activeProvider: 'google-drive',
        status: { targetName: '/rivolo/work.md' },
      })
    })

    sync.getActiveProviderStatus.mockResolvedValue({
      connected: true, localDirty: false, targetName: '/old-notes.md',
    })
    runtime.switchTo('legacy')
    await vi.waitFor(() => {
      expect(useSyncStore.getState()).toMatchObject({
        statusWorkspaceId: 'legacy',
        activeProvider: 'dropbox',
        status: { targetName: '/old-notes.md' },
      })
    })
  })
})
