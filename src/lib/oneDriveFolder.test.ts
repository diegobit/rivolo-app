// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'
import { createGraphFixture } from '../test/oneDriveGraphFixture'
import { LEGACY_WORKSPACE_ID as personalId } from './workspaceIds'

// Two workspaces with their own Microsoft sign-ins. A folder is one
// workspace's notebook however it was reached: path, link or another account.
const id = '2026-10-01'
const LINK = 'https://contoso-my.sharepoint.com/:f:/g/personal/alice/shared'
const address = (item: string) => `/drives/drive/items/${item}`

let storage: Storage
let graph: ReturnType<typeof createGraphFixture>
let workId: string
const runtime = () => import('./workspaceRuntime')
const use = async (workspaceId: string, account: string, filePath: string) => {
  const { getWorkspaceProviders } = await runtime()
  const providers = getWorkspaceProviders(workspaceId)
  graph.signIn(workspaceId === personalId ? '' : workspaceId, account)
  await providers.sync.setActiveProviderId('onedrive')
  await providers.oneDriveState.updateOneDriveState({ connected: true, accountId: account, accountName: account })
  await providers.oneDriveState.updateOneDriveFilePath(filePath)
  return providers
}
const note = async (workspaceId: string, text: string) =>
  (await runtime()).getWorkspaceStorage(workspaceId).days.saveDay(id, text, 'Thursday')
const writes = () => graph.fetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')
  .map(([url]) => String(url)).filter((url) => !url.startsWith('/api/'))

beforeEach(async () => {
  storage = await createStorage()
  graph = createGraphFixture()
  vi.stubGlobal('fetch', graph.fetch)
  const { useWorkspaceStore } = await runtime()
  await useWorkspaceStore.getState().initialize()
  workId = (await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })).id
  graph.addFolder('child', 'Project', 'notebook')
})
afterEach(() => closeStorage(storage))

describe('OneDrive folders in two workspaces', () => {
  it('syncs two folders of one account without mixing their notes', async () => {
    const personal = await use(personalId, 'alice', '/Rivolo')
    const work = await use(workId, 'alice', '/Work')
    await note(personalId, 'Personal note')
    await note(workId, 'Work note')
    await Promise.all([personal.sync.pushToSync(), work.sync.pushToSync()])
    const folders = [...graph.items.values()].filter((item) => item.name === '2026').map((item) => item.parentReference!.id)
    expect(new Set(folders).size).toBe(2)
    await personal.sync.pullFromSync()
    await work.sync.pullFromSync()
    const { getWorkspaceStorage } = await runtime()
    expect((await getWorkspaceStorage(personalId).days.getDay(id))?.contentMd).toBe('Personal note')
    expect((await getWorkspaceStorage(workId).days.getDay(id))?.contentMd).toBe('Work note')
  })

  it.each([
    ['the same folder', 'notebook'],
    ['a folder inside it', 'child'],
  ])('refuses a sharing link to %s from another account before any transfer', async (_, item) => {
    const personal = await use(personalId, 'alice', '/Rivolo')
    await personal.sync.pullFromSync()
    graph.share(LINK, address(item))
    const work = await use(workId, 'bob', LINK)
    // Bob cannot see what contains the folder; Alice's sign-in can.
    graph.deny('bob', address('root'))
    if (item === 'child') graph.deny('bob', address('notebook'))
    await note(workId, 'Work note')
    graph.fetch.mockClear()
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs with this OneDrive folder')
    await expect(work.sync.pullFromSync()).rejects.toThrow('Personal already syncs')
    expect(writes()).toEqual([])
    expect(await work.oneDriveState.getOneDriveState()).toMatchObject({
      folderId: null, targetMessage: expect.stringContaining('Personal already syncs'),
    })
  })

  it('refuses a folder that contains the other workspace’s, seen only from this account', async () => {
    graph.share(LINK, address('child'))
    graph.deny('bob', address('notebook'))
    const work = await use(workId, 'bob', LINK)
    await work.sync.pullFromSync()
    const personal = await use(personalId, 'alice', '/Rivolo')
    await expect(personal.sync.pullFromSync()).rejects.toThrow('Work already syncs')
    expect((await personal.oneDriveState.getOneDriveState()).folderId).toBeNull()
    await expect(work.sync.pullFromSync()).resolves.toMatchObject({ status: 'noop' })
  })

  it('gives one folder to only one of two workspaces opening it together', async () => {
    graph.share(LINK, address('notebook'))
    const personal = await use(personalId, 'alice', '/Rivolo')
    const work = await use(workId, 'bob', LINK)
    const results = await Promise.allSettled([personal.sync.pullFromSync(), work.sync.pullFromSync()])
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    const folders = await Promise.all([personal, work].map(async (providers) => (await providers.oneDriveState.getOneDriveState()).folderId))
    expect(folders.filter(Boolean)).toEqual([address('notebook')])
  })

  it('recognises one personal drive whose ID is spelled in another case', async () => {
    const { findNotebookTargetConflict, assertWorkspaceCanSync, getWorkspaceProviders } = await runtime()
    const personal = await use(personalId, 'alice', '/Rivolo')
    await personal.sync.pullFromSync()
    await use(workId, 'bob', LINK)
    expect(await findNotebookTargetConflict('onedrive', LINK, workId)).toBeNull()
    await getWorkspaceProviders(workId).oneDriveState.updateOneDriveState({ folderId: '/drives/DRIVE/items/NOTEBOOK' })
    await expect(assertWorkspaceCanSync(workId)).rejects.toThrow('Personal already syncs')
  })

  it('does not accept a folder while what contains it could not be checked', async () => {
    const work = await use(workId, 'alice', '/Rivolo/Project')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith(address('root')) ? new Response(null, { status: 500 }) : graph.fetch(input, init))
    await expect(work.sync.pullFromSync()).rejects.toThrow('500')
    expect((await work.oneDriveState.getOneDriveState()).folderId).toBeNull()
    vi.stubGlobal('fetch', graph.fetch)
    await work.sync.pullFromSync()
    expect(await work.oneDriveState.getOneDriveState()).toMatchObject({
      folderId: address('child'), folderAncestors: [address('notebook'), address('root')], targetMessage: null,
    })
  })

  it('leaves a single file untouched and explains that a folder is needed', async () => {
    graph.items.set(address('inbox'), { id: 'inbox', name: 'inbox.md', eTag: 'v1', file: {}, parentReference: { driveId: 'drive', id: 'root' } })
    graph.share(LINK, address('inbox'))
    const work = await use(workId, 'alice', LINK)
    await note(workId, 'Work note')
    graph.fetch.mockClear()
    await expect(work.sync.pushToSync()).rejects.toThrow('“inbox.md” is a single file')
    expect(writes()).toEqual([])
    const { validateOneDriveTarget } = await import('./oneDriveGraph')
    expect(() => validateOneDriveTarget('/Notes/inbox.md')).toThrow('not a single file')
  })

  it('syncs OneDrive beside a Dropbox workspace with the same path', async () => {
    const { getWorkspaceProviders } = await runtime()
    const personal = getWorkspaceProviders(personalId)
    await personal.dropboxState.updateDropboxState({ connected: true, accountId: 'alice', filePath: '/Rivolo' })
    await personal.sync.setActiveProviderId('dropbox')
    const work = await use(workId, 'alice', '/Rivolo')
    await note(workId, 'Work note')
    await expect(work.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
    expect((await personal.sync.getActiveProviderStatus()).targetName).toBe('/Rivolo')
  })

  it('stops an upload when its workspace is deleted, and keeps the other sign-in', async () => {
    const personal = await use(personalId, 'alice', '/Rivolo')
    const work = await use(workId, 'bob', '/Work')
    await note(personalId, 'Personal note')
    await note(workId, 'Never finished')
    let removing: Promise<unknown> = Promise.resolve()
    graph.afterBytes(async () => {
      removing = (await runtime()).useWorkspaceStore.getState().deleteWorkspace(workId)
      await Promise.resolve()
    })
    await expect(work.sync.pushToSync()).rejects.toThrow()
    await removing
    expect(graph.counters.commits).toEqual([])
    await expect(personal.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
    const cleared = graph.fetch.mock.calls.filter(([url]) => url === '/api/onedrive/disconnect')
    expect(cleared.map(([, init]) => new Headers(init?.headers).get('X-Rivolo-Connection'))).toEqual([workId])
  })
})
