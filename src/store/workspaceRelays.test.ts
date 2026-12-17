// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceLiveRelayHook } from '../components/app-shell/useAutoSync'
import { encodeNotebookDay } from '../lib/notebookDays'
import { createDailyCloud, today, yesterday } from '../test/helpers/dailyCloud'
import { closeStorage, createStorage, type Storage } from '../test/helpers/storage'
import { createGraphFixture } from '../test/oneDriveGraphFixture'

// Owns which workspace a live connection belongs to: Home syncs with OneDrive
// and is shown, Work syncs with Dropbox and is not. Real workspaces, databases
// and sync engine; only HTTP and the socket are simulated.
class FakeSocket {
  static OPEN = 1
  static all: FakeSocket[] = []
  readyState = 1
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void
  readonly provider: string
  constructor(url: URL) { this.provider = url.searchParams.get('provider')!; FakeSocket.all.push(this) }
  send() {}
  close() { if (this.readyState === 1) { this.readyState = 3; this.onclose?.({ code: 1000 }) } }
  receive(event: object) { this.onmessage?.({ data: JSON.stringify(event) }) }
}
const open = (provider: string) => FakeSocket.all.filter((socket) => socket.provider === provider && socket.readyState === 1)

const homeDay = '2026-10-01'
let storage: Storage
let graph: ReturnType<typeof createGraphFixture>
let dropbox: ReturnType<typeof createDailyCloud>
let cloudRequests: string[]
let announced: { provider: string; authorization: string | null; dayId?: string }[]
let workId: string
let hook: WorkspaceLiveRelayHook | null
let stop: () => void
const lease = new Map<string, string>()

const runtime = () => import('../lib/workspaceRuntime')
const settle = async () => { for (let turn = 0; turn < 10; turn++) await vi.advanceTimersByTimeAsync(50) }
const workText = async (dayId: string) => (await (await runtime()).getWorkspaceStorage(workId).days.getDay(dayId))?.contentMd

beforeEach(async () => {
  storage = await createStorage()
  graph = createGraphFixture(); dropbox = createDailyCloud('dropbox')
  cloudRequests = []; announced = []; FakeSocket.all = []; lease.clear()
  const page = Object.assign(new EventTarget(), window, { location: { origin: 'https://rivolo.test' }, setInterval: () => 0,
    localStorage: { getItem: (key: string) => lease.get(key) ?? null, setItem: (key: string, value: string) => { lease.set(key, value) }, removeItem: (key: string) => { lease.delete(key) } } })
  vi.stubGlobal('window', page)
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (input === '/api/sync/daily-events') {
      const body = JSON.parse(String(init!.body)) as { action: string; provider: string; dayId?: string }
      if (body.action === 'subscribe') return Response.json({ ticket: 'ticket' })
      announced.push({ provider: body.provider, authorization: new Headers(init!.headers).get('Authorization'), dayId: body.dayId })
      return new Response(null, { status: 204 })
    }
    if (input === '/api/dropbox/token') return Response.json({ accessToken: 'dropbox-token', expiresAt: Date.now() + 3_600_000 })
    if (input === '/api/dropbox/disconnect') return Response.json({})
    if (input.includes('/users/get_current_account')) return Response.json({ account_id: 'work', email: 'work@example.test', name: { display_name: 'Work' } })
    if (!input.startsWith('/')) cloudRequests.push(input)
    return input.includes('dropboxapi.com') ? dropbox.fetch(input, init) : graph.fetch(input, init)
  })

  graph.addDay(homeDay, encodeNotebookDay({ dayId: homeDay, humanTitle: 'Notebook', contentMd: 'Home note' }))
  const { getWorkspaceProviders, useWorkspaceStore } = await runtime()
  await useWorkspaceStore.getState().initialize()
  workId = (await useWorkspaceStore.getState().createWorkspace({ name: 'Work' })).id
  const home = getWorkspaceProviders('legacy'), work = getWorkspaceProviders(workId)
  await home.oneDriveState.updateOneDriveState({ connected: true, accountId: 'alice', accountName: 'Alice', filePath: '/Rivolo' })
  await home.sync.setActiveProviderId('onedrive')
  await home.sync.pullFromSync()
  await work.dropboxState.updateDropboxState({ connected: true, accountId: 'work', filePath: '/inbox.md' })
  await work.sync.setActiveProviderId('dropbox')
  await work.sync.migrateActiveNotebook()
  ;(await import('../lib/tabSyncCoordinator')).claimPrimaryTab()
  const relays = await import('./workspaceRelays')
  stop = relays.startWorkspaceRelays((next) => { hook = next })
  await settle()
  cloudRequests.length = 0
})
afterEach(() => { stop(); closeStorage(storage) })

describe('live connections', () => {
  it('follows every workspace, and pulls a hidden one without touching the shown one', async () => {
    expect([open('onedrive').length, open('dropbox').length]).toEqual([1, 1])
    const onEvent = vi.fn()
    hook!({ workspaceId: 'legacy', provider: 'onedrive', notebookChannel: graph.folder, onEvent, onError: vi.fn(), onReady: vi.fn() })
    dropbox.reviseDay(today, `<!-- day:${today} -->\nNotebook\n---\n\nFrom another device`)
    dropbox.reviseDay(yesterday, `<!-- day:${yesterday} -->\nNotebook\n---\n\nNot announced`)
    open('dropbox')[0].receive({ type: 'day-changed', dayId: today })
    await vi.waitFor(async () => expect(await workText(today)).toContain('From another device'))
    expect(await workText(yesterday)).toContain('History')
    expect(cloudRequests.filter((url) => url.includes('graph.microsoft.com'))).toEqual([])
    expect(onEvent).not.toHaveBeenCalled()

    open('onedrive')[0].receive({ type: 'day-changed', dayId: homeDay })
    await settle()
    expect(onEvent.mock.calls).toEqual([[{ type: 'day-changed', dayId: homeDay }]])
  })

  it('pulls notices that arrive together in one pass', async () => {
    const { subscribeWorkspaceSyncCompleted } = await import('../lib/workspaceEvents')
    const completed = vi.fn(); subscribeWorkspaceSyncCompleted(completed)
    for (const dayId of [today, yesterday]) {
      dropbox.reviseDay(dayId, `<!-- day:${dayId} -->\nNotebook\n---\n\nTogether`)
      open('dropbox')[0].receive({ type: 'day-changed', dayId })
    }
    await vi.waitFor(() => expect(completed).toHaveBeenCalled())
    await settle()
    expect(completed).toHaveBeenCalledOnce()
    expect(await workText(today)).toContain('Together')
    expect(await workText(yesterday)).toContain('Together')
  })

  it("announces a hidden workspace's upload with its own sign-in", async () => {
    const { getWorkspaceProviders, getWorkspaceStorage } = await runtime()
    announced.length = 0
    await getWorkspaceStorage(workId).days.saveDay(today, 'First\n\nMine', 'Notebook')
    await getWorkspaceProviders(workId).sync.pushToSync()
    await settle()
    expect(announced).toEqual([{ provider: 'dropbox', authorization: 'Bearer dropbox-token', dayId: today }])
  })

  it('closes only the deleted workspace, for good', async () => {
    const socket = open('dropbox')[0]
    await (await runtime()).useWorkspaceStore.getState().deleteWorkspace(workId)
    cloudRequests.length = 0
    socket.receive({ type: 'day-changed', dayId: today })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(socket.readyState).toBe(3)
    expect(open('dropbox')).toEqual([])
    expect(open('onedrive')).toHaveLength(1)
    expect(cloudRequests).toEqual([])
  })

  it('closes when the notebook is disconnected or points elsewhere', async () => {
    const { getWorkspaceProviders } = await runtime()
    const { refreshWorkspaceRelay } = await import('./workspaceRelays')
    await getWorkspaceProviders(workId).sync.disconnectProvider('dropbox')
    await refreshWorkspaceRelay(workId)
    expect(open('dropbox')).toEqual([])
    await getWorkspaceProviders('legacy').oneDriveState.updateOneDriveFilePath('/Elsewhere')
    await refreshWorkspaceRelay('legacy')
    expect(open('onedrive')).toEqual([])
  })

  it('leaves live updates to the tab that syncs', async () => {
    const { claimPrimaryTab, releasePrimaryTab } = await import('../lib/tabSyncCoordinator')
    releasePrimaryTab(); await settle()
    expect(FakeSocket.all.filter(({ readyState }) => readyState === 1)).toEqual([])
    claimPrimaryTab(); await settle()
    expect([open('onedrive').length, open('dropbox').length]).toEqual([1, 1])
  })
})
