import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = new Map<string, unknown>()

vi.mock('./settingsRepository', () => ({
  getJsonSetting: vi.fn(async (key: string) => settings.get(key) ?? null),
  setJsonSetting: vi.fn(async (key: string, value: unknown) => {
    settings.set(key, structuredClone(value))
  }),
  updateJsonSetting: vi.fn(async (key: string, update: (value: unknown) => unknown) => {
    const next = update(settings.get(key) ?? null)
    settings.set(key, structuredClone(next))
    return next
  }),
}))

describe('Dropbox revision tracking', () => {
  beforeEach(() => {
    settings.clear()
    vi.resetModules()
  })

  it('keeps local changes made while a push is in flight dirty', async () => {
    const { finalizeDropboxPushState, getDropboxState, markDropboxLocalDirty } = await import('./dropboxState')

    await markDropboxLocalDirty()
    const pushedRevision = (await getDropboxState()).localRevision
    await markDropboxLocalDirty()
    await finalizeDropboxPushState('remote-rev-2', pushedRevision, null)

    expect(await getDropboxState()).toMatchObject({
      lastRemoteRev: 'remote-rev-2',
      localDirty: true,
      localRevision: pushedRevision + 1,
    })
  })

  it('marks the provider clean when no newer local edit exists', async () => {
    const { finalizeDropboxPushState, getDropboxState, markDropboxLocalDirty } = await import('./dropboxState')

    await markDropboxLocalDirty()
    const pushedRevision = (await getDropboxState()).localRevision
    await finalizeDropboxPushState('remote-rev-1', pushedRevision, null)

    expect(await getDropboxState()).toMatchObject({
      lastRemoteRev: 'remote-rev-1',
      localDirty: false,
      localRevision: pushedRevision,
    })
  })

  it('discards a late push result for a different file without clearing local edits', async () => {
    const { finalizeDropboxPushState, getDropboxState, markDropboxLocalDirty, updateDropboxFilePath } = await import('./dropboxState')

    await updateDropboxFilePath('/old.md')
    await markDropboxLocalDirty()
    const source = await getDropboxState()
    await updateDropboxFilePath('/new.md')
    await finalizeDropboxPushState('old-file-rev', source.localRevision, source.filePath, 'old-file-hash')

    expect(await getDropboxState()).toMatchObject({
      filePath: '/new.md', lastRemoteRev: null, lastPushedHash: null, localDirty: true,
    })
  })
})
