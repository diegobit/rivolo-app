import { redirectToProviderSignIn } from './providerSignInRedirect'
import { getOneDriveState, updateOneDriveState } from './oneDriveState'
import { createAccessTokenCache, createAuthorizedFetch, parseApiError, type TokenPayload } from './syncAuth'
import { lazy } from './lazy'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import { connectionHeaders } from './connectionSlot'
import { isWorkspaceRegistered } from './workspaceRegistry'

const ONEDRIVE_AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
const ONEDRIVE_API = 'https://graph.microsoft.com/v1.0'
const ONEDRIVE_SCOPE = 'offline_access User.Read Files.ReadWrite.All'
const ONEDRIVE_OAUTH_STORAGE = 'onedrive.oauth'
const SIGN_IN_LIFETIME = 10 * 60_000

type OneDriveOAuthSession = {
  codeVerifier: string
  state: string
  createdAt: number
  // The workspace that started sign-in. The callback completes into it.
  workspaceId?: string
  // The account, connection and folder that sign-in was started for.
  targetGeneration?: number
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

export type OneDriveConfig = {
  clientId: string
  // Whether this deployment also lets agents use OneDrive notebooks.
  agentAccess: boolean
}

// Null when this deployment has no Microsoft app. An unreachable server throws.
export const readOneDriveConfig = async (): Promise<OneDriveConfig | null> => {
  const response = await fetch('/api/onedrive/config', { cache: 'no-store' })
  if (response.ok) {
    const payload = (await response.json().catch(() => null)) as Partial<OneDriveConfig> | null
    return payload?.clientId ? { clientId: payload.clientId, agentAccess: payload.agentAccess === true } : null
  }
  const error = await parseApiError(response, 'OneDrive could not be reached.')
  if (response.status === 404 || (error as { code?: string }).code === 'NOT_CONFIGURED') return null
  throw error
}

const getOneDriveClientId = async () => {
  const config = await readOneDriveConfig()
  if (!config) throw new Error('OneDrive sync is not configured.')
  return config.clientId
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

export const cancelPendingOneDriveAuth = () => {
  clearOAuthSession()
}

const fetchOneDriveAccount = async (accessToken: string) => {
  const response = await fetch(`${ONEDRIVE_API}/me?$select=id,displayName,mail,userPrincipalName`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    throw new Error('Connected, but OneDrive account details could not be loaded.')
  }
  const account = (await response.json()) as OneDriveAccount
  if (!account.id) throw new Error('OneDrive did not return an account ID.')
  return account
}

const startAuth = async (targetGeneration: number, workspaceId?: string) => {
  const clientId = await getOneDriveClientId()
  const codeVerifier = createCodeVerifier()
  const codeChallenge = await createCodeChallenge(codeVerifier)
  const state = createRandomToken()
  saveOAuthSession({ codeVerifier, state, createdAt: Date.now(), targetGeneration, ...(workspaceId ? { workspaceId } : {}) })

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

  await redirectToProviderSignIn(`${ONEDRIVE_AUTH}?${params.toString()}`)
}

const exchangeAuthorizationCode = async (code: string, codeVerifier: string, workspaceId?: string) => {
  const response = await fetch('/api/onedrive/exchange', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
      ...connectionHeaders(workspaceId),
    },
    body: JSON.stringify({ code, codeVerifier }),
  })
  if (!response.ok) throw await parseApiError(response, 'OneDrive connect failed.')
  return (await response.json()) as TokenPayload
}

// The workspace that started the sign-in waiting for this tab's callback.
export const getPendingOneDriveAuthWorkspaceId = () => loadOAuthSession()?.workspaceId ?? LEGACY_WORKSPACE_ID

// StrictMode replays the callback effect; both runs share one exchange.
let completion: { code: string; state: string | null; promise: Promise<string | null> } | null = null

export type OneDriveAuthState = {
  getOneDriveState: typeof getOneDriveState
  updateOneDriveState: typeof updateOneDriveState
}

// Each workspace has its own Microsoft sign-in, so its own access token cache
// and one refresh at a time.
export const createOneDriveAuth = ({ getOneDriveState, updateOneDriveState }: OneDriveAuthState, workspaceId?: string) => {
  const { getAccessToken: getOneDriveAccessToken, setToken } = createAccessTokenCache('onedrive', workspaceId, {
    label: 'OneDrive',
    recordedAccount: async () => (await getOneDriveState()).accountId,
    accountOf: async (accessToken) => (await fetchOneDriveAccount(accessToken)).id,
    disconnect: () => updateOneDriveState({ connected: false }),
  })

  const disconnectOneDriveAuth = async () => {
    try {
      await fetch('/api/onedrive/disconnect', {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
      }).catch(() => undefined)
    } finally {
      setToken(null)
    }
  }

  const assertRegistered = async () => {
    if (!(await isWorkspaceRegistered(workspaceId ?? LEGACY_WORKSPACE_ID))) {
      throw new Error('This workspace was deleted. OneDrive was not connected.')
    }
  }

  const assertGeneration = async (started: number | undefined) => {
    const state = await getOneDriveState()
    if (state.targetGeneration !== started) throw new Error('OneDrive settings changed during sign-in. Please connect again.')
    return state
  }

  // Resolves with the verified Microsoft account, or null when it could not be read.
  const completeAuth = async (code: string, returnedState: string | null): Promise<string | null> => {
    const oauthSession = loadOAuthSession()
    if (!oauthSession || typeof oauthSession.createdAt !== 'number' || Date.now() - oauthSession.createdAt > SIGN_IN_LIFETIME) {
      throw new Error('OneDrive login expired. Please try again.')
    }
    if (returnedState !== oauthSession.state) throw new Error('OneDrive auth state mismatch.')
    if ((oauthSession.workspaceId ?? LEGACY_WORKSPACE_ID) !== (workspaceId ?? LEGACY_WORKSPACE_ID)) {
      throw new Error('This OneDrive login was started for another workspace. Please try again.')
    }
    clearOAuthSession()

    await assertRegistered()
    const before = await assertGeneration(oauthSession.targetGeneration)
    const token = await exchangeAuthorizationCode(code, oauthSession.codeVerifier, workspaceId)
    const account = await fetchOneDriveAccount(token.accessToken).catch(() => null)
    await assertRegistered()
    await assertGeneration(oauthSession.targetGeneration)
    setToken(token)
    // Without the account, the folder must be verified again before any sync.
    await updateOneDriveState({
      connected: true,
      accountId: account?.id ?? null,
      accountEmail: account ? account.mail ?? account.userPrincipalName : null,
      accountName: account?.displayName ?? null,
      ...(account && account.id === before.accountId ? {} : { folderId: null, targetMessage: null, lastSyncAt: null }),
    })
    return account?.id ?? null
  }

  const isOneDriveConnected = async () => {
    const state = await getOneDriveState()
    return state.connected
  }

  const completeOneDriveAuth = (code: string, state: string | null) => {
    if (completion?.code === code && completion.state === state) return completion.promise
    const promise = completeAuth(code, state)
    completion = { code, state, promise }
    return promise
  }

  return {
    startOneDriveAuth: async () => startAuth((await getOneDriveState()).targetGeneration, workspaceId),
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
