// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, reopenStorage, type Storage } from '../test/helpers/storage'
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
const openAs = async (workspaceId: string, account: string, filePath: string) => {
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
const ancestorsOf = async (providers: Awaited<ReturnType<typeof openAs>>, item: string) =>
  (await providers.oneDriveState.getOneDriveState()).folderAncestry[address(item)]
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
    const personal = await openAs(personalId, 'alice', '/Rivolo')
    const work = await openAs(workId, 'alice', '/Work')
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
    const personal = await openAs(personalId, 'alice', '/Rivolo')
    await personal.sync.pullFromSync()
    graph.share(LINK, address(item))
    const work = await openAs(workId, 'bob', LINK)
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
    const work = await openAs(workId, 'bob', LINK)
    await work.sync.pullFromSync()
    const personal = await openAs(personalId, 'alice', '/Rivolo')
    await expect(personal.sync.pullFromSync()).rejects.toThrow('Work already syncs')
    expect((await personal.oneDriveState.getOneDriveState()).folderId).toBeNull()
    await expect(work.sync.pullFromSync()).resolves.toMatchObject({ status: 'noop' })
  })

  // Work's folder moves while its ID, and so its stored target, stays the same.
  const move = (item: string, parent: string) => { graph.items.get(address(item))!.parentReference!.id = parent }
  const bothBound = async () => {
    graph.addFolder('work', 'Work', 'root')
    graph.share(LINK, address('work'))
    const personal = await openAs(personalId, 'alice', '/Rivolo')
    const work = await openAs(workId, 'bob', LINK)
    await personal.sync.pullFromSync()
    await work.sync.pullFromSync()
    // Only Alice can see what contains Bob's shared folder.
    for (const item of ['root', 'notebook', 'child']) graph.deny('bob', address(item))
    return { personal, work }
  }

  it.each(['the folder itself', 'a folder above it'])('refuses both workspaces once %s moves into the other’s, and frees them when it moves out', async (moved) => {
    graph.addFolder('above', 'Above', 'root')
    const { personal, work } = await bothBound()
    if (moved === 'a folder above it') move('work', 'above')
    const item = moved === 'the folder itself' ? 'work' : 'above'
    await note(workId, 'Work note')
    move(item, 'child')
    graph.fetch.mockClear()
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    await expect(personal.sync.pullFromSync()).rejects.toThrow('Work already syncs')
    expect(writes()).toEqual([])
    expect((await work.oneDriveState.getOneDriveState()).folderId).toBe(address('work'))

    move(item, 'root')
    await expect(work.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
    await expect(personal.sync.pullFromSync()).resolves.toMatchObject({ status: 'noop' })
  })

  it('lets the check before every sync notice that the folder moved out', async () => {
    const { work } = await bothBound()
    const { assertWorkspaceCanSync } = await runtime()
    move('work', 'notebook')
    await expect(work.sync.pullFromSync()).rejects.toThrow('Personal already syncs')
    await expect(assertWorkspaceCanSync(workId)).rejects.toThrow('Personal already syncs')
    move('work', 'root')
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 11_000)
    try { await expect(assertWorkspaceCanSync(workId)).resolves.toBeUndefined() } finally { clock.mockRestore() }
  })

  it('stops before the commit when the folder moves into the other’s during an upload', async () => {
    const { work } = await bothBound()
    await note(workId, 'Work note')
    let uploading = ''
    // The fixture calls this for a note's own bytes, never for a probe's.
    graph.afterBytes(async () => {
      uploading = new TextDecoder().decode(graph.fetch.mock.lastCall![1]!.body as Uint8Array)
      move('work', 'notebook')
    })
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    expect(uploading).toContain('Work note')
    expect(graph.counters.commits).toEqual([])
  })

  const saveDays = async (count: number) => {
    const { days } = (await runtime()).getWorkspaceStorage(workId)
    for (let day = 1; day <= count; day++) await days.saveDay(`2026-10-${String(day).padStart(2, '0')}`, 'Note', '')
  }

  it.each(['personal', 'business'])('stops a %s drive’s next note when the folder moves right after one was committed', async (type) => {
    graph.setDriveType(type)
    const { work } = await bothBound()
    await saveDays(3)
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await graph.fetch(input, init)
      if (graph.counters.commits.length === 1) move('work', 'notebook')
      return response
    })
    await work.sync.pushToSync()
    expect(graph.counters.commits).toHaveLength(1)
  })

  it('stops before deleting a day when the folder moves into the other’s during the pass', async () => {
    const { work } = await bothBound()
    await note(workId, 'Work note')
    await work.sync.pushToSync()
    await (await runtime()).getWorkspaceStorage(workId).days.deleteDay(id)
    graph.fetch.mockClear()
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await graph.fetch(input, init)
      // The cloud copy is read just before it is deleted.
      if (String(input).startsWith('https://download.test/')) move('work', 'notebook')
      return response
    })
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    expect(writes()).toEqual([])
    expect(graph.texts.get(`file-${id}`)).toContain('Work note')
  })

  it('checks where the folders are once for every note it commits, and not for its test files', async () => {
    const { work } = await bothBound()
    await saveDays(12)
    graph.fetch.mockClear()
    await work.sync.pushToSync()
    expect(graph.counters.commits).toHaveLength(12)
    const steps = graph.fetch.mock.calls.flatMap(([url, init]) => {
      if (String(url).endsWith(address('notebook')) && !init?.method) return ['check']
      return init?.method === 'PUT' && String(init.body).includes('sourceUrl') && !String(init.body).includes('.rivolo-condition-') ? ['commit'] : []
    })
    // Each check reads the folder once for each of the two accounts: one check
    // as the pass starts, then one right before every commit.
    expect(steps).toEqual(['check', 'check', ...Array.from({ length: 12 }, () => ['check', 'check', 'commit']).flat()])
  })

  it('keeps a known overlap while only part of the path is visible, until an account sees all of it', async () => {
    const { personal, work } = await bothBound()
    await note(workId, 'Work note')
    // Alice sees Rivolo › Project › Work. Bob sees only that Project holds Work.
    move('work', 'child')
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    await personal.oneDriveAuth.disconnectOneDriveAuth()
    graph.fetch.mockClear()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 11_000)
    try {
      await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
      // Bob's partial view was really read again, and did not replace Alice's.
      expect(graph.fetch.mock.calls.some(([url]) => String(url).endsWith(address('child')))).toBe(true)
      expect(await ancestorsOf(work, 'work')).toEqual(['child', 'notebook', 'root'].map(address))
      // Moved out, but nobody signed in can tell.
      move('work', 'root')
      clock.mockImplementation(() => now + 22_000)
      await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
      expect(writes()).toEqual([])
      await openAs(personalId, 'alice', '/Rivolo')
      clock.mockImplementation(() => now + 33_000)
      await expect(work.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
      expect(await ancestorsOf(work, 'work')).toEqual([address('root')])
    } finally { clock.mockRestore() }
  })

  it('still refuses a nested folder after a restart, once only the refused account can look', async () => {
    const other = `${LINK}-again`
    graph.addFolder('inner', 'Inner', 'child')
    graph.share(LINK, address('inner'))
    graph.share(other, address('inner'))
    // Bob sees that Project holds Inner, but not that Rivolo holds Project.
    for (const item of ['root', 'notebook', 'child']) graph.deny('bob', address(item))
    const before = await openAs(personalId, 'alice', '/Rivolo')
    await before.sync.pullFromSync()
    await expect((await openAs(workId, 'bob', LINK)).sync.pullFromSync()).rejects.toThrow('Personal already syncs')

    storage = await reopenStorage(storage)
    const { getWorkspaceProviders, useWorkspaceStore } = await runtime()
    await useWorkspaceStore.getState().initialize()
    const work = getWorkspaceProviders(workId)
    await getWorkspaceProviders(personalId).oneDriveAuth.disconnectOneDriveAuth()
    await note(workId, 'Work note')
    graph.fetch.mockClear()
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    await work.oneDriveState.updateOneDriveFilePath(other)
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    expect(writes()).toEqual([])
    const { folderId, folderAncestry } = await work.oneDriveState.getOneDriveState()
    expect(folderId).toBeNull()
    expect(folderAncestry).toEqual({ [address('inner')]: ['child', 'notebook', 'root'].map(address) })

    move('inner', 'root')
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    await openAs(personalId, 'alice', '/Rivolo')
    await expect(work.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
    expect(await ancestorsOf(work, 'inner')).toEqual([address('root')])
  })

  it.each(['its account could not be read', 'it was disconnected'])('keeps a known overlap when a workspace signs in again after %s', async (reason) => {
    const { personal, work } = await bothBound()
    move('work', 'child')
    await expect(work.sync.pullFromSync()).rejects.toThrow('Personal already syncs')
    await personal.oneDriveAuth.disconnectOneDriveAuth()
    const unreadable = reason === 'its account could not be read'
    if (!unreadable) await work.oneDrive.oneDriveProvider.disconnect()
    graph.chooseAccount('bob')
    vi.stubGlobal('sessionStorage', window.sessionStorage)
    const { targetGeneration } = await work.oneDriveState.getOneDriveState()
    sessionStorage.setItem('onedrive.oauth', JSON.stringify({
      state: 'expected', codeVerifier: 'verifier', createdAt: Date.now(), workspaceId: workId, targetGeneration,
    }))
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      unreadable && String(input).includes('/me?') ? new Response(null, { status: 503 }) : graph.fetch(input, init))
    expect(await work.oneDriveAuth.completeOneDriveAuth(reason, 'expected')).toBe(unreadable ? null : 'bob')
    vi.stubGlobal('fetch', graph.fetch)
    expect(await work.oneDriveState.getOneDriveState()).toMatchObject({ connected: true, folderId: null })

    await note(workId, 'Work note')
    graph.fetch.mockClear()
    await expect(work.sync.pushToSync()).rejects.toThrow('Personal already syncs')
    expect(writes()).toEqual([])
    move('work', 'root')
    await openAs(personalId, 'alice', '/Rivolo')
    await expect(work.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
  })

  it('does not save again when a check finds every folder where it was', async () => {
    const { work } = await bothBound()
    const saved = vi.fn()
    Object.assign(window, { dispatchEvent: saved })
    move('work', 'child')
    await work.oneDriveFolder.recheckOneDriveFolder()
    expect(saved).toHaveBeenCalledOnce()
    await work.oneDriveFolder.recheckOneDriveFolder()
    expect(saved).toHaveBeenCalledOnce()
  })

  it('keeps syncing when the other workspace’s sign-in has expired', async () => {
    const { personal, work } = await bothBound()
    // The credential and cached token are gone, but nothing has noticed yet.
    await personal.oneDriveAuth.disconnectOneDriveAuth()
    await note(workId, 'Work note')
    await expect(work.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
    expect((await personal.oneDriveState.getOneDriveState()).connected).toBe(false)
  })

  it('gives one folder to only one of two workspaces opening it together', async () => {
    graph.share(LINK, address('notebook'))
    const personal = await openAs(personalId, 'alice', '/Rivolo')
    const work = await openAs(workId, 'bob', LINK)
    const results = await Promise.allSettled([personal.sync.pullFromSync(), work.sync.pullFromSync()])
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    const folders = await Promise.all([personal, work].map(async (providers) => (await providers.oneDriveState.getOneDriveState()).folderId))
    expect(folders.filter(Boolean)).toEqual([address('notebook')])
  })

  it('recognises one personal drive whose ID is spelled in another case', async () => {
    const { findNotebookTargetConflict, assertWorkspaceCanSync, getWorkspaceProviders } = await runtime()
    const personal = await openAs(personalId, 'alice', '/Rivolo')
    await personal.sync.pullFromSync()
    await openAs(workId, 'bob', LINK)
    expect(await findNotebookTargetConflict('onedrive', LINK, workId)).toBeNull()
    await getWorkspaceProviders(workId).oneDriveState.updateOneDriveState({ folderId: '/drives/DRIVE/items/NOTEBOOK' })
    await expect(assertWorkspaceCanSync(workId)).rejects.toThrow('Personal already syncs')
  })

  it('does not accept a folder while what contains it could not be checked', async () => {
    const work = await openAs(workId, 'alice', '/Rivolo/Project')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith(address('root')) ? new Response(null, { status: 500 }) : graph.fetch(input, init))
    await expect(work.sync.pullFromSync()).rejects.toThrow('500')
    expect((await work.oneDriveState.getOneDriveState()).folderId).toBeNull()
    vi.stubGlobal('fetch', graph.fetch)
    await work.sync.pullFromSync()
    expect(await work.oneDriveState.getOneDriveState()).toMatchObject({
      folderId: address('child'), targetMessage: null,
    })
    expect(await ancestorsOf(work, 'child')).toEqual([address('notebook'), address('root')])
  })

  it('leaves a single file untouched and explains that a folder is needed', async () => {
    graph.items.set(address('inbox'), { id: 'inbox', name: 'inbox.md', eTag: 'v1', file: {}, parentReference: { driveId: 'drive', id: 'root' } })
    graph.share(LINK, address('inbox'))
    const work = await openAs(workId, 'alice', LINK)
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
    const work = await openAs(workId, 'alice', '/Rivolo')
    await note(workId, 'Work note')
    await expect(work.sync.pushToSync()).resolves.toMatchObject({ status: 'pushed' })
    expect((await personal.sync.getActiveProviderStatus()).targetName).toBe('/Rivolo')
  })

  it('stops an upload when its workspace is deleted, and keeps the other sign-in', async () => {
    const personal = await openAs(personalId, 'alice', '/Rivolo')
    const work = await openAs(workId, 'bob', '/Work')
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
