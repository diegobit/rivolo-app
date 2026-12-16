import { redirectToProviderSignIn } from './providerSignInRedirect'
import { getDropboxState, updateDropboxState } from './dropboxState'
import { createAccessTokenCache, createAuthorizedFetch, parseApiError, type TokenPayload } from './syncAuth'
import { lazy } from './lazy'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { connectionHeaders } from './connectionSlot'
import { isWorkspaceRegistered } from './workspaceRegistry'

const DROPBOX_AUTH = 'https://www.dropbox.com/oauth2/authorize'
const DROPBOX_API = 'https://api.dropboxapi.com/2'
const DROPBOX_SCOPE = 'files.content.read files.content.write files.metadata.read account_info.read'
const DROPBOX_OAUTH_STORAGE = 'dropbox.oauth'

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

export const cancelPendingDropboxAuth = () => {
  clearOAuthSession()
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

  await redirectToProviderSignIn(`${DROPBOX_AUTH}?${params.toString()}`)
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
  const token = (await response.json()) as TokenPayload & { accountId: string }
  if (typeof token.accountId !== 'string' || !token.accountId.trim()) {
    throw new Error('Dropbox did not return an account ID. Please reconnect.')
  }
  return token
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
  const { getAccessToken: getDropboxAccessToken, setToken } = createAccessTokenCache('dropbox', workspaceId, {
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

    const targetWorkspaceId = workspaceId ?? LEGACY_WORKSPACE_ID
    if (!(await isWorkspaceRegistered(targetWorkspaceId))) {
      throw new Error('This workspace was deleted. Dropbox was not connected.')
    }
    const token = await exchangeAuthorizationCode(code, oauthSession.codeVerifier, workspaceId)
    if (!(await isWorkspaceRegistered(targetWorkspaceId))) {
      throw new Error('This workspace was deleted. Dropbox was not connected.')
    }
    setToken(token)
    // A new credential may belong to another account than the last one.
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
    return token.accountId
  }

  const completeDropboxAuth = (code: string, returnedState: string | null) => {
    if (completion?.code === code && completion.state === returnedState) return completion.promise
    const promise = completeAuth(code, returnedState)
    completion = { code, state: returnedState, promise }
    return promise
  }

  const disconnectDropboxAuth = async () => {
    try {
      await fetch('/api/dropbox/disconnect', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
      }).catch(() => undefined)
    } finally {
      setToken(null)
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
