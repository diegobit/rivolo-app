import { getOneDriveState, updateOneDriveState } from './oneDriveState'
import { createAuthorizedFetch, parseApiError } from './syncAuth'
import { lazy } from './lazy'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { connectionHeaders, connectionSlot } from './connectionSlot'
import { createSignInAccountCheck } from './signInAccountCheck'

const ONEDRIVE_AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
const ONEDRIVE_API = 'https://graph.microsoft.com/v1.0'
const ONEDRIVE_SCOPE = 'offline_access User.Read Files.ReadWrite.All'
const ONEDRIVE_OAUTH_STORAGE = 'onedrive.oauth'
const ACCESS_TOKEN_REFRESH_BUFFER = 60_000

type TokenPayload = {
  accessToken: string
  expiresAt: number
}

type ExchangePayload = TokenPayload & { alsoConnected?: string[] }

// What a completed sign-in connected: its account, and which other
// workspaces received their own copy of it.
export type OneDriveSignIn = { account: string | null; alsoConnected: string[] }

type OneDriveOAuthSession = {
  codeVerifier: string
  state: string
  createdAt: number
  // The workspace that started sign-in. The callback completes into it.
  workspaceId?: string
}

type OneDriveAccount = {
  id: string
  mail: string | null
  userPrincipalName: string
  displayName: string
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

const getOneDriveClientId = async () => {
  const response = await fetch('/api/onedrive/config', { cache: 'no-store' })
  if (!response.ok) throw await parseApiError(response, 'OneDrive sync is not configured.')
  const payload = (await response.json().catch(() => null)) as { clientId?: string } | null
  if (!payload?.clientId) {
    throw new Error('OneDrive authentication API is unavailable. For local development, run npm run dev:cloud and open http://localhost:8788.')
  }
  return payload.clientId
}

const getOneDriveRedirectUri = () => `${window.location.origin}/auth/onedrive/callback`

const saveOAuthSession = (payload: OneDriveOAuthSession) => {
  sessionStorage.setItem(ONEDRIVE_OAUTH_STORAGE, JSON.stringify(payload))
}

const loadOAuthSession = () => {
  const stored = sessionStorage.getItem(ONEDRIVE_OAUTH_STORAGE)
  if (!stored) return null
  try {
    return JSON.parse(stored) as OneDriveOAuthSession
  } catch {
    return null
  }
}

const clearOAuthSession = () => {
  sessionStorage.removeItem(ONEDRIVE_OAUTH_STORAGE)
}

const fetchOneDriveAccount = async (accessToken: string) => {
  const response = await fetch(`${ONEDRIVE_API}/me?$select=id,displayName,mail,userPrincipalName`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    throw new Error('Connected, but OneDrive account details could not be loaded.')
  }
  return (await response.json()) as OneDriveAccount
}

// `beforeRedirect` receives the OAuth state, so a caller can bind its own
// request to this sign-in and no other.
const startAuth = async (workspaceId?: string, beforeRedirect?: (state: string) => void) => {
  const clientId = await getOneDriveClientId()
  const codeVerifier = createCodeVerifier()
  const codeChallenge = await createCodeChallenge(codeVerifier)
  const state = createRandomToken()
  saveOAuthSession({ codeVerifier, state, createdAt: Date.now(), ...(workspaceId ? { workspaceId } : {}) })
  beforeRedirect?.(state)

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: getOneDriveRedirectUri(),
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
    scope: ONEDRIVE_SCOPE,
    state,
  })

  window.location.assign(`${ONEDRIVE_AUTH}?${params.toString()}`)
}

// `alsoConnect` names further workspaces that receive the same sign-in.
const exchangeAuthorizationCode = async (code: string, codeVerifier: string, workspaceId?: string, alsoConnect: string[] = []) => {
  const response = await fetch('/api/onedrive/exchange', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
      ...connectionHeaders(workspaceId),
    },
    body: JSON.stringify({ code, codeVerifier, ...(alsoConnect.length ? { alsoConnect: alsoConnect.map((id) => connectionSlot(id)) } : {}) }),
  })
  if (!response.ok) throw await parseApiError(response, 'OneDrive connect failed.')
  return (await response.json()) as ExchangePayload
}

// The workspace that started the sign-in waiting for this tab's callback.
export const getPendingOneDriveAuthWorkspaceId = () => loadOAuthSession()?.workspaceId ?? LEGACY_WORKSPACE_ID

let completion: { code: string; state: string | null; promise: Promise<OneDriveSignIn> } | null = null

export type OneDriveAuthState = {
  getOneDriveState: typeof getOneDriveState
  updateOneDriveState: typeof updateOneDriveState
}

// Each workspace has its own Microsoft sign-in, so its own access token cache
// and one refresh at a time.
export const createOneDriveAuth = ({ getOneDriveState, updateOneDriveState }: OneDriveAuthState, workspaceId?: string) => {
  let memoryToken: TokenPayload | null = null
  let tokenRefresh: Promise<string> | null = null
  const accountCheck = createSignInAccountCheck({
    label: 'OneDrive',
    recordedAccount: async () => (await getOneDriveState()).accountId,
    accountOf: async (accessToken) => (await fetchOneDriveAccount(accessToken)).id,
    disconnect: () => updateOneDriveState({ connected: false }),
  })

  const refreshOneDriveAccessToken = async () => {
    const response = await fetch('/api/onedrive/token', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
    })
    if (!response.ok) {
      if (response.status === 401) {
        memoryToken = null
        await updateOneDriveState({ connected: false })
      }
      throw await parseApiError(response, 'OneDrive authorization failed.')
    }
    const token = (await response.json()) as TokenPayload
    await accountCheck.check(token.accessToken)
    memoryToken = token
    return memoryToken.accessToken
  }

  const disconnectOneDriveAuth = async () => {
    try {
      await fetch('/api/onedrive/disconnect', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
      }).catch(() => undefined)
    } finally {
      memoryToken = null
      accountCheck.forget()
    }
  }

  // Resolves with the verified Microsoft account, or null when it could not be read.
  const completeAuth = async (code: string, returnedState: string | null, alsoConnect: string[]): Promise<OneDriveSignIn> => {
    const oauthSession = loadOAuthSession()
    if (!oauthSession || typeof oauthSession.createdAt !== 'number' ||
        typeof oauthSession.codeVerifier !== 'string' || !oauthSession.state ||
        Date.now() - oauthSession.createdAt > 10 * 60_000) {
      throw new Error('OneDrive login expired. Please try again.')
    }
    if (returnedState !== oauthSession.state) {
      throw new Error('OneDrive auth state mismatch.')
    }
    clearOAuthSession()

    const { alsoConnected: slots = [], ...token } = await exchangeAuthorizationCode(code, oauthSession.codeVerifier, workspaceId, alsoConnect)
    const alsoConnected = alsoConnect.filter((id) => slots.includes(connectionSlot(id)))
    memoryToken = token
    accountCheck.trust()
    const previous = await getOneDriveState()
    await updateOneDriveState({ connected: true })
    try {
      const account = await fetchOneDriveAccount(token.accessToken)
      await updateOneDriveState({
        accountId: account.id,
        accountEmail: account.mail ?? account.userPrincipalName,
        accountName: account.displayName,
        ...(previous?.accountId !== account.id ? { folderId: null, migrationSource: null, migrationStatus: 'pending' as const,
          migrationMessage: null, lastRemoteRev: null, lastPushedHash: null, mergeBaseContent: null, lastSyncAt: null } : {}),
      })
      return { account: account.id, alsoConnected }
    } catch {
      // Resolve account identity before using account-scoped daily baselines.
      await updateOneDriveState({ accountId: null, folderId: null, migrationStatus: 'pending', migrationMessage: 'Reconnect OneDrive to verify the Microsoft account before syncing.' })
      return { account: null, alsoConnected }
    }
  }

  const getOneDriveAccessToken = async (forceRefresh = false) => {
    if (
      !forceRefresh &&
      memoryToken &&
      Date.now() < memoryToken.expiresAt - ACCESS_TOKEN_REFRESH_BUFFER
    ) {
      return memoryToken.accessToken
    }
    // Requests that start together share one refresh instead of each rotating
    // the refresh cookie.
    tokenRefresh ??= refreshOneDriveAccessToken()
      .finally(() => { tokenRefresh = null })
    return tokenRefresh
  }

  const isOneDriveConnected = async () => {
    const state = await getOneDriveState()
    return state.connected
  }

  const completeOneDriveAuth = (code: string, state: string | null, alsoConnect: string[] = []) => {
    if (completion?.code === code && completion.state === state) return completion.promise
    const promise = completeAuth(code, state, alsoConnect)
    completion = { code, state, promise }
    return promise
  }

  return {
    startOneDriveAuth: (beforeRedirect?: (state: string) => void) => startAuth(workspaceId, beforeRedirect),
    getOneDriveAccessToken,
    authorizedOneDriveFetch: createAuthorizedFetch(getOneDriveAccessToken),
    disconnectOneDriveAuth,
    isOneDriveConnected,
    completeOneDriveAuth,
  }
}

export const {
  startOneDriveAuth, getOneDriveAccessToken, authorizedOneDriveFetch, isOneDriveConnected, completeOneDriveAuth, disconnectOneDriveAuth,
} = createOneDriveAuth({
  getOneDriveState: lazy(() => getOneDriveState),
  updateOneDriveState: lazy(() => updateOneDriveState),
})
