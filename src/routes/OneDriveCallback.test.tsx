import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  completeOneDriveAuth: vi.fn(),
  setActiveProviderId: vi.fn(),
  cancelPendingOneDriveAuth: vi.fn(),
  settingsPathForCallback: vi.fn(async () => '/settings?tab=workspaces#settings-sync'),
  isWorkspaceRegistered: vi.fn(async () => false),
  loadOneDriveState: vi.fn(),
  loadSyncState: vi.fn(),
}))

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
  useSearchParams: () => [new URLSearchParams('code=code&state=state')],
}))
vi.mock('../lib/workspaceProviders', () => ({
  getPendingAuthWorkspaceId: () => 'deleted-workspace-id',
}))
vi.mock('../lib/workspaceRuntime', () => ({
  getWorkspaceProviders: () => ({
    oneDriveAuth: { completeOneDriveAuth: mocks.completeOneDriveAuth },
    sync: { setActiveProviderId: mocks.setActiveProviderId },
  }),
  isActiveWorkspace: () => false,
  settingsPathForCallback: mocks.settingsPathForCallback,
}))
vi.mock('../lib/workspaceRegistry', () => ({
  isWorkspaceRegistered: mocks.isWorkspaceRegistered,
}))
vi.mock('../lib/oneDriveAuth', () => ({
  cancelPendingOneDriveAuth: mocks.cancelPendingOneDriveAuth,
}))
vi.mock('../store/useOneDriveStore', () => ({
  useOneDriveStore: () => ({ loadState: mocks.loadOneDriveState }),
}))
vi.mock('../store/useSyncStore', () => ({
  useSyncStore: (selector: (state: { loadState: typeof mocks.loadSyncState }) => unknown) =>
    selector({ loadState: mocks.loadSyncState }),
}))

import OneDriveCallback from './OneDriveCallback'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isWorkspaceRegistered.mockResolvedValue(false)
  mocks.settingsPathForCallback.mockResolvedValue('/settings?tab=workspaces#settings-sync')
})

describe('OneDriveCallback', () => {
  it('returns to Settings with a notice instead of exchanging for a deleted workspace', async () => {
    render(<OneDriveCallback />)

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
      '/settings?tab=workspaces#settings-sync',
      {
        replace: true,
        state: { notice: 'This workspace was deleted, so OneDrive was not connected.' },
      },
    ))
    expect(mocks.cancelPendingOneDriveAuth).toHaveBeenCalledOnce()
    expect(mocks.completeOneDriveAuth).not.toHaveBeenCalled()
    expect(mocks.setActiveProviderId).not.toHaveBeenCalled()
  })
})
