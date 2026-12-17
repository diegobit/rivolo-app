// One room per cloud notebook, reached only through the Pages Functions
// binding: the Worker itself has no public route. Rooms pass on which day
// changed and at which revision. They never see note text, author names or
// provider credentials.
type RoomEvent = { type: string; revision: string; sender: string; dayId?: string; item?: string }
type Connection = { sender: string; expires: number }

// A subscriber reconnects after this long, which checks its folder access again.
const CONNECTION_MS = 10 * 60_000

export class DailyEvents {
  constructor(private readonly state: DurableObjectState) {
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (path === '/health') return new Response(null, { status: 204 })
    if (path === '/connect' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') return this.connect(request)
    if (path === '/publish' && request.method === 'POST') return this.publish(await request.json() as RoomEvent)
    return new Response('Not found', { status: 404 })
  }

  private async connect(request: Request) {
    const { 0: client, 1: server } = new WebSocketPair()
    const expires = Date.now() + CONNECTION_MS
    server.serializeAttachment({ sender: request.headers.get('X-Sender') ?? '', expires } satisfies Connection)
    this.state.acceptWebSocket(server)
    const alarm = await this.state.storage.getAlarm()
    if (alarm === null || alarm > expires) await this.state.storage.setAlarm(expires)
    server.send(JSON.stringify({ type: 'ready' }))
    return new Response(null, { status: 101, webSocket: client })
  }

  private async publish(event: RoomEvent) {
    // A retried notice is dropped even after the room hibernated.
    // One entry per day, shared by its file and its absence: a file restored at
    // its old revision after a deletion is news again.
    const key = `latest:${event.dayId ?? event.type}`
    const latest = JSON.stringify([event.item?.toLowerCase() ?? null, event.revision])
    if (await this.state.storage.get(key) === latest) return new Response(null, { status: 204 })
    const message = JSON.stringify(event)
    for (const socket of this.state.getWebSockets()) {
      const { sender, expires } = socket.deserializeAttachment() as Connection
      if (expires <= Date.now()) { socket.close(4001, 'Renew access'); continue }
      if (sender === event.sender) continue
      try { socket.send(message) } catch { socket.close(1011, 'Reconnect') }
    }
    await this.state.storage.put(key, latest)
    return new Response(null, { status: 204 })
  }

  webSocketMessage(socket: WebSocket) { socket.close(1008, 'Publish through the authenticated API') }
  webSocketClose(socket: WebSocket) { socket.close() }
  webSocketError(socket: WebSocket) { socket.close(1011, 'Reconnect') }

  async alarm() {
    let next = Infinity
    for (const socket of this.state.getWebSockets()) {
      const { expires } = socket.deserializeAttachment() as Connection
      if (expires <= Date.now()) socket.close(4001, 'Renew access')
      else next = Math.min(next, expires)
    }
    if (Number.isFinite(next)) await this.state.storage.setAlarm(next)
  }
}

export default { fetch: () => new Response('Not found', { status: 404 }) }
