import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccessProfile } from './agentAccess'
import {
  claimAgentAccessWorkspace,
  loadWorkspaceAgentCandidates,
  prepareWorkspaceDeleteAgentAccess,
  profileMatchesCandidate,
  resolveLegacyProfileWorkspaceKey,
  retireAgentAccessWorkspaceMarker,
  storedAgentAccessWorkspaceMarker,
  workspaceHasActiveAgentAccess,
  workspaceSyncSettingsUrl,
  type WorkspaceAgentCandidate,
} from './workspaceAgentAccess'
import type { WorkspaceRegistry } from './workspaceRegistry'

const workspaceProviders = vi.hoisted(() => ({
  getWorkspaceProviders: vi.fn(),
}))

vi.mock('./workspaceProviders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./workspaceProviders')>()
  return {
    ...actual,
    getWorkspaceProviders: workspaceProviders.getWorkspaceProviders,
  }
})

const profile: AgentAccessProfile = {
  profileId: '00000000-0000-4000-8000-000000000001',
  provider: 'dropbox',
  providerAccountId: 'dbid:p',
  providerEmail: 'person@example.test',
  providerName: 'Person',
  target: { path: '/Personal/inbox.md' },
  timeZone: 'Europe/Rome',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  revokedAt: null,
}

const candidate = (
  overrides: Partial<WorkspaceAgentCandidate> = {},
): WorkspaceAgentCandidate => ({
  workspaceId: 'legacy',
  workspaceKey: 'personal',
  label: 'Personal',
  color: 'blue',
  icon: 'book',
  displayOrder: 0,
  provider: 'dropbox',
  connected: true,
  accountId: 'dbid:p',
  accountLabel: 'person@example.test',
  targetLabel: '/Personal/inbox.md',
  daily: false,
  dailyFolderId: null,
  offlineReady: true,
  localDirty: false,
  enableTarget: { provider: 'dropbox', path: '/Personal/inbox.md' },
  ready: true,
  notReadyReason: null,
  ...overrides,
})

const registryWithPersonalAndStudio: WorkspaceRegistry = {
  version: 2,
  workspaces: [
    {
      id: 'legacy',
      key: 'personal',
      name: 'Personal',
      color: 'blue',
      icon: 'book',
      createdAt: 0,
    },
    {
      id: 'studio-id',
      key: 'studio',
      name: 'Studio',
      color: 'purple',
      icon: 'compass',
      createdAt: 1,
    },
  ],
}

afterEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
})

describe('workspace Agent access markers', () => {
  it('claims ownership and restores the previous marker when enabling fails', () => {
    window.localStorage.setItem('rivolo.agent-access-workspace', 'personal')
    const restore = claimAgentAccessWorkspace('studio')
    expect(storedAgentAccessWorkspaceMarker()).toBe('studio')
    restore()
    expect(storedAgentAccessWorkspaceMarker()).toBe('personal')

    const retireRestore = claimAgentAccessWorkspace('studio')
    retireAgentAccessWorkspaceMarker()
    expect(storedAgentAccessWorkspaceMarker()).toBeNull()
    retireRestore()
    expect(storedAgentAccessWorkspaceMarker()).toBe('personal')
  })

  it('resolves a legacy profile by its target or by the stored marker', () => {
    const personal = candidate()
    const studio = candidate({
      workspaceId: 'studio-id',
      workspaceKey: 'studio',
      label: 'Studio',
      color: 'purple',
      icon: 'compass',
      displayOrder: 1,
      targetLabel: '/Studio/inbox.md',
      enableTarget: { provider: 'dropbox', path: '/Studio/inbox.md' },
    })

    expect(resolveLegacyProfileWorkspaceKey(profile, [personal, studio], null)).toBe(
      'personal',
    )
    expect(
      resolveLegacyProfileWorkspaceKey(
        { ...profile, target: { path: '/moved.md' } },
        [personal, studio],
        'studio-id',
      ),
    ).toBe('studio')
    expect(
      resolveLegacyProfileWorkspaceKey(
        { ...profile, target: { path: '/moved.md' } },
        [personal, studio],
        null,
      ),
    ).toBe('ambiguous')
  })

  it('recognizes active connection members and ambiguous legacy ownership', () => {
    expect(
      workspaceHasActiveAgentAccess(
        {
          state: 'enabled',
          mode: 'connection',
          connectionId: 'conn-1',
          profile,
          members: [
            {
              workspaceKey: 'studio',
              workspaceLabel: 'Studio',
              displayOrder: 0,
              profile,
            },
          ],
          message: null,
        },
        'studio',
      ),
    ).toBe(true)
    expect(
      workspaceHasActiveAgentAccess(
        {
          state: 'enabled',
          mode: 'connection',
          connectionId: 'conn-1',
          profile,
          members: [
            {
              workspaceKey: 'personal',
              workspaceLabel: 'Personal',
              displayOrder: 0,
              profile,
            },
          ],
          message: null,
        },
        'studio',
      ),
    ).toBe(false)
    expect(
      workspaceHasActiveAgentAccess(
        { state: 'enabled', mode: 'profile', profile, message: null },
        'studio',
        'ambiguous',
      ),
    ).toBe(true)
  })

  it('builds the workspace sync settings link from the workspace key', () => {
    expect(workspaceSyncSettingsUrl('studio')).toBe(
      '/settings?tab=workspaces&workspace=studio#settings-sync',
    )
  })
})

describe('loadWorkspaceAgentCandidates', () => {
  it('reads each workspace provider state and enforces the Dropbox target', async () => {
    workspaceProviders.getWorkspaceProviders.mockImplementation((workspaceId: string) =>
      workspaceId === 'legacy'
        ? {
            sync: {
              getActiveProviderId: vi.fn(async () => 'dropbox'),
              getActiveProviderStatus: vi.fn(async () => ({
                connected: false,
                lastSyncAt: null,
                localDirty: false,
                offlineReady: false,
              })),
            },
            dropboxState: {
              getDropboxState: vi.fn(async () => ({
                connected: true,
                filePath: '/Personal/inbox.md',
                accountId: 'dbid:p',
                accountEmail: 'person@example.test',
                accountName: 'Person',
                lastSyncAt: null,
                localDirty: false,
              })),
            },
          }
        : {
            sync: {
              getActiveProviderId: vi.fn(async () => null),
              getActiveProviderStatus: vi.fn(),
            },
          })

    const candidates = await loadWorkspaceAgentCandidates(registryWithPersonalAndStudio)

    expect(candidates.map((entry) => entry.workspaceKey)).toEqual(['personal', 'studio'])
    expect(candidates[0]).toMatchObject({
      workspaceId: 'legacy',
      workspaceKey: 'personal',
      label: 'Personal',
      color: 'blue',
      icon: 'book',
      displayOrder: 0,
      provider: 'dropbox',
      connected: true,
      accountLabel: 'Person · person@example.test',
      targetLabel: '/Personal/inbox.md',
      ready: true,
      notReadyReason: null,
    })
    expect(candidates[0].enableTarget).toEqual({
      provider: 'dropbox',
      path: '/Personal/inbox.md',
    })
    expect(candidates[1]).toMatchObject({
      workspaceId: 'studio-id',
      workspaceKey: 'studio',
      label: 'Studio',
      color: 'purple',
      icon: 'compass',
      displayOrder: 1,
      provider: null,
      ready: false,
      notReadyReason: 'Connect cloud sync before including Studio.',
    })
  })

  // A OneDrive notebook offered too early gives an agent no folder, or one the
  // deployment's MCP Worker cannot read.
  it('offers a OneDrive notebook only with a prepared folder, where the deployment allows it', async () => {
    const folderId = '/drives/ABC/items/ABC!1'
    const load = async (state: object, offered: boolean | null) => {
      workspaceProviders.getWorkspaceProviders.mockReturnValue({
        sync: { getActiveProviderId: async () => 'onedrive', getActiveProviderStatus: async () => ({ offlineReady: true, localDirty: false, daily: true }) },
        oneDriveState: { getOneDriveState: async () => ({
          connected: true, filePath: '/Rivolo', folderId, accountId: 'ms-1', accountEmail: null, accountName: 'Ari', ...state,
        }) },
      })
      return (await loadWorkspaceAgentCandidates({ ...registryWithPersonalAndStudio, workspaces: registryWithPersonalAndStudio.workspaces.slice(0, 1) }, offered))[0]
    }
    const ready = await load({}, true)
    expect(ready).toMatchObject({ ready: true, notReadyReason: null, enableTarget: { provider: 'onedrive', folder: folderId, accountId: 'ms-1' }, accountLabel: 'Ari' })
    expect(await load({ folderId: null }, true)).toMatchObject({ ready: false, enableTarget: null, notReadyReason: expect.stringContaining('Sync OneDrive once') })
    expect(await load({ accountId: null }, true)).toMatchObject({ ready: false, enableTarget: null })
    expect(await load({ connected: false }, true)).toMatchObject({ ready: false, enableTarget: null, notReadyReason: expect.stringContaining('Reconnect OneDrive') })
    expect(await load({}, null)).toMatchObject({ ready: false, notReadyReason: expect.stringContaining('Checking') })

    // Turning new access off does not disown a notebook agents already use.
    const closed = await load({}, false)
    expect(closed).toMatchObject({ ready: false, notReadyReason: expect.stringContaining('not available') })
    const granted: AgentAccessProfile = { ...profile, provider: 'onedrive', providerAccountId: 'ms-1', target: { folder: '/drives/abc/items/ABC!1', folderName: 'Rivolo' } }
    expect(profileMatchesCandidate(granted, closed)).toBe(true)
    expect(profileMatchesCandidate({ ...granted, providerAccountId: 'ms-2' }, ready)).toBe(false)
    expect(profileMatchesCandidate({ ...granted, target: { folder: '/drives/abc/items/ABC!2', folderName: 'Rivolo' } }, ready)).toBe(false)
  })
})


describe('prepareWorkspaceDeleteAgentAccess', () => {
  const connectionView = {
    state: 'enabled' as const,
    mode: 'connection' as const,
    connectionId: 'conn-1',
    profile,
    members: [{
      workspaceKey: 'studio',
      workspaceLabel: 'Studio',
      displayOrder: 0,
      profile,
    }],
    message: null,
  }
  const base = {
    workspaceKey: 'studio',
    workspaceName: 'Studio',
    workspaceCount: 2,
    resolvedLegacyWorkspaceKey: null,
    online: true,
    refresh: vi.fn(async () => connectionView),
    disable: vi.fn(async () => true),
    disableWorkspace: vi.fn(async () => true),
  }

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('refreshes a loading status once before deleting', async () => {
    const disableWorkspace = vi.fn(async () => true)
    const refresh = vi.fn(async () => connectionView)
    await prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: { state: 'loading', profile: null, connectionId: null, members: [], message: null },
      refresh,
      disableWorkspace,
    })
    expect(refresh).toHaveBeenCalledOnce()
    expect(disableWorkspace).toHaveBeenCalledWith('studio', 'Studio')
  })

  it('blocks deletion when offline or a failed refresh still leaves status unknown', async () => {
    const disableWorkspace = vi.fn(async () => true)
    const failed = {
      state: 'error' as const,
      profile: null,
      connectionId: null,
      members: [],
      message: 'Check failed.',
    }
    const refresh = vi.fn(async () => failed)
    await expect(prepareWorkspaceDeleteAgentAccess({
      ...base,
      online: false,
      view: failed,
      refresh,
      disableWorkspace,
    })).rejects.toThrow('Connect to the internet')
    expect(refresh).toHaveBeenCalledOnce()
    expect(disableWorkspace).not.toHaveBeenCalled()

    const cachedDisabled = await prepareWorkspaceDeleteAgentAccess({
      ...base,
      online: false,
      view: { state: 'disabled', profile: null, connectionId: null, members: [], message: null },
      refresh: vi.fn(async () => ({
        state: 'disabled' as const,
        profile: null,
        connectionId: null,
        members: [],
        message: 'Go online to refresh Agent access.',
      })),
      disableWorkspace,
    }).catch((error: unknown) => error)
    expect(cachedDisabled).toBeInstanceOf(Error)
    expect((cachedDisabled as Error).message).toContain('Connect to the internet')

    const refreshSecond = vi.fn(async () => failed)
    await expect(prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: { state: 'error', profile: null, connectionId: null, members: [], message: 'Nope.' },
      refresh: refreshSecond,
      disableWorkspace,
    })).rejects.toThrow('Agent access could not be verified')
    expect(refreshSecond).toHaveBeenCalledOnce()
    expect(disableWorkspace).not.toHaveBeenCalled()
  })

  it('refreshes even when the cached view is disabled to catch cross-tab enables', async () => {
    const disableWorkspace = vi.fn(async () => true)
    const refresh = vi.fn(async () => connectionView)
    await prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: { state: 'disabled', profile: null, connectionId: null, members: [], message: null },
      refresh,
      disableWorkspace,
    })
    expect(refresh).toHaveBeenCalledOnce()
    expect(disableWorkspace).toHaveBeenCalledWith('studio', 'Studio')
  })

  it('blocks deletion while legacy profile ownership is unresolved', async () => {
    const legacyView = {
      state: 'enabled' as const,
      mode: 'profile' as const,
      profile,
      message: null,
    }
    const refreshLegacy = vi.fn(async () => legacyView)
    const disable = vi.fn(async () => true)
    await expect(prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: legacyView,
      refresh: refreshLegacy,
      resolvedLegacyWorkspaceKey: null,
      disable,
    })).rejects.toThrow('still being checked')
    await expect(prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: legacyView,
      refresh: refreshLegacy,
      resolvedLegacyWorkspaceKey: 'ambiguous',
      disable,
    })).rejects.toThrow('ownership is ambiguous')
    expect(disable).not.toHaveBeenCalled()

    await prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: legacyView,
      refresh: refreshLegacy,
      resolvedLegacyWorkspaceKey: 'personal',
      disable,
    })
    expect(disable).not.toHaveBeenCalled()

    await prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: legacyView,
      refresh: refreshLegacy,
      resolvedLegacyWorkspaceKey: 'studio',
      disable,
    })
    expect(disable).toHaveBeenCalledOnce()
  })

  it('recomputes legacy ownership from the refreshed profile when another tab switches workspaces', async () => {
    const personalProfile: AgentAccessProfile = {
      ...profile,
      profileId: 'prof-personal',
      target: { path: '/Personal/inbox.md' },
    }
    const studioProfile: AgentAccessProfile = {
      ...profile,
      profileId: 'prof-studio',
      target: { path: '/Studio/inbox.md' },
    }
    const disable = vi.fn(async () => true)
    const resolveLegacyWorkspaceKey = vi.fn((refreshedProfile: AgentAccessProfile) =>
      refreshedProfile.profileId === 'prof-studio' ? 'studio' : 'personal',
    )

    await prepareWorkspaceDeleteAgentAccess({
      ...base,
      view: { state: 'enabled', mode: 'profile', profile: personalProfile, message: null },
      resolvedLegacyWorkspaceKey: 'personal',
      resolveLegacyWorkspaceKey,
      refresh: vi.fn(async () => ({
        state: 'enabled' as const,
        mode: 'profile' as const,
        profile: studioProfile,
        message: null,
      })),
      disable,
    })

    expect(resolveLegacyWorkspaceKey).toHaveBeenCalledWith(studioProfile)
    expect(disable).toHaveBeenCalledOnce()
  })
})
