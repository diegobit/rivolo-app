// Provider-agnostic helpers for storing an OAuth refresh token in an encrypted,
// HttpOnly cookie so it never reaches JS-readable client storage. Each provider
// supplies its own cookie name, path, and encryption secret via CookieConfig.

export type CookieConfig = {
  name: string
  path: string
  secret: string
  maxAgeSeconds: number
  tokenPayloadKey?: 'token' | 'refreshToken'
  sameSite?: 'Strict' | 'Lax'
}

type CookiePayload = {
  version: 1
  token?: string
  refreshToken?: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const bytesToBase64Url = (bytes: Uint8Array) => {
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const base64UrlToBytes = (value: string) => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = '='.repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(`${normalized}${padding}`)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

const getEncryptionKey = async (secret: string) => {
  if (!secret) throw new Error('Missing token encryption key.')
  const keyBytes = await crypto.subtle.digest('SHA-256', encoder.encode(secret))
  return crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export const encryptToken = async (
  token: string,
  secret: string,
  tokenPayloadKey: CookieConfig['tokenPayloadKey'] = 'token',
) => {
  const key = await getEncryptionKey(secret)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const payload: CookiePayload = { version: 1, [tokenPayloadKey]: token }
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(JSON.stringify(payload)),
  )
  return `${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`
}

export const decryptToken = async (
  value: string,
  secret: string,
  tokenPayloadKey: CookieConfig['tokenPayloadKey'] = 'token',
) => {
  try {
    const [ivValue, encryptedValue, extra] = value.split('.')
    if (!ivValue || !encryptedValue || extra) return null
    const key = await getEncryptionKey(secret)
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlToBytes(ivValue) },
      key,
      base64UrlToBytes(encryptedValue),
    )
    const payload = JSON.parse(decoder.decode(decrypted)) as Partial<CookiePayload>
    const token = payload[tokenPayloadKey]
    return payload.version === 1 && typeof token === 'string' ? token : null
  } catch {
    return null
  }
}

export type CookieReadResult =
  | { status: 'absent' }
  | { status: 'malformed' }
  | { status: 'value'; value: string }

export const readCookieResult = (request: Request, name: string): CookieReadResult => {
  const cookie = request.headers.get('Cookie')
  if (!cookie) return { status: 'absent' }
  for (const part of cookie.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== name) continue
    try {
      return {
        status: 'value',
        value: decodeURIComponent(part.slice(separator + 1).trim()),
      }
    } catch {
      return { status: 'malformed' }
    }
  }
  return { status: 'absent' }
}

export const readCookie = (request: Request, name: string) => {
  const result = readCookieResult(request, name)
  return result.status === 'value' ? result.value : null
}

const cookieAttributes = (
  request: Request,
  path: string,
  sameSite: CookieConfig['sameSite'] = 'Strict',
) => {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return `Path=${path}; HttpOnly; SameSite=${sameSite}${secure}`
}

export const createTokenCookieHeader = async (
  request: Request,
  config: CookieConfig,
  token: string,
) => {
  const encrypted = await encryptToken(token, config.secret, config.tokenPayloadKey)
  return `${config.name}=${encodeURIComponent(encrypted)}; Max-Age=${config.maxAgeSeconds}; ${cookieAttributes(request, config.path, config.sameSite)}`
}

export const clearTokenCookieHeader = (request: Request, config: CookieConfig) =>
  `${config.name}=; Max-Age=0; ${cookieAttributes(request, config.path, config.sameSite)}`

export const readStoredToken = async (request: Request, config: CookieConfig) => {
  const encrypted = readCookie(request, config.name)
  return encrypted ? decryptToken(encrypted, config.secret, config.tokenPayloadKey) : null
}

export const jsonResponse = (payload: unknown, status = 200, headers: HeadersInit = {}) => {
  const responseHeaders = new Headers(headers)
  responseHeaders.set('Content-Type', 'application/json')
  responseHeaders.set('Cache-Control', 'no-store')
  return new Response(JSON.stringify(payload), { status, headers: responseHeaders })
}

// A refused authorization code (expired, already used, or a verifier that does
// not match) says nothing about the sign-in this browser already holds, so the
// stored credential stays. It answers 400, not 401: clients read 401 as a lost
// sign-in and mark the notebook disconnected.
export const codeExchangeFailure = (provider: string, publicError: { status: number; code: string; message: string }) =>
  publicError.status === 401
    ? jsonResponse({ code: 'AUTH_CODE_REJECTED', message: `The ${provider} sign-in did not finish. Try connecting again.` }, 400)
    : jsonResponse(publicError, publicError.status)

// Reject cross-origin and non-XHR requests to state-changing endpoints (CSRF).
export const validateMutationRequest = (request: Request, allowedOrigins: string[]) => {
  const requestOrigin = request.headers.get('Origin')
  const allowed = new Set([new URL(request.url).origin, ...allowedOrigins])
  if (!requestOrigin || !allowed.has(requestOrigin)) {
    return 'Origin is not allowed.'
  }
  if (request.headers.get('X-Requested-With') !== 'XmlHttpRequest') {
    return 'Missing CSRF request header.'
  }
  return null
}

// Each workspace keeps its own provider credential. The original notebook
// keeps the base cookie name; another workspace names its slot in this header.
export const CONNECTION_HEADER = 'X-Rivolo-Connection'
const CONNECTION_SLOT = /^[A-Za-z0-9_-]{1,64}$/

// '' is the original notebook's slot.
export const isConnectionSlot = (value: unknown): value is string =>
  value === '' || (typeof value === 'string' && CONNECTION_SLOT.test(value))

export const cookieConfigForSlot = (config: CookieConfig, slot: string): CookieConfig =>
  slot ? { ...config, name: `${config.name}__${slot}` } : config

// The cookie config for the slot this request names, or a 400 response.
export const requestCookieConfig = (request: Request, config: CookieConfig): CookieConfig | Response => {
  const slot = request.headers.get(CONNECTION_HEADER) ?? ''
  if (!isConnectionSlot(slot)) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: 'Invalid sync connection.' }, 400)
  }
  return cookieConfigForSlot(config, slot)
}
