// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotebookSyncView } from './settings/useNotebookSyncView'
import type { SyncProviderId } from '../lib/syncState'

const mocks = vi.hoisted(() => ({
  notebookView: null as NotebookSyncView | null,
  readView: vi.fn<() => Promise<NotebookSyncView>>(),
  refresh: vi.fn<() => Promise<void>>(),
  moveAgentAccessToDailyNotebook: vi.fn<() => Promise<void>>(),
  loadAgentAccess: vi.fn<() => Promise<void>>(),
  agentAccessView: {
    state: 'enabled' as const,
    mode: 'legacy' as const,
    profile: {
      id: 'profile-1',
      provider: 'dropbox' as SyncProviderId,
      targetPath: '/inbox.md',
      dailyFolderId: null as string | null,
      accountName: 'Diego',
      accountEmail: 'diego@example.com',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    message: null,
  },
  workspaceState: {
    status: 'ready' as const,
    view: 'workspace' as const,
    activeId: 'legacy',
    registry: {
      version: 1 as const,
      activeWorkspaceId: 'legacy',
      workspaces: [{ id: 'legacy', key: 'personal', name: 'Personal', createdAt: 1 }],
    },
  },
  settingsState: {
    loadSettings: vi.fn().mockResolvedValue(undefined),
    provider: 'gemini',
    providerSettings: {},
    llmSecrets: {},
    dismissedSetupNotices: [],
    dismissSetupNotice: vi.fn().mockResolvedValue(undefined),
    fontPreference: 'proportional',
    bodyFont: 'lato',
    monospaceFont: 'iawriter',
    titleFont: 'handlee',
    setFontPreference: vi.fn().mockResolvedValue(undefined),
    setBodyFont: vi.fn().mockResolvedValue(undefined),
    setMonospaceFont: vi.fn().mockResolvedValue(undefined),
    setTitleFont: vi.fn().mockResolvedValue(undefined),
  },
  syncState: {
    activeProvider: 'dropbox' as SyncProviderId | null,
    syncing: false,
    syncAttention: null,
    status: { connected: true, lastSyncAt: 1_700_000_000_000, daily: true, notebookChannel: 'id:dropbox-daily' },
    loadState: vi.fn().mockResolvedValue(undefined),
  },
  daysState: {
    days: [],
    loadTimeline: vi.fn().mockResolvedValue(undefined),
  },
  noopLoad: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../lib/agentAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/agentAccess')>()
  return {
    ...actual,
    moveAgentAccessToDailyNotebook: mocks.moveAgentAccessToDailyNotebook,
  }
})

vi.mock('../lib/workspaceRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/workspaceRuntime')>()
  return {
    ...actual,
    useWorkspaceStore: (selector: (state: typeof mocks.workspaceState) => unknown) =>
      selector(mocks.workspaceState),
    isActiveWorkspace: () => true,
    getWorkspaceProviders: () => ({
      sync: {
        getActiveProviderId: vi.fn(async () => mocks.notebookView?.activeProvider ?? null),
        getActiveProviderStatus: vi.fn(async () =>
          mocks.notebookView?.status ?? { connected: false, daily: false, localDirty: false },
        ),
      },
    }),
  }
})

vi.mock('../lib/workspaceAgentAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/workspaceAgentAccess')>()
  return {
    ...actual,
    loadWorkspaceAgentCandidates: vi.fn().mockResolvedValue([]),
  }
})

vi.mock('../store/useSettingsStore', () => ({
  useSettingsStore: (selector: (state: typeof mocks.settingsState) => unknown) =>
    selector(mocks.settingsState),
}))

vi.mock('../store/useSyncStore', () => ({
  useSyncStore: (selector: (state: typeof mocks.syncState) => unknown) =>
    selector(mocks.syncState),
}))

vi.mock('../store/useDropboxStore', () => ({
  useDropboxStore: (selector: (state: { loadState: typeof mocks.noopLoad }) => unknown) =>
    selector({ loadState: mocks.noopLoad }),
  updateDropboxTarget: vi.fn(),
}))

vi.mock('../store/useGoogleDriveStore', () => ({
  useGoogleDriveStore: (selector: (state: { loadState: typeof mocks.noopLoad }) => unknown) =>
    selector({ loadState: mocks.noopLoad }),
  updateGoogleDriveTarget: vi.fn(),
}))

vi.mock('../store/useOneDriveStore', () => ({
  useOneDriveStore: (selector: (state: { loadState: typeof mocks.noopLoad }) => unknown) =>
    selector({ loadState: mocks.noopLoad }),
  updateOneDriveTarget: vi.fn(),
}))

vi.mock('../store/useDaysStore', () => ({
  useDaysStore: (selector: (state: typeof mocks.daysState) => unknown) =>
    selector(mocks.daysState),
}))

vi.mock('./settings/useNotebookSyncView', () => ({
  NOTEBOOK_PROGRESS_EVENTS: [],
  readNotebookSyncView: () => mocks.readView(),
  useNotebookSyncView: () => ({ view: mocks.notebookView, refresh: mocks.refresh }),
}))

vi.mock('./settings/useAgentAccess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./settings/useAgentAccess')>()
  return {
    ...actual,
    useAgentAccess: () => ({
      view: mocks.agentAccessView,
      busy: false,
      statusKnown: true,
      setupFailure: null,
      load: mocks.loadAgentAccess,
      enable: vi.fn().mockResolvedValue(true),
      enableWorkspaces: vi.fn().mockResolvedValue(true),
      disable: vi.fn().mockResolvedValue(true),
      disableWorkspace: vi.fn().mockResolvedValue(true),
    }),
  }
})

vi.mock('./settings/useMcpOAuthPending', () => ({
  useMcpOAuthPending: () => ({
    view: { state: 'idle' },
    load: vi.fn(),
    continueNow: vi.fn(),
    continueAfterEnable: vi.fn(),
    cancel: vi.fn(),
  }),
}))

vi.mock('./settings/useOneDriveAvailable', () => ({
  useOneDriveAvailable: () => ({ signIn: true, agentAccess: false }),
}))

vi.mock('../hooks/useTabSyncState', () => ({
  useTabSyncState: () => ({ isPrimary: true }),
}))

vi.mock('../hooks/useDatabasePersistFailure', () => ({
  useDatabasePersistFailure: () => null,
}))

vi.mock('../lib/googleDriveAuth', () => ({
  prepareGoogleDriveAuth: vi.fn().mockResolvedValue(undefined),
}))

import Settings from './Settings'

const makeNotebookView = (
  activeProvider: SyncProviderId,
  overrides?: Partial<NotebookSyncView['status']>,
): NotebookSyncView => ({
  dropbox: {
    hasAuth: true,
    filePath: '/inbox.md',
    lastSyncAt: 1_700_000_000_000,
    lastRemoteRev: 'rev-1',
    localDirty: false,
    accountName: 'Diego',
    accountEmail: 'diego@example.com',
  },
  googleDrive: {
    connected: true,
    fileName: 'inbox.md',
    fileId: 'drive-file-1',
    lastSyncAt: 1_700_000_000_000,
    lastRemoteVersion: 'v1',
    localDirty: false,
    accountName: 'Diego',
    accountEmail: 'diego@example.com',
  },
  oneDrive: {
    hasAuth: true,
    filePath: '/Rivolo',
    folderId: 'od-drive:od-folder',
    accountId: 'od-account',
    lastSyncAt: 1_700_000_000_000,
    localDirty: false,
    accountName: 'Diego',
    accountEmail: 'diego@example.com',
    targetMessage: null,
  },
  activeProvider,
  status: {
    connected: true,
    daily: true,
    localDirty: false,
    offlineReady: true,
    targetName:
      activeProvider === 'onedrive'
        ? '/Rivolo'
        : activeProvider === 'dropbox'
          ? '/inbox.rivolo-daily'
          : '/rivolo/inbox.rivolo-daily',
    notebookChannel:
      activeProvider === 'onedrive'
        ? 'od-drive:od-folder'
        : activeProvider === 'dropbox'
          ? 'id:dropbox-daily'
          : 'drive-daily-folder',
    ...overrides,
  },
})

const renderSettings = () =>
  render(
    <MemoryRouter initialEntries={['/settings?tab=workspaces']}>
      <Settings />
    </MemoryRouter>,
  )

describe('Settings Move Agent access to daily sync', () => {
  beforeEach(() => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    mocks.refresh.mockReset().mockResolvedValue(undefined)
    mocks.moveAgentAccessToDailyNotebook.mockReset().mockResolvedValue(undefined)
    mocks.loadAgentAccess.mockReset().mockResolvedValue(undefined)
    mocks.agentAccessView = {
      state: 'enabled',
      mode: 'legacy',
      profile: {
        id: 'profile-1',
        provider: 'dropbox',
        targetPath: '/inbox.md',
        dailyFolderId: null,
        accountName: 'Diego',
        accountEmail: 'diego@example.com',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      message: null,
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('hides the button on an inactive Dropbox card when OneDrive is active', async () => {
    const view = makeNotebookView('onedrive')
    mocks.notebookView = view
    mocks.syncState.activeProvider = 'onedrive'
    mocks.readView.mockResolvedValue(view)

    renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /Dropbox/i }))

    expect(
      screen.queryByRole('button', { name: 'Move Agent access to daily sync' }),
    ).not.toBeInTheDocument()
  })

  it('hides the button on an inactive Google Drive card when Dropbox daily is active', async () => {
    mocks.agentAccessView.profile.provider = 'google-drive'
    const view = makeNotebookView('dropbox')
    mocks.notebookView = view
    mocks.syncState.activeProvider = 'dropbox'
    mocks.readView.mockResolvedValue(view)

    renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /Google Drive/i }))

    expect(
      screen.queryByRole('button', { name: 'Move Agent access to daily sync' }),
    ).not.toBeInTheDocument()
  })

  it('does not show false success if the active provider changes before the click runs', async () => {
    mocks.notebookView = makeNotebookView('dropbox')
    mocks.syncState.activeProvider = 'dropbox'
    // Between render and click, OneDrive became the active provider.
    mocks.readView.mockResolvedValue(makeNotebookView('onedrive'))

    renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /Dropbox/i }))
    await userEvent.click(screen.getByRole('button', { name: 'Move Agent access to daily sync' }))

    await waitFor(() => {
      expect(
        screen.getByText(
          'Agent access could not be updated because this provider is no longer active for daily sync.',
        ),
      ).toBeInTheDocument()
    })
    expect(screen.queryByText('Agent access now uses the daily notebook.')).not.toBeInTheDocument()
    expect(mocks.moveAgentAccessToDailyNotebook).not.toHaveBeenCalled()
    expect(mocks.refresh).toHaveBeenCalled()
  })

  it('moves Agent access and reports success when the active daily provider matches the grant', async () => {
    const view = makeNotebookView('dropbox')
    mocks.notebookView = view
    mocks.syncState.activeProvider = 'dropbox'
    mocks.readView.mockResolvedValue(view)

    renderSettings()
    await userEvent.click(screen.getByRole('button', { name: /Dropbox/i }))
    await userEvent.click(screen.getByRole('button', { name: 'Move Agent access to daily sync' }))

    await waitFor(() => {
      expect(screen.getByText('Agent access now uses the daily notebook.')).toBeInTheDocument()
    })
    expect(mocks.moveAgentAccessToDailyNotebook).toHaveBeenCalledWith({
      provider: 'dropbox',
      dailyFolderId: 'id:dropbox-daily',
      workspaceKey: 'personal',
    })
    expect(mocks.loadAgentAccess).toHaveBeenCalledOnce()
  })
})
