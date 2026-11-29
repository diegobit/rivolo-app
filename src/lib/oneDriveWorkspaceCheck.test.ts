// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { createOneDrive } from './oneDrive'

// A sharing link resolves to its folder during preparation. The workspace
// check must run on that folder before any day is read or written.
it('checks the workspace after resolving the folder and before transferring notes', async () => {
  const target = { provider: 'onedrive' as const, folder: '/drives/d/items/rivolo', account: 'alice', generation: 1 }
  const pullDailyNotebook = vi.fn()
  const pushDailyNotebook = vi.fn()
  const { pullFromOneDrive, pushToOneDrive } = createOneDrive({
    disconnectOneDriveAuth: vi.fn(),
    getOneDriveState: vi.fn(),
    updateOneDriveState: vi.fn(),
    getNotebookProgress: vi.fn(),
    listDirtyDays: vi.fn(),
    prepareOneDriveNotebook: vi.fn(async () => target),
    pullDailyNotebook,
    pushDailyNotebook,
    flushDailyOneDriveEvents: vi.fn(),
    assertCanSync: async () => { throw new Error('Personal already syncs with this OneDrive folder.') },
  })

  await expect(pullFromOneDrive()).rejects.toThrow('Personal already syncs')
  await expect(pushToOneDrive()).rejects.toThrow('Personal already syncs')
  expect(pullDailyNotebook).not.toHaveBeenCalled()
  expect(pushDailyNotebook).not.toHaveBeenCalled()
})
