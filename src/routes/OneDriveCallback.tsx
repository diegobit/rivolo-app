import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { getPendingAuthWorkspaceId } from '../lib/workspaceProviders'
import { discardOneDriveSetup, finishOneDriveSetup } from '../lib/workspaceSetup'
import { cancelProviderSignIn, failProviderSignIn, finishProviderSignIn, markProviderExchange, providerSignInAttempt, getWorkspaceProviders, isActiveWorkspace, openWorkspaceForCallback } from '../lib/workspaceRuntime'
import { useOneDriveStore } from '../store/useOneDriveStore'
import { useSyncStore } from '../store/useSyncStore'

export default function OneDriveCallback() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { loadState: loadOneDriveState } = useOneDriveStore()
  const loadSyncState = useSyncStore((state) => state.loadState)
  const errorParam = searchParams.get('error_description') ?? searchParams.get('error')
  const code = searchParams.get('code')
  const state = searchParams.get('state')
  const initialError = errorParam ? `OneDrive auth failed: ${errorParam}` : code ? null : 'Missing OneDrive authorization code.'
  const [status, setStatus] = useState(initialError ? 'OneDrive connection could not be completed.' : 'Connecting to OneDrive...')
  const [error, setError] = useState<string | null>(initialError)
  // Read once, before completion clears the pending sign-in.
  const [workspaceId] = useState(() => getPendingAuthWorkspaceId('onedrive'))
  const [attemptId] = useState(() => providerSignInAttempt('onedrive'))

  useEffect(() => {
    if (initialError || !code) {
      // Nothing was exchanged, so the previous sign-in still holds.
      cancelProviderSignIn('onedrive', attemptId)
      discardOneDriveSetup()
      return
    }

    void (async () => {
      let exchangeId: string | null = null
      let signInSettled = false
      try {
        await openWorkspaceForCallback(workspaceId)
        // Sync stays paused wherever the sign-in is shared until this
        // exchange confirms the account, even if another tab finished first.
        exchangeId = markProviderExchange('onedrive', attemptId)
        const verifiedAccount = await getWorkspaceProviders(workspaceId).oneDriveAuth.completeOneDriveAuth(code, state)
        finishProviderSignIn('onedrive', exchangeId, verifiedAccount)
        signInSettled = true
        await getWorkspaceProviders(workspaceId).sync.setActiveProviderId('onedrive')
        if (isActiveWorkspace(workspaceId)) {
          await loadOneDriveState()
          await loadSyncState()
        }
        // The first-run setup returns to the timeline; Settings otherwise.
        const fromSetup = await finishOneDriveSetup(workspaceId, attemptId)
        setStatus('OneDrive connected. Redirecting...')
        navigate(fromSetup ? '/' : '/settings', { replace: true })
      } catch (err) {
        if (exchangeId === null) cancelProviderSignIn('onedrive', attemptId)
        else if (!signInSettled) failProviderSignIn('onedrive', exchangeId)
        discardOneDriveSetup()
        setError(err instanceof Error ? err.message : 'OneDrive connect failed.')
      }
    })()
  }, [attemptId, code, initialError, loadOneDriveState, loadSyncState, navigate, state, workspaceId])

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-slate-600">OneDrive Connect</h2>
      <p className="mt-3 text-sm text-slate-500">{error ?? status}</p>
      {!error && (
        <p className="mt-2 text-xs text-slate-400">You can close this tab if it does not redirect.</p>
      )}
    </section>
  )
}
