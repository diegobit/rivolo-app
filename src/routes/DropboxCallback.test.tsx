import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  completeDropboxAuth: vi.fn(),
  setActiveProviderId: vi.fn(),
  cancelPendingDropboxAuth: vi.fn(),
  settingsPathForCallback: vi.fn(async () => '/settings?tab=workspaces#settings-sync'),
  isWorkspaceRegistered: vi.fn(async () => false),
  loadDropboxState: vi.fn(),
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
    dropboxAuth: { completeDropboxAuth: mocks.completeDropboxAuth },
    sync: { setActiveProviderId: mocks.setActiveProviderId },
  }),
  isActiveWorkspace: () => false,
  settingsPathForCallback: mocks.settingsPathForCallback,
}))
vi.mock('../lib/workspaceRegistry', () => ({
  isWorkspaceRegistered: mocks.isWorkspaceRegistered,
}))
vi.mock('../lib/dropboxAuth', () => ({
  cancelPendingDropboxAuth: mocks.cancelPendingDropboxAuth,
}))
vi.mock('../store/useDropboxStore', () => ({
  useDropboxStore: () => ({ loadState: mocks.loadDropboxState }),
}))
vi.mock('../store/useSyncStore', () => ({
  useSyncStore: (selector: (state: { loadState: typeof mocks.loadSyncState }) => unknown) =>
    selector({ loadState: mocks.loadSyncState }),
}))

import DropboxCallback from './DropboxCallback'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isWorkspaceRegistered.mockResolvedValue(false)
  mocks.settingsPathForCallback.mockResolvedValue('/settings?tab=workspaces#settings-sync')
})

describe('DropboxCallback', () => {
  it('returns to Settings with a notice instead of exchanging for a deleted workspace', async () => {
    render(<DropboxCallback />)

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
      '/settings?tab=workspaces#settings-sync',
      {
        replace: true,
        state: { notice: 'This workspace was deleted, so Dropbox was not connected.' },
      },
    ))
    expect(mocks.cancelPendingDropboxAuth).toHaveBeenCalledOnce()
    expect(mocks.completeDropboxAuth).not.toHaveBeenCalled()
    expect(mocks.setActiveProviderId).not.toHaveBeenCalled()
  })
})
