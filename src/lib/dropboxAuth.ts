import { redirectToProviderSignIn } from './providerSignInRedirect'
import { getDropboxState, updateDropboxState } from './dropboxState'
import { createAuthorizedFetch, parseApiError } from './syncAuth'

const DROPBOX_AUTH = 'https://www.dropbox.com/oauth2/authorize'
const DROPBOX_API = 'https://api.dropboxapi.com/2'
const DROPBOX_SCOPE = 'files.content.read files.content.write files.metadata.read account_info.read'
const DROPBOX_OAUTH_STORAGE = 'dropbox.oauth'
const ACCESS_TOKEN_REFRESH_BUFFER = 60_000

type TokenPayload = {
  accessToken: string
  expiresAt: number
}

type DropboxOAuthSession = {
  codeVerifier: string
  state: string
  createdAt: number
}

type DropboxAccount = {
  account_id: string
  email: string
  name: {
    display_name: string
  }
}

let memoryToken: TokenPayload | null = null

const encoder = new TextEncoder()

const toBase64Url = (value: ArrayBuffer | Uint8Array) => {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const createRandomToken = () =>
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : toBase64Url(crypto.getRandomValues(new Uint8Array(16)))

const createCodeVerifier = () => toBase64Url(crypto.getRandomValues(new Uint8Array(64)))

const createCodeChallenge = async (verifier: string) => {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(verifier))
  return toBase64Url(digest)
}

const getDropboxClientId = async () => {
  const response = await fetch('/api/dropbox/config', { cache: 'no-store' })
  if (!response.ok) throw await parseApiError(response, 'Dropbox sync is not configured.')
  const payload = (await response.json()) as { clientId?: string }
  if (!payload.clientId) throw new Error('Dropbox sync is not configured.')
  return payload.clientId
}

const getDropboxRedirectUri = () => `${window.location.origin}/auth/dropbox/callback`

const saveOAuthSession = (payload: DropboxOAuthSession) => {
  sessionStorage.setItem(DROPBOX_OAUTH_STORAGE, JSON.stringify(payload))
}

const loadOAuthSession = () => {
  const stored = sessionStorage.getItem(DROPBOX_OAUTH_STORAGE)
  if (!stored) return null
  try {
    return JSON.parse(stored) as DropboxOAuthSession
  } catch {
    return null
  }
}

const clearOAuthSession = () => {
  sessionStorage.removeItem(DROPBOX_OAUTH_STORAGE)
}

const fetchDropboxAccount = async (accessToken: string) => {
  const response = await fetch(`${DROPBOX_API}/users/get_current_account`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    throw new Error('Connected, but Dropbox account details could not be loaded.')
  }
  return (await response.json()) as DropboxAccount
}

export const startDropboxAuth = async () => {
  const clientId = await getDropboxClientId()
  const codeVerifier = createCodeVerifier()
  const codeChallenge = await createCodeChallenge(codeVerifier)
  const state = createRandomToken()
  saveOAuthSession({ codeVerifier, state, createdAt: Date.now() })

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: getDropboxRedirectUri(),
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    token_access_type: 'offline',
    scope: DROPBOX_SCOPE,
    state,
  })

  await redirectToProviderSignIn(`${DROPBOX_AUTH}?${params.toString()}`)
}

const exchangeAuthorizationCode = async (code: string, codeVerifier: string) => {
  const response = await fetch('/api/dropbox/exchange', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
    },
    body: JSON.stringify({ code, codeVerifier }),
  })
  if (!response.ok) throw await parseApiError(response, 'Dropbox connect failed.')
  const token = (await response.json()) as TokenPayload & { accountId: string }
  if (typeof token.accountId !== 'string' || !token.accountId.trim()) {
    throw new Error('Dropbox did not return an account ID. Please reconnect.')
  }
  memoryToken = token
  return token
}

export const completeDropboxAuth = async (code: string, returnedState: string | null) => {
  const oauthSession = loadOAuthSession()
  if (!oauthSession) {
    throw new Error('Dropbox login expired. Please try again.')
  }
  if (returnedState !== oauthSession.state) {
    throw new Error('Dropbox auth state mismatch.')
  }
  clearOAuthSession()

  const token = await exchangeAuthorizationCode(code, oauthSession.codeVerifier)
  await updateDropboxState({
    connected: true,
    accountId: token.accountId,
    accountEmail: null,
    accountName: null,
  })

  // Only display labels depend on the optional profile lookup.
  const account = await fetchDropboxAccount(token.accessToken).catch(() => null)
  if (account?.account_id === token.accountId) {
    await updateDropboxState({
      accountEmail: account.email,
      accountName: account.name?.display_name ?? null,
    })
  }
}

export const getDropboxAccessToken = async (forceRefresh = false) => {
  if (
    !forceRefresh &&
    memoryToken &&
    Date.now() < memoryToken.expiresAt - ACCESS_TOKEN_REFRESH_BUFFER
  ) {
    return memoryToken.accessToken
  }

  const response = await fetch('/api/dropbox/token', {
    method: 'POST',
    credentials: 'include',
    headers: { 'X-Requested-With': 'XmlHttpRequest' },
  })
  if (!response.ok) {
    if (response.status === 401) {
      memoryToken = null
      await updateDropboxState({ connected: false })
    }
    throw await parseApiError(response, 'Dropbox authorization failed.')
  }
  memoryToken = (await response.json()) as TokenPayload
  return memoryToken.accessToken
}

export const authorizedDropboxFetch = createAuthorizedFetch(getDropboxAccessToken)

export const disconnectDropboxAuth = async () => {
  try {
    await fetch('/api/dropbox/disconnect', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XmlHttpRequest' },
    }).catch(() => undefined)
  } finally {
    memoryToken = null
  }
}

export const isDropboxConnected = async () => {
  const state = await getDropboxState()
  return state.connected
}
