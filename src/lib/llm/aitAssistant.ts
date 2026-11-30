import { useEffect } from 'react'
import { create } from 'zustand'
import { fixedWorkspacesEnabled } from '../deploymentPolicy'
import { workspaceIdForRole } from '../workspaceRegistry'
import { getWorkspaceProviders, useWorkspaceStore } from '../workspaceRuntime'
import { useSyncStore } from '../../store/useSyncStore'
import { describeAitAssistantModel, type AitAssistantModel } from './aitAssistantModels'

export type AitAssistantChoice = 'managed' | 'custom' | null
type AssistantStatus = { model: string | null; models: AitAssistantModel[]; expiresAt: number | null }
export const useAitAssistantStore = create<AssistantStatus>(() => ({ model: null, models: [], expiresAt: null }))

const isCurrent = (state: AssistantStatus) => Boolean(state.model && state.expiresAt && state.expiresAt > Date.now() + 30_000)
const csrfHeaders = { 'X-Requested-With': 'XmlHttpRequest' }
let loading: Promise<AssistantStatus> | null = null

const readStatus = async () => {
  const response = await fetch('/api/ait-assistant/status', { cache: 'no-store' })
  if (!response.ok) return useAitAssistantStore.getState()
  const { model, models, expiresAt } = await response.json() as AssistantStatus
  const legacyModels = model ? [{ ...describeAitAssistantModel(model), efforts: [] }] : []
  return { model, models: models ?? legacyModels, expiresAt }
}

const refreshAssistant = () => {
  if (!fixedWorkspacesEnabled()) return Promise.resolve(useAitAssistantStore.getState())
  loading ??= (async () => {
    const status = await readStatus()
    useAitAssistantStore.setState(status)
    const registry = useWorkspaceStore.getState().registry
    if (!status.model || isCurrent(status) || !registry) return status

    // Both notebooks may have their own sign-ins. Prefer Team, then reuse an
    // approved Personal sign-in if that is the only one this browser has.
    for (const role of ['team', 'personal'] as const) {
      const { oneDriveState, oneDriveAuth } = getWorkspaceProviders(workspaceIdForRole(registry, role))
      try {
        if (!(await oneDriveState.getOneDriveState()).connected) continue
        // The regular OneDrive refresh attaches an assistant cookie if its
        // server-verified Microsoft account is on the deployment allowlist.
        await oneDriveAuth.getOneDriveAccessToken(true)
        const signedIn = await readStatus()
        if (!isCurrent(signedIn)) continue
        useAitAssistantStore.setState(signedIn)
        return signedIn
      } catch {
        // A temporary sync or account error can leave the other sign-in usable.
      }
    }
    return status
  })().catch(() => useAitAssistantStore.getState()).finally(() => { loading = null })
  return loading
}

export const useAitAssistantSignIn = () => {
  const registry = useWorkspaceStore((state) => state.registry)
  const connected = useSyncStore((state) => state.status.connected)
  const account = useSyncStore((state) => state.status.accountEmail)
  useEffect(() => {
    if (!fixedWorkspacesEnabled()) return
    const refresh = () => { void refreshAssistant() }
    refresh()
    window.addEventListener('online', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('online', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [registry, connected, account])
}

export const aitAssistantSelected = (state: AssistantStatus, choice: AitAssistantChoice, directReady: boolean) =>
  Boolean(state.model && (choice === 'managed' || (choice !== 'custom' && state.expiresAt && !directReady)))

export const fetchAitAssistant: typeof fetch = async (input, init) => {
  const status = useAitAssistantStore.getState()
  const session = isCurrent(status) ? status : await refreshAssistant()
  if (!isCurrent(session)) {
    return Response.json({ error: { message: 'Connect OneDrive with your AIT work email.' } }, { status: 401 })
  }
  const headers = new Headers(init?.headers)
  headers.delete('Authorization')
  headers.set('X-Requested-With', csrfHeaders['X-Requested-With'])
  const response = await fetch(input, { ...init, headers, credentials: 'same-origin' })
  if (response.status === 401) useAitAssistantStore.setState({ expiresAt: null })
  if (response.status === 422) void refreshAssistant()
  return response
}

export const approvePersonalAitContext = () => {
  const key = 'rivolo.ait-assistant.personal-context'
  try {
    if (localStorage.getItem(key) === 'approved') return true
  } catch { /* Continue with a prompt if storage is unavailable. */ }
  if (!window.confirm('AIT Assistant sends your prompt and relevant Personal notes through AIT’s service to OpenAI. Send this chat to AIT Assistant?')) return false
  try { localStorage.setItem(key, 'approved') } catch { /* This confirmation still applies to the current send. */ }
  return true
}
