// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onRequestGet, onRequestPost } from '../../functions/api/sync/daily-events'
import { DailyEvents } from '../../workers/daily-events'

// Owns the relay's rules that need a clock or a chosen provider answer. The
// same code runs in Cloudflare's runtime in `npm run test:events-runtime`.
describe('a notebook room', () => {
  const socket = (sender: string, expires: number) => ({ deserializeAttachment: () => ({ sender, expires }), send: vi.fn(), close: vi.fn() })
  const room = (sockets: object[]) => {
    const stored = new Map<string, unknown>(), setAlarm = vi.fn()
    vi.stubGlobal('WebSocketRequestResponsePair', class {})
    const state = { setWebSocketAutoResponse: () => {}, getWebSockets: () => sockets,
      storage: { get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value) }, setAlarm } }
    return { setAlarm, room: new DailyEvents(state as never) }
  }
  afterEach(() => vi.unstubAllGlobals())

  it('closes connections whose access expired, when publishing and on its alarm', async () => {
    const reader = socket('reader', Date.now() + 60_000), expired = socket('expired', Date.now() - 1)
    const { room: events, setAlarm } = room([reader, expired])
    await events.fetch(new Request('https://room/publish', { method: 'POST', body: JSON.stringify({ type: 'day-changed', item: 'a', revision: 'r1', sender: 'writer' }) }))
    expect(reader.send).toHaveBeenCalledOnce()
    expect(expired.send).not.toHaveBeenCalled()
    expect(expired.close).toHaveBeenCalledWith(4001, 'Renew access')
    await events.alarm()
    expect(reader.close).not.toHaveBeenCalled()
    expect(setAlarm).toHaveBeenCalledWith(reader.deserializeAttachment().expires)
  })

  it('refuses messages sent straight from a browser', () => {
    const reader = socket('reader', Date.now() + 60_000)
    room([reader]).room.webSocketMessage(reader as never)
    expect(reader.close).toHaveBeenCalledWith(1008, expect.any(String))
  })
})

describe('the endpoint', () => {
  const published: { room: string; event: Record<string, unknown> }[] = []
  const env = {
    GOOGLE_TOKEN_ENCRYPTION_KEY: 'key', ONEDRIVE_TOKEN_ENCRYPTION_KEY: 'key', DROPBOX_TOKEN_ENCRYPTION_KEY: 'key',
    DAILY_EVENTS: { idFromName: (name: string) => name, get: (room: string) => ({ fetch: async (_url: string, init?: RequestInit) => {
      if (init?.body) published.push({ room, event: JSON.parse(String(init.body)) as Record<string, unknown> })
      return new Response(null, { status: 204 })
    } }) },
  }
  const post = (body: object, headers = {}) => onRequestPost({ env, request: new Request('https://rivolo.test/api/sync/daily-events', {
    method: 'POST', body: JSON.stringify({ sender: 'writer', action: 'publish', dayId: '2026-10-01', revision: 'r1', ...body }),
    headers: { Authorization: 'Bearer secret', Origin: 'https://rivolo.test', 'X-Requested-With': 'XmlHttpRequest', ...headers },
  }) } as never)
  const answer = (provider: (url: string) => Response) => vi.stubGlobal('fetch', vi.fn(async (url: string) => provider(url)))
  beforeEach(() => { published.length = 0 })
  afterEach(() => vi.unstubAllGlobals())

  const driveFolder = { id: 'folder', mimeType: 'application/vnd.google-apps.folder', appProperties: { rivoloDailySource: 'source' } }
  const driveDay = { id: 'day', name: '2026-10-01.md', parents: ['folder'], headRevisionId: 'r1', appProperties: { rivoloNotebook: 'folder', rivoloDay: '2026-10-01' } }
  const google = { provider: 'google-drive', folder: 'folder', item: 'day' }

  it('announces the revision in the cloud, and tells the writer too when it is newer', async () => {
    answer((url) => Response.json(url.includes('/files/folder') ? driveFolder : { ...driveDay, headRevisionId: 'r2' }))
    expect((await post({ ...google, note: 'Private text' })).status).toBe(204)
    expect(published[0].event).toEqual({ type: 'day-changed', dayId: '2026-10-01', item: 'day', revision: 'r2', sender: '' })
  })

  it.each([
    ['another notebook', { appProperties: { rivoloNotebook: 'other', rivoloDay: '2026-10-01' } }],
    ['another folder', { parents: ['elsewhere'] }],
    ['another day', { name: '2026-10-02.md', appProperties: { rivoloNotebook: 'folder', rivoloDay: '2026-10-02' } }],
  ])('refuses a Drive file from %s', async (_name, change) => {
    answer((url) => Response.json(url.includes('/files/folder') ? driveFolder : { ...driveDay, ...change }))
    const response = await post(google)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'event_rejected' })
    expect(published).toEqual([])
  })

  it('puts a OneDrive folder in one room however its drive ID is spelled', async () => {
    const drive = (driveId: string) => (url: string) => url.includes(':/2026/10/2026-10-01.md')
      ? Response.json({ id: 'file', eTag: 'r1', file: {}, parentReference: { driveId } })
      : Response.json({ id: 'ABC!1', folder: {}, parentReference: { driveId } })
    const onedrive = { provider: 'onedrive', item: '/drives/d/items/file' }
    answer(drive('ABC')); await post({ ...onedrive, folder: '/drives/ABC/items/ABC!1' })
    answer(drive('abc')); await post({ ...onedrive, folder: '/drives/abc/items/ABC!1' })
    expect(published).toHaveLength(2)
    expect(published[0].room).toBe(published[1].room)
  })

  it('passes on when a busy provider asks to wait, and never reads that as a missing file', async () => {
    answer(() => new Response(null, { status: 429, headers: { 'Retry-After': '17' } }))
    const response = await post(google)
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('17')
    expect(published).toEqual([])
  })

  it.each([
    ['a day that does not exist', { ...google, dayId: '2026-02-30' }, {}, 400],
    ['an item from another provider', { ...google, item: 'id:dropbox' }, {}, 400],
    ['another site', google, { Origin: 'https://other.test' }, 403],
    ['no token', google, { Authorization: '' }, 401],
  ])('refuses %s', async (_name, body, headers, status) => {
    answer(() => Response.json(driveFolder))
    expect((await post(body, headers)).status).toBe(status)
    expect(published).toEqual([])
  })

  it('does not open a connection for another site', async () => {
    const request = new Request('https://rivolo.test/api/sync/daily-events?provider=dropbox&ticket=x', { headers: { Origin: 'https://other.test', Upgrade: 'websocket' } })
    expect((await onRequestGet({ env, request } as never)).status).toBe(403)
  })
})
