// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'
import type { RivoloDatabase } from './sqliteRuntime'

let legacy: Storage
const opened: RivoloDatabase[] = []

beforeEach(async () => {
  legacy = await createStorage()
})

afterEach(() => {
  opened.splice(0).forEach((database) => database.close())
  closeStorage(legacy)
})

const openWorkspace = async (workspaceId: string) => {
  const { getWorkspaceProviders } = await import('./workspaceProviders')
  const { getWorkspaceSyncStorage } = await import('./workspaceSyncStorage')
  opened.push(await getWorkspaceSyncStorage(workspaceId).database.getDatabase())
  return getWorkspaceProviders(workspaceId)
}

// Failure: a provider binding or the active provider chosen for one notebook
// is read, synced or overwritten by another workspace's notebook.
it('keeps provider state and the active provider in each workspace database', async () => {
  const { LEGACY_WORKSPACE_ID } = await import('./workspaceIds')
  const personal = await openWorkspace('personal-test')
  const team = await openWorkspace('team-test')
  const original = await openWorkspace(LEGACY_WORKSPACE_ID)

  await team.oneDriveState.updateOneDriveState({ connected: true, accountId: 'work', folderId: '/drives/team/items/notebook' })
  await team.dropboxState.updateDropboxFilePath('/Team/inbox.md')
  await team.googleDriveState.updateGoogleDriveState({ connected: true, accountId: 'team-drive' })
  await team.sync.setActiveProviderId('onedrive')
  await personal.sync.setActiveProviderId('dropbox')

  expect(await team.sync.getActiveProviderId()).toBe('onedrive')
  expect(await personal.sync.getActiveProviderId()).toBe('dropbox')
  expect(await original.sync.getActiveProviderId()).toBeNull()
  for (const other of [personal, original]) {
    expect(await other.oneDriveState.getOneDriveState()).toMatchObject({ connected: false, accountId: null, folderId: null })
    expect((await other.dropboxState.getDropboxState()).filePath).toBeNull()
    expect(await other.googleDriveState.getGoogleDriveState()).toMatchObject({ connected: false, accountId: null })
  }
  expect((await team.sync.getActiveProviderStatus())).toMatchObject({ connected: true })
  expect((await personal.sync.getActiveProviderStatus())).toMatchObject({ connected: false })

  // The original notebook keeps using the module exports, so its queues and
  // relays are the same instances existing callers already import.
  expect(original.sync).toBe(await import('./sync'))
  expect(original.oneDriveState).toBe(await import('./oneDriveState'))
  expect(await openWorkspace('team-test')).toBe(team)
})

// Failure: a OneDrive sign-in started from one workspace connects another
// workspace's notebook when the redirect returns.
it('completes a OneDrive sign-in into the workspace that started it', async () => {
  const { getPendingAuthWorkspaceId, getWorkspaceProviders } = await import('./workspaceProviders')
  const { LEGACY_WORKSPACE_ID } = await import('./workspaceIds')
  const team = await openWorkspace('team-test')
  const original = await openWorkspace(LEGACY_WORKSPACE_ID)
  const assign = vi.fn()
  vi.stubGlobal('sessionStorage', window.sessionStorage)
  Object.assign(window, { location: { origin: 'https://rivolo.test', search: '', assign } })
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = String(input)
    if (url === '/api/onedrive/config') return Response.json({ clientId: 'client' })
    if (url === '/api/onedrive/exchange') return Response.json({ accessToken: 'access', expiresAt: Date.now() + 3600_000 })
    if (url.startsWith('https://graph.microsoft.com/v1.0/me')) {
      return Response.json({ id: 'work-account', displayName: 'Team member', mail: 'member@example.com', userPrincipalName: 'member@example.com' })
    }
    throw new Error(`Unexpected request ${url}`)
  }))

  expect(getPendingAuthWorkspaceId('onedrive')).toBe(LEGACY_WORKSPACE_ID)
  await team.oneDriveAuth.startOneDriveAuth()
  const state = new URL(assign.mock.calls[0][0] as string).searchParams.get('state')
  expect(getPendingAuthWorkspaceId('onedrive')).toBe('team-test')

  await getWorkspaceProviders(getPendingAuthWorkspaceId('onedrive')).oneDriveAuth.completeOneDriveAuth('code', state)

  expect(await team.oneDriveState.getOneDriveState()).toMatchObject({ connected: true, accountId: 'work-account', accountName: 'Team member' })
  expect(await original.oneDriveState.getOneDriveState()).toMatchObject({ connected: false, accountId: null })
})
