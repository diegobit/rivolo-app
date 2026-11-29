import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The relay module keeps one live-update connection per workspace. The
// providers and the transport are stand-ins; the module's ownership and
// freshness rules are what is tested.
const transport = vi.hoisted(() => ({
  starts: [] as { onChanged: (event?: unknown) => void; onError: (message: string) => void; onReady: () => void; stop: ReturnType<typeof vi.fn> }[],
  gate: null as Promise<void> | null,
  fail: false,
}))
const pulls = vi.hoisted(() => ({ pullHiddenWorkspace: vi.fn(async () => true) }))
vi.mock('./syncActions', () => pulls)
vi.mock('../lib/oneDriveDailyState', () => ({ targetFromState: () => ({ provider: 'onedrive', folder: '/drives/d/items/team', account: 'alice', generation: 1 }) }))
vi.mock('../lib/workspaceRuntime', () => ({
  assertWorkspaceCanSync: async () => {
    if (transport.gate) await transport.gate
    if (transport.fail) throw new Error('Workspaces were set up in another tab.')
  },
  getWorkspaceProviders: () => ({
    sync: { getActiveProviderId: async () => { if (transport.gate) await transport.gate; return 'onedrive' }, getActiveProviderStatus: async () => ({ connected: true, notebookChannel: '/drives/d/items/team' }) },
    oneDriveState: { getOneDriveState: async () => ({}) },
    oneDriveEvents: {
      startDailyOneDriveEvents: (_target: unknown, onChanged: (event?: unknown) => void, onError: (message: string) => void, onReady: () => void) => {
        const stop = vi.fn()
        transport.starts.push({ onChanged, onError, onReady, stop })
        return stop
      },
    },
    dropbox: {},
    googleDrive: {},
  }),
}))

beforeEach(() => {
  vi.resetModules()
  transport.starts = []
  transport.gate = null
  transport.fail = false
  pulls.pullHiddenWorkspace.mockClear()
})
afterEach(() => { vi.useRealTimers() })

const handlers = () => ({ receive: vi.fn(), onError: vi.fn(), onReady: vi.fn() })

it('keeps a released handler released when its setup finishes after the switch', async () => {
  vi.useFakeTimers()
  const relays = await import('./workspaceRelays')
  // Team is already followed in the background.
  await relays.followWorkspace('team')
  expect(transport.starts).toHaveLength(1)
  let open!: () => void
  transport.gate = new Promise((resolve) => { open = resolve })
  const shown = handlers()
  const following = relays.followWorkspace('team', { provider: 'onedrive', notebookChannel: '/drives/d/items/team' }, shown)
  // The person switches away before Team's handler is attached.
  relays.releaseForeground('team')
  open()
  expect(await following).toBe(false)
  transport.starts[0].onChanged({ type: 'day-changed', dayId: '2026-11-24' })
  expect(shown.receive).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(600)
  expect(pulls.pullHiddenWorkspace).toHaveBeenCalledWith('team', ['2026-11-24'])
})

it('does not let an older failed setup stop a newer connection', async () => {
  const relays = await import('./workspaceRelays')
  let open!: () => void
  transport.gate = new Promise((resolve) => { open = resolve })
  const older = relays.followWorkspace('team')
  transport.gate = null
  await relays.followWorkspace('team')
  expect(transport.starts).toHaveLength(1)
  transport.fail = true
  open()
  expect(await older).toBe(false)
  expect(transport.starts[0].stop).not.toHaveBeenCalled()
})

it('counts a workspace as current only while connected and recently checked in full', async () => {
  vi.useFakeTimers()
  const relays = await import('./workspaceRelays')
  await relays.followWorkspace('team')
  expect(relays.isWorkspaceCurrent('team')).toBe(false)
  transport.starts[0].onReady()
  relays.noteFullCheck('team')
  expect(relays.isWorkspaceCurrent('team')).toBe(true)
  // Edits made in OneDrive outside Rivolo send no event: after a while a full
  // check is due again.
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  expect(relays.isWorkspaceCurrent('team')).toBe(false)
  relays.noteFullCheck('team')
  relays.markNotCurrent('team')
  expect(relays.isWorkspaceCurrent('team')).toBe(false)
})
