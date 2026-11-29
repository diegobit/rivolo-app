import { getDropboxState, updateDropboxState } from './dropboxState'
import { createAuthorizedFetch, parseApiError } from './syncAuth'
import { lazy } from './lazy'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { connectionHeaders } from './connectionSlot'
import { createSignInAccountCheck } from './signInAccountCheck'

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
  // The workspace that started sign-in. The callback completes into it.
  workspaceId?: string
}

type DropboxAccount = {
  account_id: string
  email: string
  name: {
    display_name: string
  }
}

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

const startAuth = async (workspaceId?: string) => {
  const clientId = await getDropboxClientId()
  const codeVerifier = createCodeVerifier()
  const codeChallenge = await createCodeChallenge(codeVerifier)
  const state = createRandomToken()
  saveOAuthSession({ codeVerifier, state, createdAt: Date.now(), ...(workspaceId ? { workspaceId } : {}) })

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

  window.location.assign(`${DROPBOX_AUTH}?${params.toString()}`)
}

const exchangeAuthorizationCode = async (code: string, codeVerifier: string, workspaceId?: string) => {
  const response = await fetch('/api/dropbox/exchange', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
      ...connectionHeaders(workspaceId),
    },
    body: JSON.stringify({ code, codeVerifier }),
  })
  if (!response.ok) throw await parseApiError(response, 'Dropbox connect failed.')
  return (await response.json()) as TokenPayload
}

// The workspace that started the sign-in waiting for this tab's callback.
export const getPendingDropboxAuthWorkspaceId = () => loadOAuthSession()?.workspaceId ?? LEGACY_WORKSPACE_ID

export type DropboxAuthState = {
  getDropboxState: typeof getDropboxState
  updateDropboxState: typeof updateDropboxState
}

// StrictMode replays the callback effect; both runs share one exchange.
let completion: { code: string; state: string | null; promise: Promise<string | null> } | null = null

// Each workspace has its own Dropbox sign-in, so its own access token cache.
export const createDropboxAuth = ({ getDropboxState, updateDropboxState }: DropboxAuthState, workspaceId?: string) => {
  let memoryToken: TokenPayload | null = null
  const accountCheck = createSignInAccountCheck({
    label: 'Dropbox',
    recordedAccount: async () => (await getDropboxState()).accountId,
    accountOf: async (accessToken) => (await fetchDropboxAccount(accessToken)).account_id,
    disconnect: () => updateDropboxState({ connected: false }),
  })

  // Resolves with the verified Dropbox account, or null when it could not be read.
  const completeAuth = async (code: string, returnedState: string | null): Promise<string | null> => {
    const oauthSession = loadOAuthSession()
    if (!oauthSession) {
      throw new Error('Dropbox login expired. Please try again.')
    }
    if (returnedState !== oauthSession.state) {
      throw new Error('Dropbox auth state mismatch.')
    }
    clearOAuthSession()

    const token = await exchangeAuthorizationCode(code, oauthSession.codeVerifier, workspaceId)
    memoryToken = token
    // A new credential may belong to another account than the last one.
    await updateDropboxState({ connected: true, accountId: null, accountEmail: null, accountName: null })
    accountCheck.trust()
    try {
      const account = await fetchDropboxAccount(token.accessToken)
      await updateDropboxState({
        accountId: account.account_id,
        accountEmail: account.email,
        accountName: account.name.display_name,
      })
      return account.account_id
    } catch {
      // Account metadata is optional; the Dropbox grant itself is enough to sync.
      return null
    }
  }

  const completeDropboxAuth = (code: string, returnedState: string | null) => {
    if (completion?.code === code && completion.state === returnedState) return completion.promise
    const promise = completeAuth(code, returnedState)
    completion = { code, state: returnedState, promise }
    return promise
  }

  const getDropboxAccessToken = async (forceRefresh = false) => {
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
      headers: { 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
    })
    if (!response.ok) {
      if (response.status === 401) {
        memoryToken = null
        await updateDropboxState({ connected: false })
      }
      throw await parseApiError(response, 'Dropbox authorization failed.')
    }
    const token = (await response.json()) as TokenPayload
    await accountCheck.check(token.accessToken)
    memoryToken = token
    return memoryToken.accessToken
  }

  const disconnectDropboxAuth = async () => {
    try {
      await fetch('/api/dropbox/disconnect', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
      }).catch(() => undefined)
    } finally {
      memoryToken = null
      accountCheck.forget()
    }
  }

  const isDropboxConnected = async () => {
    const state = await getDropboxState()
    return state.connected
  }

  return {
    startDropboxAuth: () => startAuth(workspaceId),
    completeDropboxAuth,
    getDropboxAccessToken,
    authorizedDropboxFetch: createAuthorizedFetch(getDropboxAccessToken),
    disconnectDropboxAuth,
    isDropboxConnected,
  }
}

export const {
  startDropboxAuth, completeDropboxAuth, getDropboxAccessToken, authorizedDropboxFetch, isDropboxConnected, disconnectDropboxAuth,
} = createDropboxAuth({
  getDropboxState: lazy(() => getDropboxState),
  updateDropboxState: lazy(() => updateDropboxState),
})
