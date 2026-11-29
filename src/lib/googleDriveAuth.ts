import {
  getGoogleDriveState,
  markGoogleDriveLocalDirty,
  updateGoogleDriveState,
} from './googleDriveState'
import { createAuthorizedFetch, parseApiError } from './syncAuth'
import { lazy } from './lazy'
import { connectionHeaders } from './connectionSlot'
import { createSignInAccountCheck } from './signInAccountCheck'

const GOOGLE_IDENTITY_SCRIPT = 'https://accounts.google.com/gsi/client'
const ACCESS_TOKEN_REFRESH_BUFFER = 60_000

type GoogleCodeResponse = {
  code?: string
  error?: string
  error_description?: string
}

type GoogleCodeClient = {
  requestCode: () => void
}

type GoogleIdentityApi = {
  accounts: {
    oauth2: {
      initCodeClient: (config: {
        client_id: string
        scope: string
        ux_mode: 'popup'
        prompt: string
        callback: (response: GoogleCodeResponse) => void
        error_callback: (error: { type?: string }) => void
      }) => GoogleCodeClient
    }
  }
}

type TokenPayload = {
  accessToken: string
  expiresAt: number
}

type GoogleDriveUser = {
  permissionId?: string
  displayName?: string
  emailAddress?: string
}

declare global {
  interface Window {
    google?: GoogleIdentityApi
  }
}

let preparePromise: Promise<void> | null = null
let googleClientId: string | null = null

const loadGoogleIdentityScript = async () => {
  if (window.google?.accounts.oauth2) return
  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${GOOGLE_IDENTITY_SCRIPT}"]`)
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true })
      existing.addEventListener('error', () => reject(new Error('Google sign-in could not load.')), {
        once: true,
      })
      return
    }
    const script = document.createElement('script')
    script.src = GOOGLE_IDENTITY_SCRIPT
    script.async = true
    script.defer = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Google sign-in could not load.'))
    document.head.append(script)
  })
  if (!window.google?.accounts.oauth2) throw new Error('Google sign-in is unavailable.')
}

const loadGoogleClientId = async () => {
  const response = await fetch('/api/google-drive/config', { cache: 'no-store' })
  if (!response.ok) throw await parseApiError(response, 'Google Drive sync is not configured.')
  const payload = (await response.json()) as { clientId?: string }
  if (!payload.clientId) throw new Error('Google Drive sync is not configured.')
  googleClientId = payload.clientId
}

export const prepareGoogleDriveAuth = () => {
  preparePromise ??= Promise.all([loadGoogleIdentityScript(), loadGoogleClientId()])
    .then(() => undefined)
    .catch((error) => {
      preparePromise = null
      throw error
    })
  return preparePromise
}

const exchangeAuthorizationCode = async (code: string, workspaceId?: string) => {
  const response = await fetch('/api/google-drive/exchange', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XmlHttpRequest',
      ...connectionHeaders(workspaceId),
    },
    body: JSON.stringify({ code }),
  })
  if (!response.ok) throw await parseApiError(response, 'Google Drive connect failed.')
  return (await response.json()) as TokenPayload
}

const fetchGoogleDriveUser = async (accessToken: string) => {
  const response = await fetch('https://www.googleapis.com/drive/v3/about?fields=user', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) throw new Error('Connected, but Google account details could not be loaded.')
  const payload = (await response.json()) as { user?: GoogleDriveUser }
  return payload.user ?? {}
}

export type GoogleDriveAuthState = {
  getGoogleDriveState: typeof getGoogleDriveState
  updateGoogleDriveState: typeof updateGoogleDriveState
  markGoogleDriveLocalDirty: typeof markGoogleDriveLocalDirty
}

// Google sign-in completes in a popup inside the calling workspace. Each
// workspace has its own sign-in, so its own access token cache.
export const createGoogleDriveAuth = ({ getGoogleDriveState, updateGoogleDriveState, markGoogleDriveLocalDirty }: GoogleDriveAuthState, workspaceId?: string) => {
  let memoryToken: TokenPayload | null = null
  const accountCheck = createSignInAccountCheck({
    label: 'Google Drive',
    recordedAccount: async () => (await getGoogleDriveState()).accountId,
    accountOf: async (accessToken) => (await fetchGoogleDriveUser(accessToken)).permissionId ?? null,
    disconnect: () => updateGoogleDriveState({ connected: false }),
  })
  const startGoogleDriveAuth = () => {
    if (!googleClientId || !window.google?.accounts.oauth2) {
      throw new Error('Google sign-in is still loading. Try again.')
    }

    // Resolves with the verified Google account, or null when it could not be read.
    return new Promise<string | null>((resolve, reject) => {
      const client = window.google!.accounts.oauth2.initCodeClient({
        client_id: googleClientId!,
        scope: 'https://www.googleapis.com/auth/drive.file',
        ux_mode: 'popup',
        prompt: 'consent',
        callback: (response) => {
          if (!response.code) {
            reject(new Error(response.error_description || response.error || 'Google authorization was cancelled.'))
            return
          }
          void exchangeAuthorizationCode(response.code, workspaceId)
            .then(async (token) => {
              memoryToken = token
              accountCheck.trust()
              const current = await getGoogleDriveState()
              // A new credential may belong to another account than the last
              // one; until it is read, the account is unknown.
              await updateGoogleDriveState({ connected: true, accountId: null, accountEmail: null, accountName: null })
              let verified: string | null = null
              try {
                const user = await fetchGoogleDriveUser(token.accessToken)
                await updateGoogleDriveState({
                  accountId: user.permissionId ?? null,
                  accountEmail: user.emailAddress ?? null,
                  accountName: user.displayName ?? null,
                })
                verified = user.permissionId ?? null
              } catch {
                // Account metadata is optional; the Drive grant itself is enough to sync.
              }
              if (!current.lastRemoteVersion) {
                await markGoogleDriveLocalDirty()
              }
              return verified
            })
            .then(resolve, reject)
        },
        error_callback: (error) => {
          reject(
            new Error(
              error.type === 'popup_closed'
                ? 'Google authorization was cancelled.'
                : 'Google authorization popup could not open.',
            ),
          )
        },
      })
      client.requestCode()
    })
  }

  const getGoogleDriveAccessToken = async (forceRefresh = false) => {
    if (
      !forceRefresh &&
      memoryToken &&
      Date.now() < memoryToken.expiresAt - ACCESS_TOKEN_REFRESH_BUFFER
    ) {
      return memoryToken.accessToken
    }

    const response = await fetch('/api/google-drive/token', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
    })
    if (!response.ok) {
      if (response.status === 401) {
        memoryToken = null
        await updateGoogleDriveState({ connected: false })
      }
      throw await parseApiError(response, 'Google Drive authorization failed.')
    }
    const token = (await response.json()) as TokenPayload
    await accountCheck.check(token.accessToken)
    memoryToken = token
    return memoryToken.accessToken
  }

  const authorizedGoogleDriveFetch = createAuthorizedFetch(getGoogleDriveAccessToken)

  // Google revokes a grant for the whole account. `keepGrant` leaves it for
  // another workspace that still syncs with the same Google account.
  const disconnectGoogleDriveAuth = async (options: { keepGrant?: boolean } = {}) => {
    try {
      await fetch('/api/google-drive/disconnect', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XmlHttpRequest', ...connectionHeaders(workspaceId) },
        body: JSON.stringify({ keepGrant: options.keepGrant === true }),
      }).catch(() => undefined)
    } finally {
      memoryToken = null
      accountCheck.forget()
    }
  }

  return { startGoogleDriveAuth, getGoogleDriveAccessToken, authorizedGoogleDriveFetch, disconnectGoogleDriveAuth }
}

export const {
  startGoogleDriveAuth, getGoogleDriveAccessToken, authorizedGoogleDriveFetch, disconnectGoogleDriveAuth,
} = createGoogleDriveAuth({
  getGoogleDriveState: lazy(() => getGoogleDriveState),
  updateGoogleDriveState: lazy(() => updateGoogleDriveState),
  markGoogleDriveLocalDirty: lazy(() => markGoogleDriveLocalDirty),
})
