// @vitest-environment node
import { IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDailyCloud, today, yesterday } from '../test/helpers/dailyCloud'
import { closeStorage, createStorage, reopenStorage, type Storage } from '../test/helpers/storage'
import { createGraphFixture } from '../test/oneDriveGraphFixture'
import { MAX_QUEUED_EVENTS, type DailyEvent, type NotebookTarget } from './dailySyncState'
import { encodeNotebookDay } from './notebookDays'

// Owns the announcements a device keeps in its database: which uploads and
// deletions queue one, that it survives a restart, and what it costs. Real
// SQLite and IndexedDB; only provider HTTP is simulated.
let storage: Storage
beforeEach(async () => { storage = await createStorage() })
afterEach(() => closeStorage(storage))

const sync = () => import('./sync')
const state = () => import('./dailySyncState')
// Counts saves of the notebook's whole database.
const countSaves = async () => {
  await storage.db.flushDatabaseSave()
  const put = vi.spyOn(IDBObjectStore.prototype as unknown as { put: (value: unknown, key: string) => void }, 'put')
  return () => put.mock.calls.filter(([, key]) => key === 'single-note-db').length
}
const save = (dayId: string, text: string) => storage.repository.saveDay(dayId, text, 'Notebook')

describe('OneDrive announcements', () => {
  const id = '2026-10-01'
  let graph: ReturnType<typeof createGraphFixture>
  const target = async () => (await import('./oneDriveState')).targetFromState(await (await import('./oneDriveState')).getOneDriveState())!
  const outbox = async () => (await (await state()).readDailyOutbox(await target())).map(({ event }) => event)
  const addDays = (ids: string[], text = 'Note', eTag?: string) => {
    for (const dayId of ids) graph.addDay(dayId, encodeNotebookDay({ dayId, humanTitle: 'Notebook', contentMd: text }), eTag)
  }
  const requests = () => graph.fetch.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('https://graph.microsoft.com'))
  const listings = () => requests().filter((url) => url.includes('/children')).length

  beforeEach(async () => {
    graph = createGraphFixture()
    vi.stubGlobal('fetch', graph.fetch)
    await storage.settings.setJsonSetting('sync.state', { activeProvider: 'onedrive' })
    await (await import('./oneDriveState')).updateOneDriveState({ connected: true, accountId: 'alice', accountName: 'Alice', filePath: '/Rivolo' })
  })

  it('saves the upload and its announcement together, and keeps it after a restart', async () => {
    addDays([id]); await (await sync()).pullFromSync()
    await save(id, 'Private text'); await (await sync()).pushToSync()
    await save(id, 'Private text again')
    const saves = await countSaves()
    await (await sync()).pushToSync()
    // One save remembers the upload before it starts, one records its result
    // and the announcement.
    expect(saves()).toBe(2)
    const expected = [{ type: 'day-changed', dayId: id, item: `/drives/drive/items/file-${id}`, revision: 'v3' }]
    expect(await outbox()).toEqual(expected)
    expect(JSON.stringify(await outbox())).not.toMatch(/Private|Alice|token/)

    storage = await reopenStorage(storage)
    expect(await outbox()).toEqual(expected)
    graph.fetch.mockClear()
    expect(await (await sync()).pushToSync()).toEqual({ status: 'clean' })
    expect(graph.counters.commits).toEqual([id, id])
  })

  it('announces a deletion, and one whose reply was lost', async () => {
    addDays([id, '2026-10-02']); await (await sync()).pullFromSync()
    await storage.repository.deleteDay(id); await (await sync()).pushToSync()
    expect(await outbox()).toMatchObject([{ type: 'day-changed', dayId: id, deleted: true }])

    await storage.repository.deleteDay('2026-10-02')
    const respond = graph.fetch.getMockImplementation()!
    graph.fetch.mockImplementation(async (input, init) => {
      const response = await respond(input, init)
      if (init?.method === 'DELETE' && String(input).endsWith('file-2026-10-02')) throw new TypeError('Lost reply')
      return response
    })
    await expect((await sync()).pushToSync()).rejects.toThrow('Lost reply')
    expect(await outbox()).toHaveLength(1)
    await (await sync()).pushToSync()
    expect(await outbox()).toMatchObject([{ dayId: id }, { dayId: '2026-10-02', deleted: true }])
  })

  it('says nothing about days it only downloaded', async () => {
    addDays([id]); await (await sync()).pullFromSync()
    addDays([id], 'From elsewhere', 'v2'); await (await sync()).pullFromSync({ dayIds: [id] })
    expect((await storage.repository.getDay(id))?.contentMd).toBe('From elsewhere')
    expect(await outbox()).toEqual([])
  })

  it('reads one announced day without listing the notebook, and leaves the others alone', async () => {
    addDays([id, '2026-10-02']); await (await sync()).pullFromSync()
    addDays([id, '2026-10-02'], 'Changed', 'v2')
    graph.fetch.mockClear()
    const saves = await countSaves()
    await (await sync()).pullFromSync({ dayIds: [id] })
    expect(requests()).toHaveLength(1)
    // The day with its checkpoint, and the other providers' unsynced marks.
    expect(saves()).toBe(2)
    expect((await storage.repository.getDay('2026-10-02'))?.contentMd).toBe('Note')
  })

  it('lists a month once for thirty announced days, and looks up one missing from the listing', async () => {
    const month = Array.from({ length: 30 }, (_, index) => `2026-09-${String(index + 1).padStart(2, '0')}`)
    addDays(month); await (await sync()).pullFromSync()
    addDays(month, 'Changed', 'v2')
    const removed = `/drives/drive/items/file-${month[0]}`
    graph.items.delete(removed)
    graph.fetch.mockClear()
    await (await sync()).pullFromSync({ dayIds: month })
    expect(listings()).toBe(3)
    // The folder, its three listings, then the missing day by path and by ID
    // and the folder again before its local copy is removed.
    expect(requests()).toHaveLength(4 + 3)
    expect(await storage.repository.getDay(month[0])).toBeNull()
    expect((await storage.repository.getDay(month[1]))?.contentMd).toBe('Changed')
  })

  it('looks up thirty announced days directly in a sparse three-year notebook', async () => {
    const days = [2024, 2025, 2026].flatMap((year) => Array.from({ length: 12 }, (_, month) => `${year}-${String(month + 1).padStart(2, '0')}-01`))
    addDays(days); await (await sync()).pullFromSync()
    addDays(days.slice(0, 30), 'Changed', 'v2')
    graph.fetch.mockClear()
    await (await sync()).pullFromSync({ dayIds: days.slice(0, 30) })
    expect(listings()).toBe(0)
    expect(requests()).toHaveLength(30)
  })
})

describe.each(['dropbox', 'google-drive'] as const)('%s announcements', (provider) => {
  it('announces uploads, a recovered upload and deletions', async () => {
    const cloud = createDailyCloud(provider)
    const fetch = vi.fn(cloud.fetch)
    vi.doMock('./dropboxAuth', () => ({ authorizedDropboxFetch: fetch }))
    vi.doMock('./googleDriveAuth', () => ({ authorizedGoogleDriveFetch: fetch }))
    await storage.settings.setJsonSetting('sync.state', { activeProvider: provider })
    await storage.settings.setJsonSetting(`${provider}.state`, {
      connected: true, accountId: 'alice', filePath: '/inbox.md', fileName: 'inbox.md', fileId: cloud.original.id, folderId: cloud.root.id,
    })
    await (await sync()).migrateActiveNotebook()
    const target = (provider === 'dropbox' ? await (await import('./dropbox')).getDropboxDailyTarget() : await (await import('./googleDrive')).getGoogleDriveDailyTarget())!
    const { readDailyOutbox, acknowledgeDailyEvent } = await state()
    const outbox = () => readDailyOutbox(target)
    expect((await outbox()).map(({ event }) => 'dayId' in event && event.dayId).sort()).toEqual([yesterday, today])
    for (const entry of await outbox()) await acknowledgeDailyEvent(target, entry)

    await save(today, 'First\n\nRecovered')
    cloud.loseReply()
    await (await sync()).pushToSync().catch(() => undefined)
    await (await sync()).pushToSync()
    await (await sync()).pullFromSync()
    expect(cloud.current(today)?.match(/Recovered/g)).toHaveLength(1)
    expect(await outbox()).toMatchObject([{ event: { type: 'day-changed', dayId: today } }])

    await storage.repository.deleteDay(today)
    await (await sync()).pushToSync()
    expect(await outbox()).toMatchObject([{ event: { dayId: today, deleted: true } }])
    vi.doUnmock('./dropboxAuth'); vi.doUnmock('./googleDriveAuth')
  })
})

describe('the queue', () => {
  const target: NotebookTarget = { provider: 'dropbox', folder: 'id:folder', account: 'alice', generation: 1 }
  const queue = async (event: DailyEvent, to = target) => {
    const { commitDailyCheckpoint, freshDailyState } = await state()
    await commitDailyCheckpoint(to, () => undefined, freshDailyState('2026-10-01'), event)
  }
  const change = (item: string, revision = 'r1'): DailyEvent => ({ type: 'day-changed', dayId: '2026-10-01', item, revision })

  it('keeps the newest revision per file, and one replaced while it was being sent', async () => {
    const { readDailyOutbox, acknowledgeDailyEvent } = await state()
    await queue(change('id:a'))
    const [sending] = await readDailyOutbox(target)
    await queue(change('id:a', 'r2'))
    await acknowledgeDailyEvent(target, sending)
    expect((await readDailyOutbox(target)).map(({ event }) => event.revision)).toEqual(['r2'])
  })

  it('replaces a long backlog with one request to check every day, per notebook', async () => {
    const { readDailyOutbox } = await state()
    const other = { ...target, folder: 'id:other' }
    await queue(change('id:a'), other)
    for (let index = 0; index <= MAX_QUEUED_EVENTS; index++) await queue(change(`id:${index}`))
    const [whole, ...rest] = await readDailyOutbox(target)
    expect(whole.event.type).toBe('inventory-invalidated')
    expect(rest).toEqual([])
    await queue(change('id:later'))
    const after = await readDailyOutbox(target)
    expect(after).toHaveLength(1)
    expect(after[0].event.revision).not.toBe(whole.event.revision)
    expect(await readDailyOutbox(other)).toHaveLength(1)
  })

  it('queues nothing when the notebook changed before the checkpoint', async () => {
    const { commitDailyCheckpoint, freshDailyState, readDailyOutbox } = await state()
    await expect(commitDailyCheckpoint(target, () => { throw new Error('Changed') }, freshDailyState('2026-10-01'), change('id:a'))).rejects.toThrow('Changed')
    expect(await readDailyOutbox(target)).toEqual([])
  })

  it('adds the queue to a database from before live updates', async () => {
    await save('2026-10-01', 'Existing note')
    await storage.db.runAtomicDatabaseMutation((db) => { db.exec('DROP TABLE onedrive_outbox') })
    storage = await reopenStorage(storage)
    await queue(change('id:a'))
    expect(await (await state()).readDailyOutbox(target)).toHaveLength(1)
    expect((await storage.repository.getDay('2026-10-01'))?.contentMd).toBe('Existing note')
  })
})
