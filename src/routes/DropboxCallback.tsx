import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { getPendingAuthWorkspaceId } from '../lib/workspaceProviders'
import { cancelProviderSignIn, failProviderSignIn, finishProviderSignIn, markProviderExchange, providerSignInAttempt, getWorkspaceProviders, isActiveWorkspace, openWorkspaceForCallback } from '../lib/workspaceRuntime'
import { useDropboxStore } from '../store/useDropboxStore'
import { useSyncStore } from '../store/useSyncStore'

export default function DropboxCallback() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { loadState: loadDropboxState } = useDropboxStore()
  const loadSyncState = useSyncStore((state) => state.loadState)
  const errorParam = searchParams.get('error_description') ?? searchParams.get('error')
  const code = searchParams.get('code')
  const state = searchParams.get('state')
  const initialError = errorParam ? `Dropbox auth failed: ${errorParam}` : code ? null : 'Missing Dropbox authorization code.'
  const [status, setStatus] = useState(initialError ? 'Dropbox connection could not be completed.' : 'Connecting to Dropbox...')
  const [error, setError] = useState<string | null>(initialError)
  // Read once, before completion clears the pending sign-in.
  const [workspaceId] = useState(() => getPendingAuthWorkspaceId('dropbox'))
  const [attemptId] = useState(() => providerSignInAttempt('dropbox'))

  useEffect(() => {
    if (initialError || !code) {
      // Nothing was exchanged, so the previous sign-in still holds.
      cancelProviderSignIn('dropbox', attemptId)
      return
    }

    void (async () => {
      let exchangeId: string | null = null
      let signInSettled = false
      try {
        await openWorkspaceForCallback(workspaceId)
        // Sync stays paused wherever the sign-in is shared until this
        // exchange confirms the account, even if another tab finished first.
        exchangeId = markProviderExchange('dropbox', attemptId)
        const verifiedAccount = await getWorkspaceProviders(workspaceId).dropboxAuth.completeDropboxAuth(code, state)
        finishProviderSignIn('dropbox', exchangeId, verifiedAccount)
        signInSettled = true
        await getWorkspaceProviders(workspaceId).sync.setActiveProviderId('dropbox')
        if (isActiveWorkspace(workspaceId)) {
          await loadDropboxState()
          await loadSyncState()
        }
        setStatus('Dropbox connected. Redirecting...')
        navigate('/settings', { replace: true })
      } catch (err) {
        if (exchangeId === null) cancelProviderSignIn('dropbox', attemptId)
        else if (!signInSettled) failProviderSignIn('dropbox', exchangeId)
        setError(err instanceof Error ? err.message : 'Dropbox connect failed.')
      }
    })()
  }, [attemptId, code, initialError, loadDropboxState, loadSyncState, navigate, state, workspaceId])

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-slate-600">Dropbox Connect</h2>
      <p className="mt-3 text-sm text-slate-500">{error ?? status}</p>
      {!error && (
        <p className="mt-2 text-xs text-slate-400">You can close this tab if it does not redirect.</p>
      )}
    </section>
  )
}
