import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { getPendingAuthWorkspaceId } from '../lib/workspaceProviders'
import { cancelPendingDropboxAuth } from '../lib/dropboxAuth'
import { isWorkspaceRegistered } from '../lib/workspaceRegistry'
import { getWorkspaceProviders, isActiveWorkspace, settingsPathForCallback } from '../lib/workspaceRuntime'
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

  useEffect(() => {
    if (initialError || !code) {
      return
    }

    void (async () => {
      try {
        // Dropbox is connected from Settings only. The callback returns to
        // that workspace's Settings without changing the Timeline's notebook.
        if (!(await isWorkspaceRegistered(workspaceId))) {
          cancelPendingDropboxAuth()
          const notice = 'This workspace was deleted, so Dropbox was not connected.'
          setStatus(notice)
          navigate('/settings?tab=workspaces#settings-sync', {
            replace: true,
            state: { notice },
          })
          return
        }
        const returnPath = await settingsPathForCallback(workspaceId)
        await getWorkspaceProviders(workspaceId).dropboxAuth.completeDropboxAuth(code, state)
        if (!(await isWorkspaceRegistered(workspaceId))) {
          const notice = 'This workspace was deleted, so Dropbox was not connected.'
          setStatus(notice)
          navigate(returnPath, { replace: true, state: { notice } })
          return
        }
        await getWorkspaceProviders(workspaceId).sync.setActiveProviderId('dropbox')
        if (isActiveWorkspace(workspaceId)) {
          await loadDropboxState()
          await loadSyncState()
        }
        setStatus('Dropbox connected. Redirecting...')
        navigate(returnPath, { replace: true })
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Dropbox connect failed.'
        if (await isWorkspaceRegistered(workspaceId).catch(() => true) === false) {
          const returnPath = await settingsPathForCallback(workspaceId).catch(() => '/settings?tab=workspaces#settings-sync')
          setStatus(message)
          navigate(returnPath, { replace: true, state: { notice: message } })
          return
        }
        setError(message)
      }
    })()
  }, [code, initialError, loadDropboxState, loadSyncState, navigate, state, workspaceId])

  return (
    <section className="settings-card mx-3 sm:mx-0">
      <h2 className="text-sm font-semibold text-slate-600">Dropbox Connect</h2>
      <p className="mt-3 text-sm text-slate-500">{error ?? status}</p>
      {!error && (
        <p className="mt-2 text-xs text-slate-400">You can close this tab if it does not redirect.</p>
      )}
    </section>
  )
}
