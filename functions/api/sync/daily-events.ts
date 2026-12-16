import { isDailyProvider, isDayId, isReference, missingDayRevision, openDailyNotebook, RejectedEvent, roomName, type DailyProvider } from '../../_lib/dailyNotebook'
import { dropboxAllowedOrigins, type DropboxOAuthEnv } from '../../_lib/dropboxOAuth'
import { googleAllowedOrigins, type GoogleOAuthEnv } from '../../_lib/googleOAuth'
import { oneDriveAllowedOrigins, type OneDriveOAuthEnv } from '../../_lib/oneDriveOAuth'
import { decryptToken, encryptToken, jsonResponse, validateMutationRequest } from '../../_lib/tokenCookie'

// Live updates are optional. Without the DAILY_EVENTS binding every request
// answers `relay_unavailable`, and devices keep syncing by polling.
type Env = DropboxOAuthEnv & GoogleOAuthEnv & OneDriveOAuthEnv & { DAILY_EVENTS?: DurableObjectNamespace }
type Body = Partial<Record<'provider' | 'folder' | 'action' | 'sender' | 'dayId' | 'item' | 'revision' | 'deleted', unknown>>
type Ticket = { room: string; sender: string; expires: number }

const TICKET_MS = 60_000
const isToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value)
const isRevision = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512

const allowedOrigins = (env: Env, provider: DailyProvider) =>
  provider === 'dropbox' ? dropboxAllowedOrigins(env) : provider === 'onedrive' ? oneDriveAllowedOrigins(env) : googleAllowedOrigins(env)
const encryptionKey = (env: Env, provider: DailyProvider) =>
  provider === 'dropbox' ? env.DROPBOX_TOKEN_ENCRYPTION_KEY
    : provider === 'onedrive' ? env.ONEDRIVE_TOKEN_ENCRYPTION_KEY : env.GOOGLE_TOKEN_ENCRYPTION_KEY
// Named apart from the sign-in cookies, so neither can stand in for the other.
const ticketKey = (env: Env, provider: DailyProvider) => `rivolo-daily-events-v1:${provider}:${encryptionKey(env, provider)}`

class RelayUnreachable extends Error {}
const unreachable = () => jsonResponse({ code: 'relay_unreachable' }, 503)
const unavailable = () => jsonResponse({ code: 'relay_unavailable' }, 503)
const rejected = (status: 400 | 403) => jsonResponse({ code: 'event_rejected' }, status)

const reachRoom = async (rooms: DurableObjectNamespace, room: string, path: string, init?: RequestInit) => {
  let response: Response | null = null
  try { response = await rooms.get(rooms.idFromName(room)).fetch(`https://room${path}`, init) } catch { /* Reported below. */ }
  if (!response || response.status >= 500) throw new RelayUnreachable()
  return response
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const body = await request.json().catch(() => null) as Body | null
  if (!body || !isDailyProvider(body.provider) || !isReference(body.folder, body.provider) || !isToken(body.sender)) return rejected(400)
  const { provider, folder, sender, action } = body as Body & { provider: DailyProvider; folder: string; sender: string }
  const invalid = validateMutationRequest(request, allowedOrigins(env, provider))
  if (invalid) return jsonResponse({ message: invalid }, 403)
  const rooms = env.DAILY_EVENTS
  if (!rooms || !encryptionKey(env, provider)) return unavailable()
  const authorization = request.headers.get('Authorization')
  if (!authorization?.startsWith('Bearer ') || authorization.length > 16_384) return jsonResponse({ message: 'Provider authorization required.' }, 401)

  try {
    const notebook = await openDailyNotebook(provider, folder, authorization)
    const room = await roomName(provider, notebook)
    const publish = async (event: object) => {
      await reachRoom(rooms, room, '/publish', { method: 'POST', body: JSON.stringify(event) })
      return new Response(null, { status: 204 })
    }
    if (action === 'subscribe') {
      await reachRoom(rooms, room, '/health')
      const ticket: Ticket = { room, sender, expires: Date.now() + TICKET_MS }
      return jsonResponse({ ticket: await encryptToken(JSON.stringify(ticket), ticketKey(env, provider)) })
    }
    if (action === 'invalidate' && isToken(body.revision)) {
      return await publish({ type: 'inventory-invalidated', revision: body.revision, sender })
    }
    if (action !== 'publish' || !isDayId(body.dayId) || !isReference(body.item, provider) || !isRevision(body.revision)) return rejected(400)
    const { dayId, item, revision } = body
    const file = await notebook.findDay(dayId, item)
    // The cloud decides what is announced. The writer is told too when the
    // day is no longer the way it left it.
    if (file) return await publish({ type: 'day-changed', dayId, ...file, sender: file.revision === revision ? sender : '' })
    return await publish({ type: 'day-changed', dayId, revision: await missingDayRevision(dayId, item, revision), sender: body.deleted === true ? sender : '' })
  } catch (error) {
    if (error instanceof RejectedEvent) return rejected(403)
    if (error instanceof RelayUnreachable) return unreachable()
    if (!(error instanceof Response)) return jsonResponse({ message: 'Could not reach the cloud notebook.' }, 503)
    const retryAfter = error.headers.get('Retry-After')
    return jsonResponse({ message: 'Could not verify access to the cloud notebook.' },
      [401, 403, 404, 429].includes(error.status) ? error.status : 503, retryAfter ? { 'Retry-After': retryAfter } : {})
  }
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const url = new URL(request.url)
  const provider = url.searchParams.get('provider')
  const origin = request.headers.get('Origin')
  if (!isDailyProvider(provider) || !origin || ![url.origin, ...allowedOrigins(env, provider)].includes(origin)) return new Response(null, { status: 403 })
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426 })
  if (!env.DAILY_EVENTS || !encryptionKey(env, provider)) return unavailable()
  const value = url.searchParams.get('ticket') ?? ''
  const decrypted = value.length <= 2048 ? await decryptToken(value, ticketKey(env, provider)) : null
  const ticket = decrypted ? JSON.parse(decrypted) as Ticket : null
  if (!ticket || ticket.expires <= Date.now()) return new Response(null, { status: 401 })
  try {
    return await reachRoom(env.DAILY_EVENTS, ticket.room, '/connect', { headers: { Upgrade: 'websocket', 'X-Sender': ticket.sender } })
  } catch {
    return unreachable()
  }
}
