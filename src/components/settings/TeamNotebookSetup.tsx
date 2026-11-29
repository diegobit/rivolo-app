import { useId, useState } from 'react'
import type { TeamNotebookDefault } from '../../lib/deploymentPolicy'
import { validateOneDriveTarget } from '../../lib/oneDrive'
import { claimPrimaryTabForSync } from '../../lib/tabSyncCoordinator'
import { buttonPrimary, buttonSecondary } from '../../lib/ui'
import {
  findNotebookTargetConflict,
  getActiveWorkspaceId,
  getWorkspaceProviders,
  isActiveWorkspace,
} from '../../lib/workspaceRuntime'

type TeamNotebookSetupProps = {
  // The deployment's Team folder, or null when it names none: then the
  // person enters the folder link first.
  notebook: TeamNotebookDefault | null
  online: boolean
}

// First connection of the Team workspace to the deployment's shared OneDrive
// folder. Other providers and folders stay available in the list below.
export default function TeamNotebookSetup({ notebook, online }: TeamNotebookSetupProps) {
  const defaultFolder = notebook?.folder ?? ''
  const [folder, setFolder] = useState(defaultFolder)
  const [draft, setDraft] = useState(defaultFolder)
  const [editing, setEditing] = useState(!defaultFolder)
  const [status, setStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const formId = useId()
  const customFolder = Boolean(folder) && folder !== defaultFolder

  const connect = async () => {
    setStatus(null)
    if (!online) {
      setStatus('Connect to the internet to link the Team notebook.')
      return
    }
    const blocked = claimPrimaryTabForSync()
    if (blocked) {
      setStatus(blocked)
      return
    }
    setBusy(true)
    // Team is the workspace shown now; a switch during the checks below must
    // not move this folder or sign-in to the other one.
    const teamId = getActiveWorkspaceId()
    const { oneDriveState, oneDriveAuth } = getWorkspaceProviders(teamId)
    try {
      const target = validateOneDriveTarget(folder)
      const conflict = await findNotebookTargetConflict('onedrive', target, teamId)
      if (conflict) throw new Error(conflict)
      if (!isActiveWorkspace(teamId)) throw new Error('Open Team to connect its notebook.')
      await oneDriveState.updateOneDriveFilePath(target)
      // Microsoft sign-in redirects back and completes into Team's own credential.
      await oneDriveAuth.startOneDriveAuth()
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not connect the Team notebook.')
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 rounded-xl bg-slate-50 p-3">
      <div>
        <p className="text-sm font-semibold text-slate-700">{notebook?.label ?? 'Team notebook'}</p>
        <p className="mt-1 text-sm text-slate-600">
          Sign in with your work Microsoft account to load and sync the team notes.
        </p>
        {customFolder && (
          <p className="mt-1 break-all text-xs text-slate-500">Folder: {folder}</p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonPrimary} disabled={busy || !folder} onClick={() => void connect()}>
          {busy ? 'Opening Microsoft sign-in…' : 'Connect Team OneDrive'}
        </button>
        {defaultFolder && (
          <button
            type="button"
            className={buttonSecondary}
            aria-expanded={editing}
            aria-controls={formId}
            onClick={() => setEditing((open) => !open)}
          >
            Edit OneDrive folder
          </button>
        )}
      </div>
      {editing && (
        <form
          id={formId}
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault()
            setStatus(null)
            try {
              setFolder(validateOneDriveTarget(draft))
              setEditing(false)
            } catch (error) {
              setStatus(error instanceof Error ? error.message : 'Enter a OneDrive folder link or path.')
            }
          }}
        >
          <label className="block text-sm font-medium text-slate-700">
            OneDrive folder link or path
            <input
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              className="mt-1 block min-h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--theme-accent-rgb)/0.42)]"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={buttonSecondary}>Use this folder</button>
            {defaultFolder && (
              <button
                type="button"
                className={buttonSecondary}
                onClick={() => {
                  setDraft(defaultFolder)
                  setFolder(defaultFolder)
                  setEditing(false)
                }}
              >
                Use the team default
              </button>
            )}
          </div>
        </form>
      )}
      {status && <p role="alert" className="text-sm text-rose-600">{status}</p>}
    </div>
  )
}
