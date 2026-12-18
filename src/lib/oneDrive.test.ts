// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, reopenStorage, type Storage } from '../test/helpers/storage'
import { createGraphFixture } from '../test/oneDriveGraphFixture'
import { encodeNotebookDay } from './notebookDays'
import { readNotebookAuthors, writeNotebookAuthors } from './oneDriveBlame'

// The OneDrive notebook as the app runs it: sign-in, folder lookup, the daily
// engine, real SQLite and real IndexedDB snapshots. Only HTTP is simulated.
const id = '2026-10-01', previous = '2026-09-30'
const doc = (contentMd: string, dayId = id) => encodeNotebookDay({ dayId, humanTitle: 'Thursday', contentMd })

let storage: Storage
let graph: ReturnType<typeof createGraphFixture>
const sync = () => import('./sync')
const saveDay = (contentMd: string, dayId = id) => storage.repository.saveDay(dayId, contentMd, 'Thursday')
const local = async (dayId = id) => (await storage.repository.getDay(dayId))?.contentMd
const cloud = (dayId = id) => graph.texts.get(`file-${dayId}`)
const dirty = async () => (await (await sync()).getActiveProviderStatus()).localDirty
const restart = async () => { storage = await reopenStorage(storage) }

const connect = async (filePath = '/Rivolo') => {
  await storage.settings.setJsonSetting('sync.state', { activeProvider: 'onedrive' })
  await (await import('./oneDriveState')).updateOneDriveState({ connected: true, accountId: 'alice', accountName: 'Alice', filePath })
}
// A notebook both sides already agree on.
const synced = async (days: Record<string, string>) => {
  for (const [dayId, content] of Object.entries(days)) graph.addDay(dayId, content.startsWith('<!--') ? content : doc(content, dayId))
  await (await sync()).pullFromSync()
  graph.counters.commits.length = 0
  graph.counters.downloads.length = 0
  graph.fetch.mockClear()
}
const graphCalls = () => graph.fetch.mock.calls
  .filter(([url]) => String(url).startsWith('https://graph.microsoft.com'))
  .map(([url, init]) => `${init?.method ?? 'GET'} ${String(url).replace('https://graph.microsoft.com/v1.0', '')}`)
const probes = () => [...graph.items.values()].filter((item) => item.name.startsWith('.rivolo-condition-'))

beforeEach(async () => {
  storage = await createStorage()
  graph = createGraphFixture()
  vi.stubGlobal('fetch', graph.fetch)
  await connect()
})
afterEach(() => closeStorage(storage))

describe('uploading', () => {
  it('groups rejected uploads by operation and code and keeps the edits for retry', async () => {
    await synced({ [previous]: 'Yesterday', [id]: 'Before' })
    await saveDay('First edit', previous)
    await saveDay('Second edit')
    const request = graph.fetch.getMockImplementation()!
    graph.fetch.mockImplementation((url, init) => String(url).endsWith('/createUploadSession') && String(url).includes('/file-')
      ? Promise.resolve(Response.json({ error: { code: 'invalidRequest', message: 'private path' } }, { status: 400 }))
      : request(url, init))
    await expect((await sync()).pushToSync()).rejects.toMatchObject({
      message: '2 days: OneDrive could not start an upload (400, invalidRequest).',
    })
    expect(await dirty()).toBe(true)
    graph.fetch.mockImplementation(request)
    await expect((await sync()).pushToSync()).resolves.toEqual({ status: 'pushed' })
    expect(cloud(previous)).toContain('First edit')
    expect(cloud()).toContain('Second edit')
  })

  it.each([true, false])('checks content writes after a rejected personal session (conditions honored: %s)', async (honored) => {
    await synced({ [previous]: 'Yesterday', [id]: 'Before' })
    await saveDay('First edit', previous)
    await saveDay('Second edit')
    if (!honored) graph.ignoreConditions()
    const request = graph.fetch.getMockImplementation()!
    graph.fetch.mockImplementation((url, init) => String(url).endsWith('/createUploadSession')
      ? Promise.resolve(Response.json({ error: { code: 'invalidRequest' } }, { status: 400 }))
      : request(url, init))
    if (honored) {
      await expect((await sync()).pushToSync()).resolves.toEqual({ status: 'pushed' })
      expect(cloud(previous)).toContain('First edit')
      expect(cloud()).toContain('Second edit')
    } else {
      await expect((await sync()).pushToSync()).rejects.toThrow('did not verify conditional file writes')
      expect(graph.counters.commits).toEqual([])
      expect(await dirty()).toBe(true)
    }
    expect(graphCalls().filter(call => call.endsWith('/createUploadSession'))).toHaveLength(1)
    expect(probes()).toEqual([])
  })

  it('sends only the edited day, commits it conditionally, and keeps trailing blank lines', async () => {
    await synced({ [previous]: 'Yesterday', [id]: 'Before' })
    await saveDay('Caffè ☕\n\n\n')
    expect(await dirty()).toBe(true)
    expect(await (await sync()).pushToSync()).toMatchObject({ status: 'pushed' })
    expect(graph.counters.commits).toEqual([id])
    expect(graph.counters.downloads).toEqual([])
    const session = graph.fetch.mock.calls.find(([url]) => String(url).endsWith(`/file-${id}/createUploadSession`))!
    expect(JSON.parse(session[1]!.body as string).deferCommit).toBe(true)
    const commit = graph.fetch.mock.calls.find(([url, init]) => String(url).endsWith(`/file-${id}`) && init?.method === 'PUT')!
    expect(new Headers(commit[1]!.headers).get('If-Match')).toBe('v1')
    expect(await (await sync()).pullFromSync({ dayIds: [id] })).toEqual({ status: 'noop' })
    expect(await local()).toBe('Caffè ☕\n\n\n')
    expect(await dirty()).toBe(false)
  })

  it('creates the folder and its year and month on a first sync, and no file for a blank day', async () => {
    await (await import('./oneDriveState')).updateOneDriveFilePath('/Notes/Team')
    await storage.repository.ensureDay(id)
    expect(await (await sync()).pushToSync()).toEqual({ status: 'clean' })
    expect(graph.counters.commits).toEqual([])
    await saveDay('First note')
    await (await sync()).pushToSync()
    const path = (itemId?: string): string[] => {
      const item = [...graph.items.values()].find((candidate) => candidate.id === itemId)
      return item ? [...path(item.parentReference?.id), item.name] : []
    }
    expect(path(`file-${id}`)).toEqual(['root', 'Notes', 'Team', '2026', '10', `${id}.md`])
  })

  it.each(['business', 'documentLibrary'])('verifies conditional writes on a %s drive, removes the probe and merges a race', async (type) => {
    graph.setDriveType(type)
    await synced({ [id]: 'First' })
    await saveDay('First\nLocal')
    graph.afterBytes(async () => { graph.addDay(id, doc('First\nRemote'), 'v2') })
    await (await sync()).pushToSync()
    expect(cloud()).toContain('First\nRemote\nLocal')
    expect(probes()).toEqual([])
    const updates = graph.fetch.mock.calls.filter(([url, init]) => String(url).endsWith(`/file-${id}/content`) && init?.method === 'PUT')
    expect(updates.map(([, init]) => new Headers(init!.headers).get('If-Match'))).toEqual(['v1', 'v2'])
  })

  it('never uploads notes to a drive that ignores conditional requests', async () => {
    graph.setDriveType('business'); graph.ignoreConditions()
    await saveDay('Private local note')
    await expect((await sync()).pushToSync()).rejects.toThrow('did not verify conditional file writes')
    expect([...graph.texts.values()].some((text) => text.includes('Private local note'))).toBe(false)
    expect(probes()).toEqual([])
    expect(await local()).toBe('Private local note')
  })

  it.each(['If-Match', 'If-None-Match'] as const)('never uploads notes to a personal drive whose final commit ignores %s', async (header) => {
    graph.ignoreCommitCondition(header)
    await saveDay('Private local note')
    await expect((await sync()).pushToSync()).rejects.toThrow('did not verify conditional file writes')
    const sent = graph.fetch.mock.calls.filter(([url]) => String(url).startsWith('https://upload.test/'))
      .map(([, init]) => new TextDecoder().decode(init?.body as Uint8Array | undefined))
    expect(sent.join()).toContain('Rejected deferred commit')
    expect(sent.join()).not.toContain('Private local note')
    expect(graph.counters.commits).toEqual([])
    expect(probes()).toEqual([])
    expect(await local()).toBe('Private local note')
  })

  it.each([
    // Microsoft's documented upload reply has neither a folder nor a revision.
    ['a short reply', ({ id, name }: { id: string; name: string }) => ({ id, name, file: {} })],
    ['an empty reply', () => null],
  ])('removes the file of a personal drive that commits with the bytes, after %s', async (_, reply) => {
    graph.commitEarly(reply)
    await saveDay('Private local note')
    await expect((await sync()).pushToSync()).rejects.toThrow('did not verify conditional file writes')
    expect(probes()).toEqual([])
    const removed = graph.fetch.mock.calls.filter(([url, init]) => init?.method === 'DELETE' && String(url).startsWith('https://graph'))
    expect(removed.map(([, init]) => new Headers(init!.headers).get('If-Match'))).toEqual(['v1'])
    expect([...graph.texts.values()].some((text) => text.includes('Private local note'))).toBe(false)
    expect(graph.counters.commits).toEqual([])
    expect(await local()).toBe('Private local note')
  })

  it('deletes nothing when an early reply names a file other than the check’s own', async () => {
    await synced({ [previous]: 'History' })
    graph.commitEarly(() => ({ id: `file-${previous}`, name: `${previous}.md`, file: {} }))
    await saveDay('Private local note')
    await expect((await sync()).pushToSync()).rejects.toThrow('did not verify conditional file writes')
    expect(graphCalls().filter((call) => call.startsWith('DELETE'))).toEqual([])
    expect(cloud(previous)).toContain('History')
  })

  it('checks a personal drive once, at the final commit, and leaves nothing behind', async () => {
    await synced({ [id]: 'First' })
    await saveDay('Second')
    await (await sync()).pushToSync()
    const commits = graph.fetch.mock.calls.filter(([url, init]) => String(url).startsWith('https://graph') &&
      init?.method === 'PUT' && String(init.body).includes('sourceUrl') && String(init.body).includes('.rivolo-condition-'))
    expect(commits.map(([, init]) => [new Headers(init!.headers).get('If-None-Match'), new Headers(init!.headers).get('If-Match')]))
      .toEqual([['*', null], [null, 'v1']])
    expect(probes()).toEqual([])
    graph.fetch.mockClear()
    await saveDay('Third')
    await (await sync()).pushToSync()
    expect(graphCalls().filter((call) => call.includes('rivolo-condition'))).toEqual([])
    expect(graph.counters.commits).toEqual([id, id])
  })

  it('does not take a refusal before the final commit as proof', async () => {
    await saveDay('Private local note')
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/createUploadSession') ? new Response(null, { status: 412 }) : graph.fetch(input, init))
    await expect((await sync()).pushToSync()).rejects.toThrow('did not verify conditional file writes')
    expect(graph.counters.commits).toEqual([])
  })

  it('keeps typing done during an upload, then combines it without repeating remote lines', async () => {
    await synced({ [id]: 'First' })
    await saveDay('First\nAlice')
    graph.addDay(id, doc('First\nBob'), 'v2')
    graph.afterBytes(async () => { await saveDay('First\nAlice\nLater') })
    expect(await (await sync()).pushToSync()).toMatchObject({ status: 'pushed', attention: expect.any(String) })
    expect(await local()).toBe('First\nAlice\nLater')
    await (await sync()).pushToSync()
    expect(await local()).toBe('First\nBob\nAlice\nLater')
    expect(await dirty()).toBe(false)
  })

  it('finishes the other days when one fails, and after a restart retries only that day', async () => {
    await saveDay('Yesterday', previous)
    await saveDay('Today')
    graph.setFailure(previous)
    expect(await (await sync()).pushToSync()).toMatchObject({ status: 'pushed', attention: expect.any(String) })
    expect(graph.counters.commits).toEqual([id])
    graph.setFailure(null)
    await restart()
    expect(await dirty()).toBe(true)
    await (await sync()).pushToSync()
    expect(graph.counters.commits).toEqual([id, previous])
    expect(await dirty()).toBe(false)
  })

  it('does not repeat text after a restart when the reply to an upload was lost', async () => {
    await synced({ [id]: 'First' })
    await saveDay('First\nX')
    let drop = true
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await graph.fetch(input, init)
      if (drop && String(input).endsWith(`/file-${id}`) && init?.method === 'PUT') { drop = false; throw new TypeError('Failed to fetch') }
      return response
    })
    await expect((await sync()).pushToSync()).rejects.toThrow('Failed to fetch')
    expect(cloud()).toContain('First\nX')
    await restart()
    await saveDay('First\nX\nY')
    await (await sync()).pushToSync()
    expect(await local()).toBe('First\nX\nY')
  })

  it('stops before the commit when the folder changes while bytes upload', async () => {
    await synced({ [id]: 'Before' })
    await saveDay('Local edit')
    graph.afterBytes(async () => { await (await import('./oneDriveState')).updateOneDriveFilePath('/Other') })
    await expect((await sync()).pushToSync()).rejects.toThrow('account or notebook changed')
    expect(graph.counters.commits).toEqual([])
    expect(await local()).toBe('Local edit')
  })
})

describe('two people in one folder', () => {
  it('combines concurrent additions with their authors', async () => {
    await synced({ [previous]: 'History', [id]: await writeNotebookAuthors(doc('First'), new Map([[id, ['Bob']]])) })
    await saveDay('First\nAlice addition')
    graph.addDay(id, await writeNotebookAuthors(doc('First\nBob addition'), new Map([[id, ['Bob', 'Bob']]])), 'v2')
    expect(await (await sync()).pushToSync()).toMatchObject({ status: 'pushed', localUpdated: true })
    expect(await local()).toBe('First\nBob addition\nAlice addition')
    expect((await readNotebookAuthors(cloud()!)).get(id)).toEqual(['Bob', 'Bob', 'Alice'])
    expect(await local(previous)).toBe('History')
  })

  it('merges again when another writer wins before the final commit', async () => {
    await synced({ [id]: 'First' })
    await saveDay('First\nAlice')
    graph.afterBytes(async () => { graph.addDay(id, doc('First\nBob'), 'v2') })
    await (await sync()).pushToSync()
    expect(cloud()).toContain('First\nBob\nAlice')
    expect(graph.counters.commits).toEqual([id])
  })

  it('merges a day both devices created after their last full sync', async () => {
    await synced({ [previous]: 'History' })
    await saveDay('Alice, written offline')
    graph.addDay(id, doc('Bob, written meanwhile'))
    await (await sync()).pushToSync()
    expect(cloud()).toContain('Bob, written meanwhile\nAlice, written offline')
  })

  it.each(['pushToSync', 'pullFromSync'] as const)('keeps the cloud authors of text already on this device when the first %s finds no baseline', async (first) => {
    const bobs = await writeNotebookAuthors(doc('One\nTwo'), new Map([[id, ['Bob', 'Carol']]]))
    graph.addDay(id, bobs)
    await saveDay('One\nTwo')
    await (await sync())[first]()
    expect(cloud()).toBe(bobs)
    expect(graph.counters.commits).toEqual([])
    expect(await dirty()).toBe(false)
    await saveDay('One\nTwo\nThree')
    await (await sync()).pushToSync()
    expect((await readNotebookAuthors(cloud()!)).get(id)).toEqual(['Bob', 'Carol', 'Alice'])
  })

  it('keeps both copies of an unrelated first sync until someone chooses', async () => {
    graph.addDay(id, doc('Existing cloud note'))
    await saveDay('Independent local note')
    await expect((await sync()).pushToSync()).rejects.toThrow('without a shared baseline')
    await expect((await sync()).pullFromSync()).rejects.toThrow('without a shared baseline')
    expect(await local()).toBe('Independent local note')
    expect(cloud()).toContain('Existing cloud note')
    await (await sync()).pushToSync(true)
    expect(cloud()).toContain('Independent local note')
    expect(cloud()).not.toContain('Existing cloud note')
  })
})

describe('keeping this device’s copy', () => {
  const failedChoice = async () => {
    await synced({ [id]: 'First', [previous]: 'History' })
    await saveDay('This device')
    graph.addDay(id, doc('Other device'), 'v2')
    graph.setFailure(id)
    await expect((await sync()).pushToSync(true)).rejects.toThrow('500')
    graph.setFailure(null)
    await restart()
  }

  it('asks again after a failed upload and a restart, and never replaces either copy on its own', async () => {
    await failedChoice()
    for (const attempt of [
      async () => (await sync()).pushToSync(),
      async () => (await sync()).pullFromSync(),
      async () => (await sync()).pullFromSync({ dayIds: [id] }),
    ]) await expect(attempt()).rejects.toThrow('did not finish')
    graph.addDay(previous, doc('Unrelated edit', previous), 'v2')
    await (await sync()).pullFromSync({ dayIds: [previous], skipDirty: true })
    expect(await local(previous)).toBe('Unrelated edit')
    expect(await local()).toBe('This device')
    expect(cloud()).toContain('Other device')

    await (await sync()).pushToSync(true)
    expect(cloud()).toContain('This device')
    expect(cloud()).not.toContain('Other device')
    expect(await (await sync()).pushToSync()).toEqual({ status: 'clean' })
    await expect((await sync()).pullFromSync()).resolves.toMatchObject({ status: 'noop' })
  })

  it('lets the cloud copy be chosen instead', async () => {
    await failedChoice()
    await (await sync()).pullFromSync({ force: true })
    expect(await local()).toBe('Other device')
    await saveDay('Other device\nNext')
    await (await sync()).pushToSync()
    expect(cloud()).toContain('Other device\nNext')
  })

  it('stops when someone saves during the upload, because the choice did not cover that copy', async () => {
    await synced({ [id]: 'First' })
    await saveDay('This device')
    graph.afterBytes(async () => { graph.addDay(id, doc('Saved meanwhile'), 'v2') })
    await expect((await sync()).pushToSync(true)).rejects.toThrow('did not finish')
    expect(cloud()).toContain('Saved meanwhile')
    expect(await local()).toBe('This device')
    expect(graph.counters.commits).toEqual([])
  })

  it('finishes by itself when the cloud still holds only what this device had seen', async () => {
    await synced({ [id]: 'First' })
    await saveDay('This device')
    graph.setFailure(id)
    await expect((await sync()).pushToSync(true)).rejects.toThrow('500')
    graph.setFailure(null)
    await restart()
    await (await sync()).pushToSync()
    expect(cloud()).toContain('This device')
  })

  it('does not recreate or delete a day that changed in the cloud after the choice failed', async () => {
    await failedChoice()
    graph.items.delete(`/drives/drive/items/file-${id}`)
    await expect((await sync()).pushToSync()).rejects.toThrow('did not finish')
    expect(graph.counters.commits).toEqual([])
    graph.addDay(id, doc('Back again'), 'v3')
    await storage.repository.deleteDay(id)
    await expect((await sync()).pushToSync()).rejects.toThrow('did not finish')
    expect(cloud()).toContain('Back again')
  })

  it('recreates a clean day that disappeared', async () => {
    await synced({ [id]: 'Original' })
    graph.items.delete(`/drives/drive/items/file-${id}`)
    await (await sync()).pushToSync(true)
    expect(cloud()).toContain('Original')
    expect(await local()).toBe('Original')
  })
})

describe('downloading', () => {
  it('pulls only the named day and leaves other providers with unsent notes', async () => {
    await synced({ [previous]: 'History', [id]: 'Old' })
    graph.addDay(id, doc('Remote edit'), 'v2')
    expect(await (await sync()).pullFromSync({ dayIds: [id] })).toEqual({ status: 'pulled' })
    expect(graph.counters.downloads).toEqual([`file-${id}`])
    expect(await local(previous)).toBe('History')
    expect(await storage.settings.getJsonSetting('dropbox.state')).toMatchObject({ localDirty: true })
    expect(await storage.settings.getJsonSetting('google-drive.state')).toMatchObject({ localDirty: true })
  })

  it('reads every page of a month and skips files that are not notebook days', async () => {
    graph.setPageSize(2)
    const ids = Array.from({ length: 7 }, (_, i) => `2026-02-0${i + 1}`)
    for (const dayId of ids) graph.addDay(dayId, doc(`Note ${dayId}`, dayId))
    graph.items.set('/drives/drive/items/stray', { id: 'stray', name: '2026-02-30.md', eTag: 'v1', file: {}, parentReference: { driveId: 'drive', id: 'month-2026-02' } })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await (await sync()).pullFromSync()
    warn.mockRestore()
    expect((await storage.repository.listAllDays()).map(({ dayId }) => dayId).sort()).toEqual(ids)
    expect((await (await sync()).getActiveProviderStatus()).offlineReady).toBe(true)
  })

  it('waits for an open draft without holding back another day', async () => {
    await synced({ [id]: 'Before' })
    graph.addDay(id, doc('Remote'), 'v2')
    graph.addDay(previous, doc('Yesterday', previous))
    const unregister = (await import('./pendingEditorSaves')).registerPendingEditorSaves(() => [id])
    try {
      await (await sync()).pullFromSync()
      expect(await local()).toBe('Before')
      expect(await local(previous)).toBe('Yesterday')
      expect((await (await sync()).getActiveProviderStatus()).offlineReady).toBe(false)
    } finally { unregister() }
  })

  it('keeps one full-notebook backup through a forced download of many days', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `2026-09-${String(i + 1).padStart(2, '0')}`)
    await synced(Object.fromEntries(ids.map((dayId) => [dayId, 'Mine'])))
    for (const dayId of ids) graph.addDay(dayId, doc('Cloud', dayId), 'v2')
    await (await sync()).pullFromSync({ force: true })
    await restart()
    expect(await local(ids[0])).toBe('Cloud')
    const backups = await storage.importer.listRollbackBackups()
    expect(backups.some(({ dayCount }) => dayCount === 12)).toBe(true)
  })

  it('reports an unreadable file and recovers once it is gone', async () => {
    graph.addDay(id, 'A file someone dropped in the folder, with no day marker')
    await expect((await sync()).pullFromSync()).rejects.toThrow('valid day marker')
    graph.items.delete(`/drives/drive/items/file-${id}`)
    await expect((await sync()).pullFromSync()).resolves.toMatchObject({ status: 'noop' })
  })
})

describe('deleting', () => {
  it('sends an explicit deletion, but not over a day this device never downloaded', async () => {
    await synced({ [id]: 'Delete me' })
    await storage.repository.deleteDay(id)
    await (await sync()).pushToSync()
    expect(cloud()).toBeUndefined()

    graph.addDay(previous, doc('Bob wrote this', previous))
    await storage.repository.ensureDay(previous)
    await storage.repository.deleteDay(previous)
    await (await sync()).pushToSync().catch(() => undefined)
    expect(cloud(previous)).toContain('Bob wrote this')
  })

  it('applies a day deleted in OneDrive, but keeps a new local edit', async () => {
    await synced({ [id]: 'Gone', [previous]: 'Edited here' })
    graph.items.delete(`/drives/drive/items/file-${id}`)
    graph.items.delete(`/drives/drive/items/file-${previous}`)
    await saveDay('Edited here since', previous)
    await (await sync()).pullFromSync()
    expect(await storage.repository.getDay(id)).toBeNull()
    await (await sync()).pushToSync()
    expect(cloud(previous)).toContain('Edited here since')
  })

  it('treats neither a renamed day nor a missing folder as deleted notes', async () => {
    await synced({ [id]: 'Keep' })
    graph.items.get(`/drives/drive/items/file-${id}`)!.name = 'renamed.md'
    await expect((await sync()).pullFromSync()).rejects.toThrow('moved or renamed')
    graph.items.clear()
    await expect((await sync()).pullFromSync()).rejects.toThrow('notebook folder is missing')
    await (await sync()).pullFromSync({ dayIds: [id] }).catch(() => undefined)
    await saveDay('Keep, edited')
    await expect((await sync()).pushToSync()).rejects.toThrow()
    expect([...graph.items.values()].some((item) => item.name === 'Rivolo')).toBe(false)
    expect(await local()).toBe('Keep, edited')
  })
})

describe('sign-in and folder changes', () => {
  it('keeps unsent edits when the sign-in expires, and sends them after reconnecting', async () => {
    await synced({ [id]: 'First' })
    await restart()
    await saveDay('First\nOffline edit')
    graph.expireSignIn('')
    await expect((await sync()).pushToSync()).rejects.toThrow('OneDrive is not connected')
    expect(await (await sync()).getActiveProviderStatus()).toMatchObject({ connected: false, localDirty: true })
    graph.signIn('', 'alice', 'Alice')
    await connect()
    await (await sync()).pushToSync()
    expect(cloud()).toContain('Offline edit')
  })

  it('leaves OneDrive files and local notes alone when disconnecting', async () => {
    await synced({ [id]: 'First' })
    await (await sync()).disconnectProvider('onedrive')
    expect(cloud()).toContain('First')
    expect(await local()).toBe('First')
    expect(graphCalls()).toEqual([])
  })

  it('treats a newly chosen folder as a notebook that has received nothing', async () => {
    await synced({ [id]: 'First' })
    graph.addFolder('other', 'Other', 'root')
    await (await import('./oneDriveState')).updateOneDriveFilePath('/Other')
    expect(await dirty()).toBe(true)
    await (await sync()).pushToSync()
    expect([...graph.items.values()].filter((item) => item.name === '2026').map((item) => item.parentReference?.id)).toContain('other')
  })
})

describe('request budgets', () => {
  it('edits an existing day without looking up its year and month folders', async () => {
    await synced({ [id]: 'Before' })
    // The first upload also checks that the drive honours preconditions.
    await saveDay('During')
    await (await sync()).pushToSync()
    await saveDay('After')
    graph.fetch.mockClear()
    await (await sync()).pushToSync()
    expect(graphCalls()).toEqual([
      'GET /drives/drive/items/notebook:/2026/10/2026-10-01.md',
      'POST /drives/drive/items/file-2026-10-01/createUploadSession',
      'PUT /drives/drive/items/file-2026-10-01',
    ])
  })

  it('checks an unchanged three-year notebook by listing each folder once', async () => {
    const days: Record<string, string> = {}
    for (const year of ['2024', '2025', '2026']) for (let month = 1; month <= 12; month++) days[`${year}-${String(month).padStart(2, '0')}-01`] = 'Note'
    await synced(days)
    expect(await (await sync()).pullFromSync()).toEqual({ status: 'noop' })
    expect(graphCalls()).toHaveLength(1 + 1 + 3 + 36)
    expect(graph.counters.downloads).toEqual([])
  })
})
