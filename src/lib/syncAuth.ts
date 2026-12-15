type ApiErrorPayload = {
  code?: string
  message?: string
}

// Provider endpoints report errors as JSON { message, code? }. Use the
// caller's message for missing or malformed responses.
export const parseApiError = async (response: Response, fallback: string) => {
  const payload = (await response.json().catch(() => null)) as ApiErrorPayload | null
  const error = new Error(payload?.message || fallback)
  ;(error as Error & { code?: string }).code = payload?.code
  return error
}

export type TokenPayload = { accessToken: string; expiresAt: number }

// One cache per provider. Replacing the sign-in invalidates outstanding
// requests, including their cleanup handlers.
export const createAccessTokenCache = (
  provider: 'dropbox' | 'google-drive',
  { label, disconnect }: { label: string; disconnect: () => Promise<unknown> },
) => {
  let token: TokenPayload | null = null
  let pending: Promise<string> | null = null
  let generation = 0
  const setToken = (next: TokenPayload | null) => {
    generation++
    token = next
    pending = null
  }
  const refresh = async (started: number) => {
    const assertCurrent = () => {
      if (started !== generation) throw new Error(`${label} sign-in changed during refresh.`)
    }
    const disconnectIfCurrent = async () => {
      assertCurrent()
      token = null
      await disconnect()
    }
    const response = await fetch(`/api/${provider}/token`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'XmlHttpRequest' },
    })
    if (!response.ok) {
      if (response.status === 401) await disconnectIfCurrent()
      throw await parseApiError(response, `${label} authorization failed.`)
    }
    const next = await response.json() as TokenPayload
    assertCurrent()
    token = next
    return next.accessToken
  }
  const getAccessToken = async (forceRefresh = false) => {
    if (pending) return pending
    if (!forceRefresh && token && Date.now() < token.expiresAt - 60_000) return token.accessToken
    const started = generation
    pending = refresh(started).finally(() => {
      if (started === generation) pending = null
    })
    return pending
  }
  return { getAccessToken, setToken }
}

// Shared by dropboxAuth.ts and googleDriveAuth.ts: both wrap every API call
// with a bearer token and retry exactly once on a 401 after a forced token
// refresh. Only the token getter differs between providers.
export const createAuthorizedFetch = (getAccessToken: (forceRefresh?: boolean) => Promise<string>) => {
  return async (input: string, init: RequestInit = {}, retry = true): Promise<Response> => {
    const token = await getAccessToken()
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    const response = await fetch(input, { ...init, headers })
    if (response.status === 401 && retry) {
      const refreshedToken = await getAccessToken(true)
      headers.set('Authorization', `Bearer ${refreshedToken}`)
      return fetch(input, { ...init, headers })
    }
    return response
  }
}
