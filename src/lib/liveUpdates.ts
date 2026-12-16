import { isValidDayId } from './dates'
import type { NotebookTarget, OutboxEntry } from './dailySyncState'

// One notebook's optional live connection: it hears which days other devices
// changed, and announces the changes this device has already uploaded. The
// cloud files stay the only source of notes. Without a relay, polling continues
// and queued announcements stay in the workspace's database.
const API = '/api/sync/daily-events'
const PING_MS = 25_000
const SILENCE_MS = 60_000
const MAX_BACKOFF_MS = 60_000
const RENEW_ACCESS = 4001
// This tab's own changes are not sent back to it.
const sender = crypto.randomUUID()

export type LiveUpdatesDeps = {
  target: NotebookTarget
  // Adds the workspace's own provider token.
  authorizedFetch: (input: string, init?: RequestInit) => Promise<Response>
  // Rejects once this workspace may no longer sync, or syncs something else.
  assertCurrent: () => Promise<void>
  readOutbox: () => Promise<OutboxEntry[]>
  acknowledge: (entry: OutboxEntry) => Promise<void>
  // A day another device changed, or undefined when any day may have changed.
  onChanged: (dayId?: string) => void
  // Connected. Changes made before this moment were not announced here.
  onReady: () => void
}

class RequestFailed extends Error {
  readonly rejected: boolean
  readonly dormant: boolean
  readonly retryMs: number
  constructor(status: number, code: string | undefined, retryAfter: string | null) {
    super(`Live updates request failed (${code ?? status}).`)
    this.rejected = code === 'event_rejected'
    // No relay here, or no access to the folder: wait for the app to return or
    // reconnect instead of asking again on a timer.
    this.dormant = this.rejected || code === 'relay_unavailable' || [401, 403, 404, 405].includes(status)
    this.retryMs = (Number(retryAfter) || 0) * 1000
  }
}
// The workspace moved on. Nothing of this connection may continue.
class Outdated extends Error {}

const backoff = (failures: number, retryMs = 0) => Math.max(retryMs, Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(failures, 6)))

export const startLiveUpdates = ({
  target, authorizedFetch, assertCurrent, readOutbox, acknowledge, onChanged, onReady,
}: LiveUpdatesDeps) => {
  const stopped = new AbortController()
  let connection: { abort: AbortController; socket?: WebSocket } | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let connectFailures = 0
  // Set when asking again soon cannot help; cleared by `resume`.
  let dormant = false
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  let publishFailures = 0
  let publishing = false
  let publishAgain = false

  const assertUsable = async () => {
    try { await assertCurrent() } catch { throw new Outdated() }
    if (stopped.signal.aborted) throw new Outdated()
  }
  const request = async (body: object, signal: AbortSignal) => {
    await assertUsable()
    const response = await authorizedFetch(API, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XmlHttpRequest' },
      body: JSON.stringify({ provider: target.provider, folder: target.folder, sender, ...body }),
    })
    if (response.ok) return response
    const { code } = await response.json().catch(() => ({})) as { code?: string }
    throw new RequestFailed(response.status, code, response.headers.get('Retry-After'))
  }

  const publish = ({ event }: OutboxEntry) => {
    if (event.type === 'inventory-invalidated') return request({ action: 'invalidate', revision: event.revision }, stopped.signal)
    const { dayId, item, revision, deleted } = event
    return request({ action: 'publish', dayId, item, revision, deleted }, stopped.signal)
  }
  // A failed announcement only delays other devices until their next check. It
  // never touches the upload it describes.
  const flush = async (): Promise<void> => {
    if (stopped.signal.aborted || dormant || !navigator.onLine) return
    // A retry is already due, possibly at a time the server asked for. It reads
    // the whole outbox, so a change queued meanwhile waits for it.
    if (publishTimer !== undefined) return
    // The running pass may have read the outbox before this change was queued.
    if (publishing) { publishAgain = true; return }
    publishing = true
    try {
      do {
        publishAgain = false
        for (const entry of await readOutbox()) {
          try { await publish(entry) } catch (error) {
            // Refused for good. It must not hold back the ones after it.
            if (!(error instanceof RequestFailed && error.rejected)) throw error
            console.warn('[Live updates] notice refused', { item: entry.item })
          }
          if (stopped.signal.aborted) return
          await acknowledge(entry)
        }
        publishFailures = 0
      } while (publishAgain)
    } catch (error) {
      if (stopped.signal.aborted || error instanceof Outdated) return
      if (error instanceof RequestFailed && error.dormant) { dormant = true; return }
      const retryMs = error instanceof RequestFailed ? error.retryMs : 0
      publishTimer = setTimeout(flushNow, backoff(publishFailures++, retryMs))
    } finally {
      publishing = false
    }
  }
  const flushNow = () => {
    clearTimeout(publishTimer)
    publishTimer = undefined
    void flush()
  }

  const disconnect = () => {
    clearTimeout(reconnectTimer)
    clearInterval(heartbeat)
    const previous = connection
    connection = null
    previous?.abort.abort()
    previous?.socket?.close()
  }
  const connect = async () => {
    disconnect()
    if (stopped.signal.aborted || !navigator.onLine || document.visibilityState !== 'visible') return
    const own: NonNullable<typeof connection> = { abort: new AbortController() }
    connection = own
    const reconnect = (delay: number) => {
      if (connection !== own) return
      disconnect()
      reconnectTimer = setTimeout(() => { void connect() }, delay)
    }
    try {
      const { ticket } = await (await request({ action: 'subscribe' }, own.abort.signal)).json() as { ticket: string }
      if (connection !== own) return
      const url = new URL(API, window.location.origin)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('provider', target.provider)
      url.searchParams.set('ticket', ticket)
      const socket = new WebSocket(url)
      own.socket = socket
      let heardAt = Date.now()
      socket.onmessage = ({ data }: MessageEvent<string>) => {
        if (connection !== own) return
        heardAt = Date.now()
        if (data === 'pong') return
        let event: { type?: string; dayId?: unknown }
        try { event = JSON.parse(data) as typeof event } catch { return }
        if (event.type === 'ready') {
          connectFailures = 0
          onReady()
        } else if (event.type === 'inventory-invalidated') onChanged()
        else if (event.type === 'day-changed' && typeof event.dayId === 'string' && isValidDayId(event.dayId)) onChanged(event.dayId)
      }
      socket.onclose = ({ code }) => reconnect(code === RENEW_ACCESS ? 0 : backoff(connectFailures++))
      heartbeat = setInterval(() => {
        // A connection the network dropped silently never reports it.
        if (Date.now() - heardAt > SILENCE_MS) reconnect(backoff(connectFailures++))
        else if (socket.readyState === WebSocket.OPEN) socket.send('ping')
      }, PING_MS)
    } catch (error) {
      if (connection !== own || error instanceof Outdated) return
      if (error instanceof RequestFailed && error.dormant) { dormant = true; disconnect(); return }
      reconnect(backoff(connectFailures++, error instanceof RequestFailed ? error.retryMs : 0))
    }
  }

  // Returning to the app or the network tries again at once, also after the
  // relay was missing.
  const resume = () => {
    dormant = false
    void connect()
    flushNow()
  }
  window.addEventListener('online', resume)
  window.addEventListener('offline', disconnect)
  window.addEventListener('pageshow', resume)
  window.addEventListener('pagehide', disconnect)
  document.addEventListener('visibilitychange', resume)
  resume()

  return {
    flush,
    stop: () => {
      stopped.abort()
      disconnect()
      clearTimeout(publishTimer)
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', disconnect)
      window.removeEventListener('pageshow', resume)
      window.removeEventListener('pagehide', disconnect)
      document.removeEventListener('visibilitychange', resume)
    },
  }
}
