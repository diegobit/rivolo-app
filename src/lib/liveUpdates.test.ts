import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DailyEvent, OutboxEntry } from './dailySyncState'
import { startLiveUpdates } from './liveUpdates'

// Owns when one connection sends, retries, waits and stops. The relay's own
// rules are covered by `npm run test:events-runtime`.
class FakeSocket {
  static OPEN = 1
  static all: FakeSocket[] = []
  readyState = 1
  sent: string[] = []
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void
  readonly url: string
  constructor(url: URL) { this.url = String(url); FakeSocket.all.push(this) }
  send(text: string) { this.sent.push(text) }
  close(code = 1000) { if (this.readyState === 1) { this.readyState = 3; this.onclose?.({ code }) } }
  receive(event: object) { this.onmessage?.({ data: JSON.stringify(event) }) }
}
const sockets = () => FakeSocket.all
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const day = (item: string, revision = 'r1'): DailyEvent => ({ type: 'day-changed', dayId: '2026-10-01', item, revision })

let online: boolean
let visibility: 'visible' | 'hidden'
let outbox: Map<string, string>
let respond: (body: Record<string, unknown>) => Response | Promise<Response>
let requests: Record<string, unknown>[]
let running: ReturnType<typeof startLiveUpdates>[]

const start = (assertCurrent = async () => {}) => {
  const onChanged = vi.fn(), onReady = vi.fn()
  const updates = startLiveUpdates({
    target: { provider: 'dropbox', folder: 'id:folder', account: 'alice', generation: 1 },
    authorizedFetch: async (_url, init) => {
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>
      requests.push(body)
      return respond(body)
    },
    assertCurrent,
    readOutbox: async () => [...outbox].map(([item, value]): OutboxEntry => ({ item, value, event: JSON.parse(value) as DailyEvent })),
    acknowledge: async ({ item, value }) => { if (outbox.get(item) === value) outbox.delete(item) },
    onChanged, onReady,
  })
  running.push(updates)
  return { ...updates, onChanged, onReady }
}
const queue = (event: DailyEvent) => { outbox.set('item' in event ? event.item : 'inventory', JSON.stringify(event)) }
const sent = () => requests.filter(({ action }) => action !== 'subscribe').map(({ item, revision }) => `${item}@${revision}`)
const fail = (status: number, code?: string, headers = {}) => Response.json({ code }, { status, headers })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeSocket)
  online = true; visibility = 'visible'
  outbox = new Map(); requests = []; running = []; FakeSocket.all = []
  respond = ({ action }) => action === 'subscribe' ? Response.json({ ticket: 'ticket' }) : new Response(null, { status: 204 })
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
})
afterEach(() => {
  for (const updates of running) updates.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('announcing changes', () => {
  it('sends a change queued while the running pass was already sending its batch', async () => {
    let release!: () => void
    const sending = new Promise<void>((resolve) => { release = resolve })
    queue(day('id:a'))
    respond = async ({ action, item }) => {
      if (action === 'subscribe') return Response.json({ ticket: 'ticket' })
      if (item === 'id:a') await sending
      return new Response(null, { status: 204 })
    }
    const updates = start(); await tick()
    queue(day('id:b')); void updates.flush()
    release(); await tick()
    expect(sent()).toEqual(['id:a@r1', 'id:b@r1'])
    expect(outbox.size).toBe(0)
  })

  it('keeps a failed announcement, honours Retry-After and sends it once', async () => {
    queue(day('id:a'))
    let failures = 1
    respond = ({ action }) => action === 'subscribe' ? Response.json({ ticket: 'ticket' })
      : failures-- > 0 ? fail(429, undefined, { 'Retry-After': '30' }) : new Response(null, { status: 204 })
    start(); await tick()
    expect(outbox.size).toBe(1)
    await tick(29_000)
    expect(sent()).toHaveLength(1)
    await tick(2_000)
    expect(sent()).toHaveLength(2)
    expect(outbox.size).toBe(0)
  })

  it('makes a change queued during Retry-After wait for it, then sends both', async () => {
    queue(day('id:a'))
    let busy = true
    respond = ({ action }) => action === 'subscribe' ? Response.json({ ticket: 'ticket' })
      : busy ? fail(429, undefined, { 'Retry-After': '30' }) : new Response(null, { status: 204 })
    const updates = start(); await tick()
    await tick(10_000)
    queue(day('id:b')); await updates.flush()
    await tick(19_000)
    expect(sent()).toEqual(['id:a@r1'])
    expect([...outbox.keys()]).toEqual(['id:a', 'id:b'])
    busy = false
    await tick(1_000)
    expect(sent()).toEqual(['id:a@r1', 'id:a@r1', 'id:b@r1'])
    expect(outbox.size).toBe(0)

    // With the wait over, the next change goes out at once again.
    queue(day('id:c')); await updates.flush()
    expect(sent().at(-1)).toBe('id:c@r1')
  })

  it('drops a refused announcement without holding back the next one', async () => {
    queue(day('id:bad')); queue(day('id:good'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    respond = ({ action, item }) => action === 'subscribe' ? Response.json({ ticket: 'ticket' })
      : item === 'id:bad' ? fail(403, 'event_rejected') : new Response(null, { status: 204 })
    start(); await tick()
    expect(sent()).toEqual(['id:bad@r1', 'id:good@r1'])
    expect(outbox.size).toBe(0)
  })

  it('asks a missing relay once, then again when the network returns', async () => {
    queue(day('id:a'))
    respond = () => fail(503, 'relay_unavailable')
    const updates = start(); await tick()
    const asked = requests.length
    await tick(10 * 60_000)
    await updates.flush()
    expect(requests).toHaveLength(asked)
    expect(sockets()).toHaveLength(0)
    expect(outbox.size).toBe(1)

    respond = ({ action }) => action === 'subscribe' ? Response.json({ ticket: 'ticket' }) : new Response(null, { status: 204 })
    window.dispatchEvent(new Event('online')); await tick()
    expect(outbox.size).toBe(0)
    expect(sockets()).toHaveLength(1)
  })

  it('never announces once the workspace syncs with something else', async () => {
    queue(day('id:a'))
    start(async () => { throw new Error('Another account') })
    await tick(10 * 60_000)
    expect(requests).toEqual([])
    expect(outbox.size).toBe(1)
  })
})

describe('hearing changes', () => {
  it('reports days and whole-notebook changes, and ignores anything malformed', async () => {
    const { onChanged, onReady } = start(); await tick()
    expect(sockets()[0].url).toBe('ws://localhost:3000/api/sync/daily-events?provider=dropbox&ticket=ticket')
    sockets()[0].receive({ type: 'ready' })
    expect(onReady).toHaveBeenCalledOnce()
    sockets()[0].receive({ type: 'day-changed', dayId: '2026-10-01' })
    sockets()[0].receive({ type: 'inventory-invalidated' })
    sockets()[0].receive({ type: 'day-changed', dayId: '2026-02-30' })
    sockets()[0].receive({ type: 'day-changed' })
    sockets()[0].onmessage?.({ data: 'not json' })
    expect(onChanged.mock.calls).toEqual([['2026-10-01'], []])
  })

  it('renews expired access at once, and backs off when the relay is down', async () => {
    start(); await tick()
    sockets()[0].receive({ type: 'ready' })
    sockets()[0].close(4001); await tick()
    expect(sockets()).toHaveLength(2)
    respond = () => fail(503, 'relay_unreachable')
    sockets()[1].close(1006)
    await tick(60_000)
    // After about 1, 2, 4, 8, 16 and 32 seconds.
    expect(requests.length - 2).toBeLessThanOrEqual(6)
    expect(requests.length - 2).toBeGreaterThanOrEqual(5)
  })

  it('replaces a connection the network dropped without saying so', async () => {
    start(); await tick()
    sockets()[0].receive({ type: 'ready' })
    await tick(90_000)
    expect(sockets().length).toBeGreaterThan(1)
    expect(sockets()[0].readyState).toBe(3)
  })

  it('closes in the background and connects again on return', async () => {
    start(); await tick()
    visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); await tick(120_000)
    expect(sockets()).toHaveLength(1)
    expect(sockets()[0].readyState).toBe(3)
    visibility = 'visible'; document.dispatchEvent(new Event('visibilitychange')); await tick()
    expect(sockets()).toHaveLength(2)
  })

  it('does nothing after it stops, even for a reply already on its way', async () => {
    let release!: (response: Response) => void
    respond = () => new Promise((resolve) => { release = resolve })
    const { stop, onChanged } = start(); await tick()
    stop()
    release(Response.json({ ticket: 'ticket' })); await tick(120_000)
    window.dispatchEvent(new Event('online')); await tick()
    expect(sockets()).toHaveLength(0)
    expect(requests).toHaveLength(1)
    expect(onChanged).not.toHaveBeenCalled()
  })
})
