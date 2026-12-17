// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, reopenStorage, type Storage } from '../test/helpers/storage'
import { createDailyCloud, day, today, yesterday } from '../test/helpers/dailyCloud'

vi.mock('./dropboxAuth', () => ({ authorizedDropboxFetch: (url: string, init?: RequestInit) => fetch(url, init) }))
vi.mock('./googleDriveAuth', () => ({ authorizedGoogleDriveFetch: (url: string, init?: RequestInit) => fetch(url, init) }))

// Dropbox or Drive with its requests recorded.
const makeCloud = (provider: 'dropbox' | 'google-drive') => {
  const cloud = createDailyCloud(provider)
  return { ...cloud, fetch: vi.fn(cloud.fetch) }
}

let storage: Storage
beforeEach(async () => { storage = await createStorage() })
afterEach(() => closeStorage(storage))

// Provider HTTP adapters and the real SQLite repository own migration,
// competing writes, lost replies, incremental writes, and reconnect recovery.
describe.each(['dropbox', 'google-drive'] as const)('%s daily sync', (provider) => {
  it('migrates safely, preserves the original, reconciles old and concurrent writers, and removes a single day', async () => {
    const cloud = makeCloud(provider)
    vi.stubGlobal('fetch', cloud.fetch)
    await storage.settings.setJsonSetting('sync.state', { activeProvider: provider })
    await storage.settings.setJsonSetting(`${provider}.state`, {
      connected: true, accountId: 'alice', accountName: 'Alice',
      filePath: '/inbox.md', fileName: 'inbox.md', fileId: cloud.original.id, folderId: cloud.root.id,
    })
    let sync = await import('./sync')
    await sync.migrateActiveNotebook()
    expect(await sync.getActiveProviderStatus()).toMatchObject({ daily: true, localDirty: false })
    // Migration writes through the daily sync transaction and must share the
    // repository's date row IDs before the first local save.
    expect(await storage.db.queryAll('SELECT rowid, day_id FROM days_fts ORDER BY rowid')).toEqual([
      { rowid: 20261117, day_id: yesterday },
      { rowid: 20261118, day_id: today },
    ])
    expect(cloud.current(today)).toContain('First')
    expect(cloud.current(yesterday)).toContain('History')
    expect(cloud.original.revisions).toHaveLength(1)

    await storage.repository.saveDay(today, 'First\n\nMine', 'Notebook')
    expect((await storage.repository.searchDays('Mine')).map(({ day }) => day.dayId)).toEqual([today])
    cloud.updates.length = 0
    cloud.race()
    await sync.pushToSync()
    expect(cloud.current(today)).toContain('Other device')
    expect(cloud.current(today)).toContain('Mine')
    expect(cloud.updates.every((name) => name === `${today}.md`)).toBe(true)

    await storage.repository.saveDay(today, 'Other device\n\nFirst\n\nMine\n\nAfter retry', 'Notebook')
    cloud.loseReply()
    if (provider === 'dropbox') await expect(sync.pushToSync()).rejects.toThrow('Lost upload reply')
    else await sync.pushToSync()
    storage = await reopenStorage(storage)
    sync = await import('./sync')
    await sync.pushToSync()
    expect(cloud.current(today)?.match(/After retry/g)).toHaveLength(1)

    cloud.changeOriginal(`${day(today, 'First\n\nFrom an older client')}\n\n${day(yesterday, 'History')}`)
    await sync.pullFromSync()
    expect((await storage.repository.getDay(today))?.contentMd).toContain('From an older client')
    expect(cloud.current(today)).toContain('From an older client')
    expect(cloud.current(today)).toContain('After retry')

    // Hosted tools address the same daily target and preserve the legacy file.
    const { createHostedDailyNotes } = await import('../../mcp/hostedDailyNotes')
    const folder = (await sync.getActiveProviderStatus()).notebookChannel!
    const hosted = createHostedDailyNotes(provider, folder, cloud.fetch)
    const targeted = await hosted.loadNotes({ dateFrom: yesterday, dateTo: yesterday })
    expect(targeted.days.map((note) => note.dayId)).toEqual([yesterday])
    expect(targeted.days[0].updatedAt).toBeGreaterThan(0)
    expect(targeted.days[0].updatedAt).toBe(cloud.modifiedAt(yesterday))
    await hosted.add({ day_id: yesterday, content_md: 'From Agent access', operation_id: 'fixture-operation' })
    expect(cloud.current(yesterday)).toContain('From Agent access')
    expect(cloud.original.revisions.at(-1)?.text).not.toContain('From Agent access')

    await storage.repository.deleteDay(today)
    await sync.pushToSync()
    expect(cloud.current(today)).toBeUndefined()
    expect(cloud.current(yesterday)).toContain('History')

    const lateDay = '2026-11-20'
    cloud.changeOriginal([day(today, 'First'), day(yesterday, 'History\n\nAn edit from the old client'), day(lateDay, 'Synced from the old client after cutover')].join('\n\n'))
    closeStorage(storage)
    storage = await createStorage()
    await storage.settings.setJsonSetting('sync.state', { activeProvider: provider })
    await storage.settings.setJsonSetting(`${provider}.state`, {
      connected: true, accountId: 'alice', accountName: 'Alice',
      filePath: '/inbox.md', fileName: 'inbox.md', fileId: cloud.original.id, folderId: cloud.root.id,
    })
    vi.stubGlobal('fetch', cloud.fetch)
    await storage.repository.saveDay(lateDay, 'Synced from the old client after cutover', 'Notebook')
    await storage.repository.saveDay(yesterday, 'History\n\nAn edit from the old client', 'Notebook')
    await (await import('./sync')).migrateActiveNotebook()
    expect((await storage.repository.getDay(today))?.contentMd).toBeUndefined()
    expect((await storage.repository.getDay(yesterday))?.contentMd).toContain('From Agent access')
    expect((await storage.repository.getDay(yesterday))?.contentMd).toContain('An edit from the old client')
    expect(cloud.current(yesterday)).toContain('An edit from the old client')
    expect(cloud.current(today)).toBeUndefined()
    expect(cloud.current(lateDay)).toContain('Synced from the old client after cutover')
    expect((await storage.repository.getDay(lateDay))?.contentMd).toContain('Synced from the old client after cutover')
  })

  it('applies a day deleted by an old client unless this device changed it since', async () => {
    const cloud = makeCloud(provider)
    vi.stubGlobal('fetch', cloud.fetch)
    await storage.settings.setJsonSetting('sync.state', { activeProvider: provider })
    await storage.settings.setJsonSetting(`${provider}.state`, {
      connected: true, accountId: 'alice', accountName: 'Alice',
      filePath: '/inbox.md', fileName: 'inbox.md', fileId: cloud.original.id, folderId: cloud.root.id,
    })
    const sync = await import('./sync')
    await sync.migrateActiveNotebook()
    await storage.repository.saveDay(today, 'First\n\nEdited after the upgrade', 'Notebook')
    await sync.pushToSync()

    // The old client removes both days from the original file.
    cloud.changeOriginal(day('2026-11-10', 'Unrelated'))
    await sync.pullFromSync()
    expect(await storage.repository.getDay(yesterday)).toBeNull()
    expect(cloud.current(yesterday)).toBeUndefined()
    expect((await storage.repository.getDay(today))?.contentMd).toContain('Edited after the upgrade')
    expect(cloud.current(today)).toContain('Edited after the upgrade')
  })
})

it('preserves both Drive copies and local days when the inventory is ambiguous', async () => {
  const cloud = makeCloud('google-drive')
  vi.stubGlobal('fetch', cloud.fetch)
  await storage.settings.setJsonSetting('sync.state', { activeProvider: 'google-drive' })
  await storage.settings.setJsonSetting('google-drive.state', {
    connected: true, accountId: 'alice', fileName: 'inbox.md', fileId: cloud.original.id, folderId: cloud.root.id,
  })
  const sync = await import('./sync')
  await sync.migrateActiveNotebook()
  cloud.duplicate(today, day(today, 'Other device copy'))
  await expect(sync.pullFromSync()).rejects.toThrow('more than one file')
  expect(cloud.copies(today)).toHaveLength(2)
  expect(cloud.copies(today)[1]).toContain('Other device copy')
  expect((await storage.repository.getDay(today))?.contentMd).toContain('First')

  cloud.incomplete()
  await expect(sync.pullFromSync()).rejects.toThrow('incomplete listing')
  expect((await storage.repository.getDay(yesterday))?.contentMd).toBe('History')
})

const startDrive = async (cloud: ReturnType<typeof makeCloud>) => {
  vi.stubGlobal('fetch', cloud.fetch)
  await storage.settings.setJsonSetting('sync.state', { activeProvider: 'google-drive' })
  await storage.settings.setJsonSetting('google-drive.state', {
    connected: true, accountId: 'alice', fileName: 'inbox.md', fileId: cloud.original.id, folderId: cloud.root.id,
  })
  return import('./sync')
}

// Routed Drive and the actual pending journal own recovery for commits whose
// HTTP reply or search result is missing. No retry can allocate another ID.
it('reuses folder and day IDs after lost create replies while search is stale', async () => {
  const cloud = makeCloud('google-drive')
  let sync = await startDrive(cloud)
  cloud.loseFolder()
  cloud.lag(true)
  await expect(sync.migrateActiveNotebook()).rejects.toThrow('Lost folder reply')

  storage = await reopenStorage(storage)
  sync = await import('./sync')
  cloud.lag(true)
  await sync.migrateActiveNotebook()
  expect(cloud.folders()).toBe(1)
  expect(cloud.copies(today)).toHaveLength(1)

  const next = '2026-11-19'
  await storage.repository.saveDay(next, 'Only once', 'Notebook')
  cloud.loseReply()
  cloud.lag(true, true)
  await expect(sync.pushToSync()).rejects.toThrow('Lost upload reply')
  storage = await reopenStorage(storage)
  sync = await import('./sync')
  // Both lookup routes are stale. A replay of the reserved ID gets 409.
  await expect(sync.pushToSync()).rejects.toThrow('reserved file')
  expect(cloud.copies(next)).toHaveLength(1)
  cloud.lag(true)
  await sync.pushToSync()
  expect(cloud.copies(next)).toHaveLength(1)
  expect(cloud.current(next)).toContain('Only once')
})

// The browser owns recognition of an applied pending upload. A failed
// request must not cause old remote revisions to be treated as conflicts.
it('keeps a later cloud deletion of text when the pending upload never landed', async () => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  await storage.repository.saveDay(today, 'First\n\nMine', 'Notebook')
  cloud.rejectWrite()
  await expect(sync.pushToSync()).rejects.toThrow('never reached Drive')
  cloud.reviseDay(today, day(today, 'First\n\nCall Bob'))
  cloud.reviseDay(today, day(today, 'First\n\nDone'))
  await sync.pushToSync()
  expect(cloud.current(today)).toContain('Done')
  expect(cloud.current(today)).toContain('Mine')
  expect(cloud.current(today)).not.toContain('Call Bob')
})

// The hosted writer owns repairs after its own append already took effect.
it('merges a concurrent Drive edit before acknowledging a single hosted append', async () => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  const { createHostedDailyNotes } = await import('../../mcp/hostedDailyNotes')
  const hosted = createHostedDailyNotes('google-drive', (await sync.getActiveProviderStatus()).notebookChannel!, cloud.fetch)
  cloud.race()
  await hosted.add({ day_id: today, content_md: 'Agent entry', operation_id: 'hosted-race' })
  expect(cloud.current(today)).toContain('Other device')
  expect(cloud.current(today)?.match(/Agent entry/g)).toHaveLength(1)
})

// A Drive trash race is recoverable and remains visible across auto retry.
it('restores a concurrently edited Drive day and keeps the deletion warning', async () => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  await storage.repository.deleteDay(today)
  cloud.raceDelete()
  await expect(sync.pushToSync()).rejects.toThrow('restored for review')
  expect(cloud.current(today)).toContain('Arrived during trash')
  await expect(sync.pushToSync()).rejects.toThrow('restored for review')
  expect(cloud.current(today)).toContain('Arrived during trash')
})

it('repairs a browser Drive upload even if the head has moved again', async () => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  await storage.repository.saveDay(today, 'First\n\nMine', 'Notebook')
  cloud.race()
  cloud.advanceHead()
  await sync.pushToSync()
  const text = cloud.current(today)
  expect(text).toContain('Other device')
  expect(text).toContain('Follow-up')
  expect(text?.match(/Mine/g)).toHaveLength(1)
  expect((await storage.repository.getDay(today))?.contentMd).toContain('Follow-up')
})

it('confirms an already completed Drive deletion after a lost reply', async () => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  await storage.repository.deleteDay(today)
  cloud.loseTrash()
  await expect(sync.pushToSync()).rejects.toThrow('could not verify deletion')
  expect(cloud.current(today)).toBeUndefined()
  await sync.pushToSync()
  expect(await sync.getActiveProviderStatus()).toMatchObject({ localDirty: false })
})

it('retires a trashed Drive reservation for a folder or day', async () => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  cloud.loseFolder()
  cloud.lag(true)
  await expect(sync.migrateActiveNotebook()).rejects.toThrow('Lost folder reply')
  cloud.trashFolders()
  cloud.lag(true)
  await sync.migrateActiveNotebook()

  const next = '2026-11-19'
  await storage.repository.saveDay(next, 'Keep this edit', 'Notebook')
  cloud.loseReply()
  cloud.lag(true, true)
  await expect(sync.pushToSync()).rejects.toThrow('Lost upload reply')
  cloud.trashDay(next)
  cloud.lag(true)
  await sync.pushToSync()
  expect(cloud.copies(next)).toHaveLength(1)
  expect(cloud.current(next)).toContain('Keep this edit')
})

it('replays a confirmed browser race after restart without replaying unrelated revisions', async () => {
  const cloud = makeCloud('google-drive')
  let sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  await storage.repository.saveDay(today, 'First\n\nMine', 'Notebook')
  cloud.race()
  cloud.rejectRetention()
  await expect(sync.pushToSync()).rejects.toThrow('could not retain')

  cloud.reviseDay(today, day(today, 'First\n\nMine\n\nFollow-up'))
  storage = await reopenStorage(storage)
  sync = await import('./sync')
  await sync.pushToSync()
  const text = cloud.current(today)
  expect(text).toContain('Other device')
  expect(text).toContain('Follow-up')
  expect(text?.match(/Mine/g)).toHaveLength(1)
})

it.each(['existing', 'created'] as const)('confirms the exact trashed Drive revision after losing the upload reply for a day that was %s', async (kind) => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  const id = kind === 'existing' ? today : '2026-11-19'
  await storage.repository.saveDay(id, 'Uploaded edit', 'Notebook')
  cloud.loseReply(true)
  await expect(sync.pushToSync()).rejects.toThrow('Lost upload reply')
  cloud.lag(false)
  await storage.repository.deleteDay(id)
  cloud.loseTrash()
  await expect(sync.pushToSync()).rejects.toThrow('could not verify deletion')
  expect(cloud.current(id)).toBeUndefined()
  await sync.pushToSync()
  expect(await sync.getActiveProviderStatus()).toMatchObject({ localDirty: false })
})

// The Drive retry owns recognizing the submitted bytes in history when the
// original reply and the first direct lookup could not identify the upload.
it('repairs a lost Drive upload reply after another device advances its head', async () => {
  const cloud = makeCloud('google-drive')
  let sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  await storage.repository.saveDay(today, 'First\n\nMine', 'Notebook')
  cloud.race()
  cloud.loseReply(true)
  await expect(sync.pushToSync()).rejects.toThrow('Lost upload reply')
  cloud.lag(false)
  cloud.reviseDay(today, day(today, 'First\n\nMine\n\nFollow-up'))

  storage = await reopenStorage(storage)
  sync = await import('./sync')
  await sync.pushToSync()
  const text = cloud.current(today)
  expect(text).toContain('Other device')
  expect(text).toContain('Follow-up')
  expect(text?.match(/Mine/g)).toHaveLength(1)
  expect(await sync.getActiveProviderStatus()).toMatchObject({ localDirty: false })
})

it.each(['dropbox', 'google-drive'] as const)('preserves post-cutover legacy edits after a daily deletion on %s', async (provider) => {
  const cloud = makeCloud(provider)
  const connect = async () => {
    vi.stubGlobal('fetch', cloud.fetch)
    await storage.settings.setJsonSetting('sync.state', { activeProvider: provider })
    await storage.settings.setJsonSetting(`${provider}.state`, {
      connected: true, accountId: 'alice', filePath: '/inbox.md', fileName: 'inbox.md',
      fileId: cloud.original.id, folderId: cloud.root.id,
    })
    return import('./sync')
  }
  let sync = await connect()
  await sync.migrateActiveNotebook()
  await storage.repository.deleteDay(today)
  await sync.pushToSync()
  expect(cloud.current(today)).toBeUndefined()

  cloud.changeOriginal([day(today, 'First\n\nActual legacy edit'), day(yesterday, 'History')].join('\n\n'))
  closeStorage(storage)
  storage = await createStorage()
  sync = await connect()
  await storage.repository.saveDay(today, 'First', 'Notebook')
  await sync.migrateActiveNotebook()
  expect((await storage.repository.getDay(today))?.contentMd).toBe('First\n\nActual legacy edit')
  expect(cloud.current(today)).toContain('Actual legacy edit')
})

// The shared engine owns forced replacement and file identity across deletion.
// Exercise both daily protocols with the real journal and persisted backups.
describe.each(['dropbox', 'google-drive'] as const)('%s daily recovery', (provider) => {
  type Call = [input: RequestInfo | URL, init?: RequestInit]
  const isListing = ([input]: Call) => {
    const q = new URL(String(input)).searchParams.get('q')
    return provider === 'dropbox' ? String(input).endsWith('/list_folder')
      : Boolean(q?.includes('rivoloNotebook') && !q.includes('rivoloDay'))
  }
  const looksUpDay = (id: string) => ([input, init]: Call) => provider === 'dropbox'
    ? String(init?.body).includes(id) : new URL(String(input)).searchParams.get('q')?.includes(id)
  const isUpload = ([input]: Call) => String(input).includes(provider === 'dropbox' ? '/files/upload' : 'uploadType=')
  const start = async (archive?: string) => {
    const cloud = makeCloud(provider)
    if (archive) cloud.changeOriginal(archive)
    vi.stubGlobal('fetch', cloud.fetch)
    await storage.settings.setJsonSetting('sync.state', { activeProvider: provider })
    await storage.settings.setJsonSetting(`${provider}.state`, {
      connected: true, accountId: 'alice', accountName: 'Alice',
      filePath: '/inbox.md', fileName: 'inbox.md', fileId: cloud.original.id, folderId: cloud.root.id,
    })
    const sync = await import('./sync')
    await sync.migrateActiveNotebook()
    return { cloud, sync }
  }

  it('batches a burst without applying unrelated changes or trusting a missing listing entry', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    const { cloud, sync } = await start(ids.map(id => day(id, 'Before')).join('\n\n'))
    const dayIds = ids.slice(1)
    cloud.reviseDay(ids[0], day(ids[0], 'Outside the batch'))
    cloud.fetch.mockClear()
    await sync.pullFromSync({ dayIds })
    expect(cloud.fetch).toHaveBeenCalledTimes(2)
    expect((await storage.repository.getDay(ids[0]))?.contentMd).toBe('Before')

    // A few notices go straight to their own files, even after a listing.
    cloud.fetch.mockClear()
    const smallBatch = ids.slice(1, 4)
    await sync.pullFromSync({ dayIds: smallBatch })
    for (const id of smallBatch) expect(cloud.fetch.mock.calls.some(looksUpDay(id))).toBe(true)
    expect(cloud.fetch.mock.calls.some(isListing)).toBe(false)

    cloud.reviseDay(ids[1], day(ids[1], 'Changed'))
    cloud.trashDay(ids[2])
    cloud.fetch.mockClear()
    await sync.pullFromSync({ dayIds })
    expect((await storage.repository.getDay(ids[1]))?.contentMd).toBe('Changed')
    expect(await storage.repository.getDay(ids[2])).toBeFalsy()
    expect(cloud.fetch.mock.calls.some(looksUpDay(ids[2]))).toBe(true)
    expect((await storage.repository.getDay(ids[0]))?.contentMd).toBe('Before')
  })

  it('rejects a changed migration target during download even with the archive cached', async () => {
    const { cloud, sync } = await start()
    const key = `${provider}.dailyNotebook`
    const migration = (await storage.settings.getJsonSetting<{ target: { generation: number } }>(key))!
    cloud.reviseDay(today, day(today, 'Wrong target'))
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/alt=media|\/download$/.test(String(input))) {
        migration.target.generation++
        await storage.settings.setJsonSetting(key, migration)
      }
      return cloud.fetch(input, init)
    })
    await expect(sync.pullFromSync({ dayIds: [today] })).rejects.toThrow('changed during sync')
    expect((await storage.repository.getDay(today))?.contentMd).toBe('First')
  })

  it('recreates a missing cloud day when keeping this device’s days', async () => {
    const { cloud, sync } = await start()
    cloud.trashDay(today)
    await sync.pushToSync(true)
    expect((await storage.repository.getDay(today))?.contentMd).toBe('First')
    expect(cloud.current(today)).toContain('First')
  })

  it('asks again when keeping this device’s copy failed, even after a restart', async () => {
    const { cloud } = await start()
    await storage.repository.saveDay(today, 'This device', 'Notebook')
    cloud.reviseDay(today, day(today, 'Other device'))
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/upload')) throw new TypeError('Connection lost')
      return cloud.fetch(input, init)
    })
    await expect((await import('./sync')).pushToSync(true)).rejects.toThrow('Connection lost')
    storage = await reopenStorage(storage)
    vi.stubGlobal('fetch', cloud.fetch)
    const sync = await import('./sync')
    await expect(sync.pushToSync()).rejects.toThrow('did not finish')
    await expect(sync.pullFromSync({ dayIds: [today] })).rejects.toThrow('did not finish')
    expect((await storage.repository.getDay(today))?.contentMd).toBe('This device')
    expect(cloud.current(today)).toContain('Other device')

    await sync.pushToSync(true)
    expect(cloud.current(today)).toBe(`<!-- day:${today} -->\nNotebook\n--------\n\nThis device`)
    await expect(sync.pushToSync()).resolves.toEqual({ status: 'clean' })
  })

  it('never discards a copy saved while this device’s copy uploads', async () => {
    const { cloud, sync } = await start()
    await storage.repository.saveDay(today, 'This device', 'Notebook')
    cloud.race()
    await sync.pushToSync(true).catch((error: Error) => expect(error.message).toContain('did not finish'))
    expect(cloud.current(today)).toContain('Other device')
    expect((await storage.repository.getDay(today))?.contentMd).toContain('This device')
  })

  it('writes the plain notebook Markdown, without line authors', async () => {
    const { cloud, sync } = await start()
    await storage.repository.saveDay(today, 'First\n\nMine', 'Notebook')
    await sync.pushToSync()
    expect(cloud.current(today)).toBe(`<!-- day:${today} -->\nNotebook\n--------\n\nFirst\n\nMine`)
  })

  it('preserves new and edited days saved during a forced download', async () => {
    const { cloud, sync } = await start()
    const other = '2026-10-04'
    cloud.reviseDay(today, day(today, 'Updated cloud'))
    let saved = false
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!saved && /alt=media|\/download$/.test(String(input))) {
        saved = true
        await storage.repository.saveDay(other, 'New during download', 'Notebook')
        await storage.repository.saveDay(yesterday, 'Edited during download', 'Notebook')
      }
      return cloud.fetch(input, init)
    })
    await sync.pullFromSync({ force: true })
    storage = await reopenStorage(storage)
    expect((await storage.repository.getDay(other))?.contentMd).toBe('New during download')
    expect((await storage.repository.getDay(yesterday))?.contentMd).toBe('Edited during download')
    expect((await storage.repository.getDay(today))?.contentMd).toBe('Updated cloud')
    await expect((await import('./sync')).getActiveProviderStatus()).resolves.toMatchObject({ localDirty: true })
  })

  it('never applies an earlier deletion to a new file at the same path', async () => {
    const { cloud, sync } = await start()
    await storage.repository.deleteDay(today)
    await sync.pushToSync()
    expect(cloud.current(today)).toBeUndefined()
    cloud.duplicate(today, day(today, 'New file by Bob'))
    await storage.repository.ensureDay(today)
    await storage.repository.deleteDay(today)
    await sync.pushToSync()
    expect(cloud.current(today)).toContain('New file by Bob')
    expect((await storage.repository.getDay(today))?.contentMd).toBe('New file by Bob')
  })

  it('keeps days typed or saved while a forced download is still listing the notebook', async () => {
    const { cloud, sync } = await start()
    const other = '2026-10-04'
    const { registerPendingEditorSaves } = await import('./pendingEditorSaves')
    const unregister = registerPendingEditorSaves(() => [yesterday])
    cloud.reviseDay(today, day(today, 'Updated cloud'))
    cloud.reviseDay(yesterday, day(yesterday, 'Must not replace the draft'))
    let saved = false
    vi.stubGlobal('fetch', async (...call: Call) => {
      if (!saved && isListing(call)) {
        saved = true
        unregister() // Only the draft snapshot from the start of the pull can protect yesterday now.
        await storage.repository.saveDay(other, 'New during listing', 'Notebook')
      }
      return cloud.fetch(...call)
    })
    try {
      const result = await sync.pullFromSync({ force: true })
      expect(new Set(result.deferredDayIds)).toEqual(new Set([yesterday, other]))
    } finally { unregister() }
    expect((await storage.repository.getDay(yesterday))?.contentMd).toBe('History')
    expect((await storage.repository.getDay(other))?.contentMd).toBe('New during listing')
    expect((await storage.repository.getDay(today))?.contentMd).toBe('Updated cloud')
    expect(await sync.getActiveProviderStatus()).toMatchObject({ offlineReady: false })
  })

  it('downloads clean days after a failed push without retrying or losing the pending ones', async () => {
    const { cloud, sync } = await start()
    const { DailyPushError } = await import('./syncState')
    const other = '2026-11-16'
    await storage.repository.saveDay(other, 'Third', 'Notebook')
    await sync.pushToSync()
    // Keeping this device's copy of an unedited day is pending work too.
    cloud.reviseDay(other, day(other, 'Cloud copy not chosen'))
    const offline = async (...call: Call) => isUpload(call) ? new Response('{}', { status: 503 }) : cloud.fetch(...call)
    vi.stubGlobal('fetch', offline)
    await expect(sync.pushToSync(true)).rejects.toBeInstanceOf(DailyPushError)
    await storage.repository.saveDay(today, 'Still pending', 'Notebook')
    await expect(sync.pushToSync()).rejects.toBeInstanceOf(DailyPushError)

    cloud.reviseDay(yesterday, day(yesterday, 'Independent update'))
    const uploads: string[] = []
    vi.stubGlobal('fetch', async (...call: Call) => {
      if (isUpload(call)) uploads.push(String(call[0]))
      return offline(...call)
    })
    expect(await sync.pullFromSync({ skipDirty: true })).toMatchObject({ status: 'pulled' })
    expect(uploads).toEqual([])
    expect((await storage.repository.getDay(yesterday))?.contentMd).toBe('Independent update')
    expect((await storage.repository.getDay(today))?.contentMd).toBe('Still pending')
    expect((await storage.repository.getDay(other))?.contentMd).toBe('Third')
    expect(await sync.getActiveProviderStatus()).toMatchObject({ localDirty: true, offlineReady: false })

    // A catch-up download that fails itself is still reported.
    cloud.reviseDay(yesterday, 'No day marker')
    await expect(sync.pullFromSync({ skipDirty: true })).rejects.toThrow('valid day marker')

    // The pending edit survives a restart and reaches the cloud once it can.
    storage = await reopenStorage(storage)
    vi.stubGlobal('fetch', cloud.fetch)
    await (await import('./sync')).pushToSync()
    expect(cloud.current(today)).toContain('Still pending')
  })

  it('writes a plain upload checkpoint once and still stores the revision applied by a merge', async () => {
    const { cloud, sync } = await start()
    const putsDuring = async (run: () => Promise<unknown>) => {
      await storage.db.flushDatabaseSave()
      const put = vi.spyOn(IDBObjectStore.prototype, 'put')
      try { await run(); return put.mock.calls.length } finally { put.mockRestore() }
    }
    await storage.repository.saveDay(today, 'First\n\nMine', 'Notebook')
    const plain = await putsDuring(() => sync.pushToSync())
    // Pending upload, checkpoint and summary. Drive also records its revision race.
    expect(plain).toBe(provider === 'dropbox' ? 3 : 4)

    await storage.repository.saveDay(today, 'First\n\nMine\n\nMore', 'Notebook')
    cloud.reviseDay(today, day(today, 'Theirs\n\nFirst\n\nMine'))
    expect(await putsDuring(() => sync.pushToSync())).toBeGreaterThan(plain)
    storage = await reopenStorage(storage)
    expect((await storage.repository.getDay(today))?.contentMd).toBe('Theirs\n\nFirst\n\nMine\n\nMore')
    const reopened = await import('./sync')
    expect(await reopened.getActiveProviderStatus()).toMatchObject({ localDirty: false })
    expect(await reopened.pullFromSync()).toMatchObject({ status: 'noop' })
  })

  it('does not delete a file that replaced the synced one', async () => {
    const { cloud, sync } = await start()
    cloud.trashDay(today)
    cloud.duplicate(today, day(today, 'Replacement by Bob'))
    await storage.repository.deleteDay(today)
    await sync.pushToSync()
    expect(cloud.current(today)).toContain('Replacement by Bob')
    expect((await storage.repository.getDay(today))?.contentMd).toBe('Replacement by Bob')
  })
})

// A targeted catch-up must isolate a rejected lookup before any downloads.
it('pulls an unrelated Drive notice when the dirty day has duplicate files', async () => {
  const cloud = makeCloud('google-drive')
  const sync = await startDrive(cloud)
  await sync.migrateActiveNotebook()
  await storage.repository.saveDay(today, 'Still dirty', 'Notebook')
  cloud.duplicate(today, day(today, 'Keep the duplicate'))
  await expect(sync.pushToSync()).rejects.toThrow('more than one file')
  cloud.reviseDay(yesterday, day(yesterday, 'Independent update'))
  await sync.pullFromSync({ dayIds: [today, yesterday], skipDirty: true })
  expect((await storage.repository.getDay(yesterday))?.contentMd).toBe('Independent update')
  expect((await storage.repository.getDay(today))?.contentMd).toBe('Still dirty')
  expect(cloud.copies(today)).toHaveLength(2)
  expect((await sync.getActiveProviderStatus()).localDirty).toBe(true)
})
