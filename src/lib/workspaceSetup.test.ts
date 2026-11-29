// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'

let storage: Storage

beforeEach(async () => {
  storage = await createStorage()
  vi.stubEnv('VITE_APP_IDENTITY', 'ait')
})

afterEach(() => {
  vi.unstubAllEnvs()
  closeStorage(storage)
})

const load = async () => {
  const runtime = await import('./workspaceRuntime')
  const setup = await import('./workspaceSetup')
  await runtime.useWorkspaceStore.getState().initialize()
  const { registry } = runtime.useWorkspaceStore.getState()
  const { workspaceIdForRole } = await import('./workspaceRegistry')
  return {
    ...runtime,
    ...setup,
    personalId: workspaceIdForRole(registry!, 'personal'),
    teamId: workspaceIdForRole(registry!, 'team'),
  }
}

it('binds Team to the shared folder with the account that signed in for Personal', async () => {
  vi.stubEnv('VITE_TEAM_ONEDRIVE_FOLDER', 'https://contoso-my.sharepoint.com/:f:/g/personal/team/rivolo')
  const { planOneDriveSetup, finishOneDriveSetup, oneDriveSetupConnections, getWorkspaceProviders, personalId, teamId } = await load()

  expect(await planOneDriveSetup()).toEqual({
    personalId,
    team: { id: teamId, folder: 'https://contoso-my.sharepoint.com/:f:/g/personal/team/rivolo' },
  })

  // As the redirect would leave it: the request saved, Personal signed in.
  window.sessionStorage.setItem('rivolo.workspace.onedrive-setup', JSON.stringify({ ...await planOneDriveSetup(), oauthState: 'hero-state' }))
  // The exchange gives Team its own copy of the sign-in, only for this sign-in.
  expect(await oneDriveSetupConnections(personalId, 'hero-state')).toEqual([teamId])
  expect(await oneDriveSetupConnections(personalId, 'other-state')).toEqual([])
  // Started from Team's screen, the sign-in runs in Team and Personal gets the copy.
  expect(await oneDriveSetupConnections(teamId, 'hero-state')).toEqual([personalId])
  const personal = getWorkspaceProviders(personalId)
  await personal.oneDriveState.updateOneDriveFilePath('/Rivolo')
  await personal.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice', accountEmail: 'alice@contoso.com', accountName: 'Alice' })
  await personal.sync.setActiveProviderId('onedrive')

  expect(await finishOneDriveSetup(personalId, 'hero-state', [teamId])).toBe(true)
  const team = getWorkspaceProviders(teamId)
  expect(await team.sync.getActiveProviderId()).toBe('onedrive')
  expect(await team.oneDriveState.getOneDriveState()).toMatchObject({
    connected: true,
    accountId: 'alice',
    accountEmail: 'alice@contoso.com',
    filePath: 'https://contoso-my.sharepoint.com/:f:/g/personal/team/rivolo',
  })
  expect((await personal.oneDriveState.getOneDriveState()).filePath).toBe('/Rivolo')
  // The request is used once.
  expect(await finishOneDriveSetup(personalId, 'hero-state')).toBe(false)
  expect(await planOneDriveSetup()).toBeNull()
})

it('sets up only Personal when the deployment names no Team folder', async () => {
  const { planOneDriveSetup, finishOneDriveSetup, getWorkspaceProviders, personalId, teamId } = await load()
  expect(await planOneDriveSetup()).toEqual({ personalId, team: null })

  window.sessionStorage.setItem('rivolo.workspace.onedrive-setup', JSON.stringify({ personalId, team: null, oauthState: 'hero-state' }))
  await getWorkspaceProviders(personalId).oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })
  expect(await finishOneDriveSetup(personalId, 'hero-state')).toBe(true)
  expect(await getWorkspaceProviders(teamId).sync.getActiveProviderId()).toBeNull()
})

it('ignores a cancelled setup when a later sign-in from Settings completes', async () => {
  vi.stubEnv('VITE_TEAM_ONEDRIVE_FOLDER', '/Team')
  const { planOneDriveSetup, finishOneDriveSetup, getWorkspaceProviders, personalId, teamId } = await load()
  // The hero sign-in was cancelled at Microsoft; its request is still stored.
  window.sessionStorage.setItem('rivolo.workspace.onedrive-setup', JSON.stringify({ ...await planOneDriveSetup(), oauthState: 'hero-state' }))
  await getWorkspaceProviders(personalId).oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })

  expect(await finishOneDriveSetup(personalId, 'settings-state')).toBe(false)
  expect(await getWorkspaceProviders(teamId).sync.getActiveProviderId()).toBeNull()
  expect(window.sessionStorage.getItem('rivolo.workspace.onedrive-setup')).toBeNull()
})

it('leaves Team alone when it signed in on its own while setup ran', async () => {
  vi.stubEnv('VITE_TEAM_ONEDRIVE_FOLDER', '/Team')
  const { planOneDriveSetup, finishOneDriveSetup, getWorkspaceProviders, personalId, teamId } = await load()
  window.sessionStorage.setItem('rivolo.workspace.onedrive-setup', JSON.stringify({ ...await planOneDriveSetup(), oauthState: 'hero-state' }))
  await getWorkspaceProviders(personalId).oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice' })

  // The server kept Team's own sign-in, so the exchange reports no copy for Team.
  expect(await finishOneDriveSetup(personalId, 'hero-state', [])).toBe(true)
  expect(await getWorkspaceProviders(teamId).sync.getActiveProviderId()).toBeNull()
  expect((await getWorkspaceProviders(teamId).oneDriveState.getOneDriveState()).accountId).toBeNull()
})

it('binds Personal with its own folder when the setup started from Team', async () => {
  vi.stubEnv('VITE_TEAM_ONEDRIVE_FOLDER', '/Team')
  const { planOneDriveSetup, finishOneDriveSetup, getWorkspaceProviders, personalId, teamId } = await load()
  window.sessionStorage.setItem('rivolo.workspace.onedrive-setup', JSON.stringify({ ...await planOneDriveSetup(), oauthState: 'team-state' }))
  const team = getWorkspaceProviders(teamId)
  await team.oneDriveState.updateOneDriveFilePath('/Team')
  await team.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice', accountEmail: 'alice@contoso.com' })
  await team.sync.setActiveProviderId('onedrive')

  expect(await finishOneDriveSetup(teamId, 'team-state', [personalId])).toBe(true)
  const personal = getWorkspaceProviders(personalId)
  expect(await personal.sync.getActiveProviderId()).toBe('onedrive')
  expect(await personal.oneDriveState.getOneDriveState()).toMatchObject({ connected: true, accountId: 'alice', filePath: '/Rivolo' })
})
