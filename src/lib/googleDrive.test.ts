// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, reopenStorage, type Storage } from '../test/helpers/storage'
import { createCloud } from '../test/helpers/cloud'

let storage: Storage
beforeEach(async () => { storage = await createStorage() })
afterEach(() => { closeStorage(storage) })

describe('Google Drive folder and revision protocol', () => {
  it('creates the managed folder and a valid multipart archive on first push', async () => {
    await storage.repository.saveDay('2026-06-21', 'first local note')
    const { adapter, cloud, state } = await createCloud('google-drive', storage)
    cloud.exists = false; cloud.folderExists = false
    await state({ fileId: null, folderId: null, lastRemoteVersion: null })
    expect(await adapter.push()).toEqual({ status: 'pushed' })
    expect(cloud.parents).toEqual(['folder-1'])
    expect(cloud.content).toContain('<!-- day:2026-06-21 -->')
    expect(cloud.content).toContain('first local note')
    expect(await adapter.getStatus()).toMatchObject({ targetName: '/rivolo/inbox.md' })
    storage = await reopenStorage(storage)
    expect(await storage.settings.getJsonSetting('google-drive.state')).toMatchObject({ fileId: 'file-1', folderId: 'folder-1', lastRemoteVersion: '2', localDirty: false })
  })

  it.each([true, false])('moves a tracked root file before a manual push (dirty=%s)', async (localDirty) => {
    await storage.repository.saveDay('2026-06-21', 'local note')
    const { adapter, cloud, state } = await createCloud('google-drive', storage)
    cloud.parents = ['root']
    await state({ folderId: null, localDirty })
    expect(await adapter.push()).toEqual({ status: 'pushed' })
    expect(cloud.parents).toEqual(['folder-1'])
    expect(cloud.uploads).toHaveLength(localDirty ? 1 : 0)
    expect(await storage.settings.getJsonSetting('google-drive.state')).toMatchObject({ lastRemoteVersion: localDirty ? '3' : '2', localDirty: false })
  })

  it('uses cached folder membership without discovery round trips on an ordinary push', async () => {
    await storage.repository.saveDay('2026-06-21', 'changed content')
    const { adapter, cloud } = await createCloud('google-drive', storage)
    expect(await adapter.push()).toEqual({ status: 'pushed' })
    expect(cloud.calls.filter((call) => call.url.origin === 'https://www.googleapis.com').map((call) => [call.method, call.url.pathname])).toEqual([
      ['GET', '/drive/v3/about'],
      ['GET', '/drive/v3/files/file-1'], ['PATCH', '/upload/drive/v3/files/file-1'],
      ['GET', '/drive/v3/files/file-1/revisions'],
    ])
  })

  it.each([false, true])('distinguishes a normal next revision from a concurrent edit (concurrent=%s)', async (concurrent) => {
    await storage.repository.saveDay('2026-06-21', 'local upload')
    const { adapter, cloud } = await createCloud('google-drive', storage)
    cloud.headBefore = 'head-before'; cloud.headAfter = 'head-after'
    cloud.revisions = [
      { id: 'head-before', modifiedTime: '2026-07-11T10:00:00Z' },
      ...(concurrent ? [{ id: 'remote-conflict', modifiedTime: '2026-07-11T10:01:00Z' }] : []),
      { id: 'head-after', modifiedTime: '2026-07-11T10:02:00Z' },
    ]
    const result = await adapter.push()
    if (concurrent) {
      expect(result).toEqual({ status: 'pushed', attention: 'Google Drive changed while uploading. A local backup of the remote conflict was saved.' })
      storage = await reopenStorage(storage)
      expect((await storage.importer.listRollbackBackups())[0].contentMd).toContain('concurrent remote edit')
    } else {
      expect(result).toEqual({ status: 'pushed' })
      expect(await storage.importer.listRollbackBackups()).toEqual([])
    }
    expect(cloud.uploads).toHaveLength(1)
    expect(cloud.content).toContain('local upload')
  })
})

// The single-file adapter must recover the verification after restart without
// uploading again, and preserve local edits saved while the check was pending.
it('resumes a failed history check across pages and a restart', async () => {
  await storage.repository.saveDay('2026-06-21', 'local upload')
  const { adapter, cloud, fetchMock } = await createCloud('google-drive', storage)
  let offline = true
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://rivolo.test')
    if (!url.pathname.endsWith('/revisions')) return fetchMock(input, init)
    if (offline) return new Response(null, { status: 503 })
    if (!url.searchParams.get('fields')?.includes('nextPageToken')) return Response.json({ revisions: [] })
    return url.searchParams.get('pageToken') === 'second'
      ? Response.json({ revisions: [cloud.revisions[1]] })
      : Response.json({ revisions: [cloud.revisions[0]], nextPageToken: 'second' })
  })
  expect(await adapter.push()).toMatchObject({ attention: expect.stringContaining('version history') })
  expect(await adapter.getStatus()).toMatchObject({ localDirty: true, lastRemoteVersion: '1' })
  storage = await reopenStorage(storage)
  await storage.repository.saveDay('2026-06-21', 'saved later')
  offline = false
  const reopened = (await import('./googleDrive')).googleDriveProvider
  expect(await reopened.push()).toEqual({ status: 'pushed' })
  expect(await reopened.getStatus()).toMatchObject({ localDirty: true, lastRemoteVersion: '2' })
  expect(cloud.uploads).toHaveLength(1)
})

it('keeps an upload unverified if a revision is missing', async () => {
  await storage.repository.saveDay('2026-06-21', 'local upload')
  const { adapter, cloud } = await createCloud('google-drive', storage)
  cloud.revisions.pop()
  expect(await adapter.push()).toHaveProperty('attention')
  expect(await adapter.getStatus()).toMatchObject({ localDirty: true })
})

it('paces ambiguous history checks and keeps later edits dirty until the upload is verified', async () => {
  await storage.repository.saveDay('2026-06-21', 'First upload')
  const { adapter, cloud } = await createCloud('google-drive', storage)
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  const historyCalls = () => cloud.calls.filter(call => call.url.pathname.endsWith('/revisions'))
  try {
    cloud.revisions[1].modifiedTime = cloud.revisions[0].modifiedTime
    expect(await adapter.push()).toMatchObject({ attention: expect.stringContaining('compare both copies') })
    await storage.repository.saveDay('2026-06-21', 'Later edits')
    expect(await adapter.push()).toHaveProperty('attention')
    expect(historyCalls()).toHaveLength(1)
    expect(await adapter.getStatus()).toMatchObject({ localDirty: true, lastRemoteVersion: '1' })

    time.mockReturnValue(Date.now() + 5 * 60_000)
    cloud.revisions[1].modifiedTime = '2026-07-11T10:02:00Z'
    expect(await adapter.push()).toEqual({ status: 'pushed' })
    expect(historyCalls()).toHaveLength(2)
    expect(cloud.uploads).toHaveLength(1)
    expect(await adapter.getStatus()).toMatchObject({ localDirty: true, lastRemoteVersion: '2' })
    expect((await storage.repository.getDay('2026-06-21'))?.contentMd).toBe('Later edits')
  } finally {
    time.mockRestore()
  }
})

// Drive can answer an identical upload with the head it already had. Only the
// stored bytes tell that apart from an upload that another writer replaced.
it.each([true, false])('checks the cloud text when Drive reuses the revision (text matches=%s)', async (matches) => {
  await storage.repository.saveDay('2026-06-21', 'local upload')
  const { adapter, cloud, fetchMock } = await createCloud('google-drive', storage)
  cloud.headAfter = cloud.headBefore
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    !matches && String(input).includes('alt=media') ? new Response('someone else’s text') : fetchMock(input, init))
  const result = await adapter.push()
  if (matches) expect(result).toEqual({ status: 'pushed' })
  else expect(result).toMatchObject({ attention: expect.stringContaining('compare both copies') })
  expect(await adapter.getStatus()).toMatchObject({ localDirty: !matches, lastRemoteVersion: matches ? '2' : '1' })
  expect(cloud.uploads).toHaveLength(1)
})

it('refuses to upload when Drive does not report the current revision', async () => {
  await storage.repository.saveDay('2026-06-21', 'local upload')
  const { adapter, cloud } = await createCloud('google-drive', storage)
  cloud.headBefore = undefined
  await expect(adapter.push()).rejects.toThrow('could not verify the current revision')
  expect(cloud.uploads).toEqual([])
  expect(await adapter.getStatus()).toMatchObject({ localDirty: true })
})

it('does not finish an upload check with another account', async () => {
  await storage.repository.saveDay('2026-06-21', 'local upload')
  const { adapter, cloud, state } = await createCloud('google-drive', storage)
  const missing = cloud.revisions.pop()!
  expect(await adapter.push()).toHaveProperty('attention')
  cloud.revisions.push(missing)
  await state({ accountId: 'someone-else' })
  await expect(adapter.push()).rejects.toThrow('account used for the pending upload')
  expect(await adapter.getStatus()).toMatchObject({ localDirty: true, lastRemoteVersion: '1' })
  expect(cloud.uploads).toHaveLength(1)
})
