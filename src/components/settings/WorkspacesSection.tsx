import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import {
  allowedColorsForWorkspace,
  canManageWorkspaces,
  canRenameOrReorderWorkspaces,
  fixedWorkspacesEnabled,
  MAX_CUSTOM_WORKSPACES,
} from '../../lib/deploymentPolicy'
import { SYNC_PROVIDER_LABELS } from '../../lib/syncState'
import { getWorkspaceProviders, useWorkspaceStore } from '../../lib/workspaceRuntime'
import {
  WORKSPACE_COLORS,
  WORKSPACE_ICONS,
  type WorkspaceColor,
  type WorkspaceIcon,
  type WorkspaceRecord,
} from '../../lib/workspaceRegistry'
import { buttonDanger, buttonPrimary, buttonSecondary } from '../../lib/ui'
import { workspaceAgentAccessDeleteWarning } from '../../lib/workspaceAgentAccess'
import WorkspaceBadge from '../workspaces/WorkspaceBadge'

const COLOR_NAMES: Record<WorkspaceColor, string> = {
  blue: 'Blue',
  green: 'Green',
  yellow: 'Yellow',
  orange: 'Orange',
  purple: 'Purple',
  teal: 'Teal',
  slate: 'Slate',
}

const ICON_NAMES: Record<WorkspaceIcon, string> = {
  person: 'Person',
  team: 'Team',
  briefcase: 'Briefcase',
  home: 'Home',
  book: 'Book',
  spark: 'Spark',
  folder: 'Folder',
  compass: 'Compass',
}

type RowStatus = { text: string; provider: string | null; connected: boolean; localDirty: boolean }

const formatSyncTime = (timestamp: number | null) => {
  if (!timestamp) return null
  const minutes = Math.round((Date.now() - timestamp) / 60_000)
  if (minutes < 1) return 'synced just now'
  if (minutes < 60) return `synced ${minutes} min ago`
  return `synced ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp)}`
}

// Reads each notebook's own sync binding, so every row stays accurate while
// only one of them is open.
const useRowStatuses = (refreshKey: unknown) => {
  const registry = useWorkspaceStore((state) => state.registry)
  const [statuses, setStatuses] = useState<Partial<Record<string, RowStatus>>>({})
  useEffect(() => {
    if (!registry) return
    let cancelled = false
    void Promise.all(registry.workspaces.map(async (workspace) => {
      const { sync } = getWorkspaceProviders(workspace.id)
      const provider = await sync.getActiveProviderId()
      if (!provider) {
        return [workspace.id, {
          text: 'On this device only',
          provider: null,
          connected: false,
          localDirty: true,
        }] as const
      }
      const status = await sync.getActiveProviderStatus()
      const label = SYNC_PROVIDER_LABELS[provider]
      if (!status.connected) {
        return [workspace.id, {
          text: `${label} · Not connected`,
          provider,
          connected: false,
          localDirty: status.localDirty,
        }] as const
      }
      const when = formatSyncTime(status.lastSyncAt)
      return [workspace.id, {
        text: when ? `${label} · ${when}` : `${label} · Connected`,
        provider,
        connected: true,
        localDirty: status.localDirty,
      }] as const
    })).then((entries) => {
      if (!cancelled) setStatuses(Object.fromEntries(entries))
    }).catch((error) => {
      console.error('[Workspaces] status failed', { error })
    })
    return () => { cancelled = true }
  }, [registry, refreshKey])
  return statuses
}

const nextUnusedColor = (workspaces: WorkspaceRecord[]): WorkspaceColor => {
  const used = new Set(workspaces.map((workspace) => workspace.color))
  return WORKSPACE_COLORS.find((color) => !used.has(color)) ?? WORKSPACE_COLORS[0]
}

const nextUnusedIcon = (workspaces: WorkspaceRecord[]): WorkspaceIcon => {
  const used = new Set(workspaces.map((workspace) => workspace.icon))
  return WORKSPACE_ICONS.find((icon) => !used.has(icon)) ?? WORKSPACE_ICONS[0]
}

const validateWorkspaceName = (value: string) => {
  const name = value.trim()
  if (!name) return 'Enter a workspace name.'
  if (name.length > 40) return 'Workspace names must be 1 to 40 characters.'
  return null
}

function WorkspaceStatus({ status }: { status?: RowStatus }) {
  if (!status) return null
  return (
    <span className={`inline-flex w-fit max-w-full items-center gap-1.5 text-xs font-medium ${
      status.connected ? 'text-green-800' : 'text-slate-600'
    }`}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
      {status.text}
    </span>
  )
}

type EnqueueWrite = <T>(task: () => Promise<T>) => Promise<T>

type WorkspaceEditorProps = {
  workspace: WorkspaceRecord
  workspaces: WorkspaceRecord[]
  index: number
  selectedWorkspaceId: string | null
  status?: RowStatus
  enqueueWrite: EnqueueWrite
  announce: (message: string) => void
  initialFocusName?: boolean
  onInitialFocusNameHandled?: () => void
  onDeleted?: (workspaceId: string, deletedIndex: number) => void
  onClose: () => void
  isWorkspaceInAgentAccess?: (workspaceKey: string) => boolean
  onBeforeDeleteWorkspace?: (workspace: WorkspaceRecord) => Promise<void>
  onDeleteWorkspace?: (workspace: WorkspaceRecord, deleteLocal: () => Promise<void>) => Promise<void>
}

function WorkspaceEditor({
  workspace,
  workspaces,
  index,
  selectedWorkspaceId,
  status,
  enqueueWrite,
  announce,
  initialFocusName = false,
  onInitialFocusNameHandled,
  onDeleted,
  onClose,
  isWorkspaceInAgentAccess,
  onBeforeDeleteWorkspace,
  onDeleteWorkspace,
}: WorkspaceEditorProps) {
  const navigate = useNavigate()
  const { search, hash } = useLocation()
  const updateWorkspace = useWorkspaceStore((state) => state.updateWorkspace)
  const reorderWorkspaces = useWorkspaceStore((state) => state.reorderWorkspaces)
  const deleteWorkspace = useWorkspaceStore((state) => state.deleteWorkspace)
  const prefix = useId()
  const [nameDraft, setNameDraft] = useState(workspace.name)
  const [nameTouched, setNameTouched] = useState(false)
  const [nameError, setNameError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [nameSaving, setNameSaving] = useState(false)
  const [colorSaving, setColorSaving] = useState(false)
  const [iconSaving, setIconSaving] = useState(false)
  const [deletePending, setDeletePending] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [optimisticColor, setOptimisticColor] = useState<WorkspaceColor | null>(null)
  const [optimisticIcon, setOptimisticIcon] = useState<WorkspaceIcon | null>(null)

  const mountedRef = useRef(true)
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null)
  const cancelDeleteRef = useRef<HTMLButtonElement | null>(null)
  const moveUpRef = useRef<HTMLButtonElement | null>(null)
  const moveDownRef = useRef<HTMLButtonElement | null>(null)
  const returnFocusToDeleteRef = useRef(false)
  const moveFocusOffsetRef = useRef<-1 | 1 | null>(null)

  const nameDraftRef = useRef(nameDraft)
  const lastWorkspaceNameRef = useRef(workspace.name)
  const requestedNameRef = useRef(workspace.name)
  const nameSeqRef = useRef(0)
  const colorSeqRef = useRef(0)
  const iconSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    nameDraftRef.current = nameDraft
  }, [nameDraft])

  useEffect(() => {
    if (workspace.name === lastWorkspaceNameRef.current) return
    const previous = lastWorkspaceNameRef.current
    lastWorkspaceNameRef.current = workspace.name
    if (requestedNameRef.current === previous) requestedNameRef.current = workspace.name
    // Do not overwrite a draft the person has already changed.
    if (nameDraftRef.current === previous) {
      nameDraftRef.current = workspace.name
      setNameDraft(workspace.name)
    }
  }, [workspace.name])

  useEffect(() => {
    if (!initialFocusName) return
    const frame = requestAnimationFrame(() => {
      nameInputRef.current?.focus({ preventScroll: true })
      onInitialFocusNameHandled?.()
    })
    return () => cancelAnimationFrame(frame)
  }, [initialFocusName, onInitialFocusNameHandled])

  useEffect(() => {
    if (confirmingDelete) {
      const frame = requestAnimationFrame(() => cancelDeleteRef.current?.focus())
      return () => cancelAnimationFrame(frame)
    }
    if (!returnFocusToDeleteRef.current) return
    returnFocusToDeleteRef.current = false
    const frame = requestAnimationFrame(() => deleteButtonRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [confirmingDelete])

  useEffect(() => {
    const offset = moveFocusOffsetRef.current
    if (offset === null) return
    const frame = requestAnimationFrame(() => {
      moveFocusOffsetRef.current = null
      const preferred = offset === -1 ? moveUpRef.current : moveDownRef.current
      const fallback = offset === -1 ? moveDownRef.current : moveUpRef.current
      const target = preferred && !preferred.disabled ? preferred : fallback
      target?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [index])

  const settingsUrl = (workspaceKey: string) => {
    const params = new URLSearchParams(search)
    params.set('tab', 'workspaces')
    params.set('workspace', workspaceKey)
    return { pathname: '/settings', search: params.toString(), hash }
  }

  const commitName = async () => {
    const error = validateWorkspaceName(nameDraft)
    if (error) {
      setNameTouched(true)
      setNameError(error)
      return
    }
    const nextName = nameDraft.trim()
    if (nextName === requestedNameRef.current) {
      setNameError(null)
      return
    }
    const seq = ++nameSeqRef.current
    requestedNameRef.current = nextName
    setNameSaving(true)
    setActionError(null)
    try {
      await enqueueWrite(() => updateWorkspace(workspace.id, { name: nextName }))
      if (!mountedRef.current || seq !== nameSeqRef.current) return
      setNameDraft((current) => (current.trim() === nextName ? nextName : current))
      setNameError(null)
    } catch (error) {
      if (seq !== nameSeqRef.current) return
      requestedNameRef.current = lastWorkspaceNameRef.current
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : 'Could not save the workspace. Try again.')
      }
    } finally {
      if (seq === nameSeqRef.current && mountedRef.current) setNameSaving(false)
    }
  }

  const effectiveColor = optimisticColor ?? workspace.color
  const effectiveIcon = optimisticIcon ?? workspace.icon

  const selectColor = (color: WorkspaceColor) => {
    if (effectiveColor === color) return
    const seq = ++colorSeqRef.current
    setOptimisticColor(color)
    setColorSaving(true)
    setActionError(null)
    void enqueueWrite(async () => {
      try {
        await updateWorkspace(workspace.id, { color })
        if (!mountedRef.current || seq !== colorSeqRef.current) return
        setOptimisticColor(null)
      } catch (error) {
        if (seq !== colorSeqRef.current) return
        if (mountedRef.current) {
          setOptimisticColor(null)
          setActionError(error instanceof Error ? error.message : 'Could not save the workspace. Try again.')
        }
      } finally {
        if (seq === colorSeqRef.current && mountedRef.current) setColorSaving(false)
      }
    })
  }

  const selectIcon = (icon: WorkspaceIcon) => {
    if (effectiveIcon === icon) return
    const seq = ++iconSeqRef.current
    setOptimisticIcon(icon)
    setIconSaving(true)
    setActionError(null)
    void enqueueWrite(async () => {
      try {
        await updateWorkspace(workspace.id, { icon })
        if (!mountedRef.current || seq !== iconSeqRef.current) return
        setOptimisticIcon(null)
      } catch (error) {
        if (seq !== iconSeqRef.current) return
        if (mountedRef.current) {
          setOptimisticIcon(null)
          setActionError(error instanceof Error ? error.message : 'Could not save the workspace. Try again.')
        }
      } finally {
        if (seq === iconSeqRef.current && mountedRef.current) setIconSaving(false)
      }
    })
  }

  const allowedColors = allowedColorsForWorkspace(workspace.key)
  const canDelete = canManageWorkspaces()
  const canRenameOrReorder = canRenameOrReorderWorkspaces()

  const move = (offset: -1 | 1) => {
    if (!canRenameOrReorder) return
    const target = index + offset
    if (target < 0 || target >= workspaces.length) return
    const orderedIds = workspaces.map((item) => item.id)
    const [moved] = orderedIds.splice(index, 1)
    orderedIds.splice(target, 0, moved)
    moveFocusOffsetRef.current = offset
    setActionError(null)
    void enqueueWrite(async () => {
      try {
        await reorderWorkspaces(orderedIds)
        if (mountedRef.current) {
          announce(`Workspace “${workspace.name}” moved ${offset === -1 ? 'up' : 'down'}.`)
        }
      } catch (error) {
        if (mountedRef.current) {
          moveFocusOffsetRef.current = null
          setActionError(error instanceof Error ? error.message : 'Could not save the workspace. Try again.')
        }
      }
    })
  }

  const inAgentAccess = isWorkspaceInAgentAccess?.(workspace.key) ?? false
  const cloudSyncedClean = Boolean(status?.connected && !status.localDirty)
  const deleteDescription = cloudSyncedClean
    ? 'Local notes on this device will be removed. Cloud files in Dropbox or Google Drive stay untouched.'
    : status?.connected && status.localDirty
      ? "This workspace has unsynced local changes that can't be recovered. Export it from Data first if you need a copy."
      : !status || status.provider
        ? "This workspace may not be fully synced. Local notes on this device will be removed and can't be recovered. Export it from Data first if you need a copy."
        : "These notes exist only on this device and can't be recovered. Export it from Data first if you need a copy."

  const closeDeleteConfirm = () => {
    if (deletePending) return
    returnFocusToDeleteRef.current = true
    setConfirmingDelete(false)
  }

  const handleDelete = async () => {
    setDeletePending(true)
    setActionError(null)
    try {
      await enqueueWrite(async () => {
        // Always check server-side Agent access before deleting, even when this
        // device's cached view says the workspace is not included.
        if (onDeleteWorkspace) {
          await onDeleteWorkspace(workspace, () => deleteWorkspace(workspace.id))
        } else {
          await onBeforeDeleteWorkspace?.(workspace)
          await deleteWorkspace(workspace.id)
        }
      })
      const remaining = useWorkspaceStore.getState().registry?.workspaces ?? []
      if (selectedWorkspaceId === workspace.id && remaining[0]) {
        navigate(settingsUrl(remaining[0].key), { replace: true })
      }
      announce(`Workspace “${workspace.name}” deleted.`)
      setConfirmingDelete(false)
      onDeleted?.(workspace.id, index)
      onClose()
    } catch (error) {
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : 'Could not delete the workspace. Try again.')
      }
    } finally {
      if (mountedRef.current) setDeletePending(false)
    }
  }

  const visibleNameError = nameTouched ? validateWorkspaceName(nameDraft) : nameError

  return (
    <div className="space-y-4 border-t border-slate-200 py-3 pl-3 pr-3 sm:pl-[58px]">
      {actionError && (
        <p role="alert" className="text-sm text-rose-600">{actionError}</p>
      )}

      <div>
        <label htmlFor={`${prefix}-name`} className="text-xs font-semibold uppercase tracking-wide text-slate-600">
          Name
        </label>
        <input
          ref={nameInputRef}
          id={`${prefix}-name`}
          value={nameDraft}
          maxLength={40}
          autoComplete="off"
          readOnly={!canRenameOrReorder}
          aria-readonly={!canRenameOrReorder}
          aria-busy={nameSaving}
          aria-invalid={Boolean(visibleNameError)}
          aria-describedby={visibleNameError ? `${prefix}-name-error` : undefined}
          className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2 text-base text-slate-700 outline-none transition focus:border-slate-400 focus-visible:ring-2 focus-visible:ring-[var(--theme-accent-muted-text)]"
          onChange={(event) => {
            setNameDraft(event.target.value)
            if (nameTouched) setNameError(validateWorkspaceName(event.target.value))
            else setNameError(null)
          }}
          onBlur={() => {
            setNameTouched(true)
            void commitName()
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            void commitName()
          }}
        />
        {visibleNameError && (
          <p id={`${prefix}-name-error`} role="alert" className="mt-1 text-xs text-rose-600">
            {visibleNameError}
          </p>
        )}
      </div>

      <fieldset aria-busy={colorSaving}>
        <legend className="text-xs font-semibold uppercase tracking-wide text-slate-600">Color</legend>
        <div className="mt-1 grid grid-cols-2 gap-1 sm:grid-cols-3">
          {allowedColors.map((color) => (
            <label
              key={color}
              className="workspace-swatch group relative inline-flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl px-2.5 text-sm text-slate-600 transition hover:bg-[var(--theme-hover)] has-[:checked]:bg-[var(--theme-surface)] has-[:checked]:font-semibold has-[:checked]:text-slate-800 has-[:checked]:shadow-sm has-[:checked]:ring-1 has-[:checked]:ring-[var(--theme-border-strong)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--theme-accent-text)]"
            >
              <input
                type="radio"
                name={`${prefix}-color`}
                value={color}
                checked={effectiveColor === color}
                onChange={() => selectColor(color)}
                className="sr-only"
              />
              <span
                aria-hidden="true"
                data-tone={color}
                className={`workspace-tone grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[var(--ws-swatch)] text-[var(--ws-swatch-mark)] ${
                  effectiveColor === color ? 'outline outline-2 outline-offset-2 outline-[var(--ws-swatch)]' : ''
                }`}
              >
                {effectiveColor === color && (
                  <svg viewBox="0 0 12 12" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m2.5 6.2 2.3 2.3 4.7-5" />
                  </svg>
                )}
              </span>
              {COLOR_NAMES[color]}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset aria-busy={iconSaving}>
        <legend className="text-xs font-semibold uppercase tracking-wide text-slate-600">Icon</legend>
        <div className="mt-1 grid grid-cols-2 gap-1 sm:grid-cols-4">
          {WORKSPACE_ICONS.map((icon) => (
            <label
              key={icon}
              className="group relative inline-flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl px-2.5 text-sm text-slate-600 transition hover:bg-[var(--theme-hover)] has-[:checked]:bg-[var(--theme-surface)] has-[:checked]:font-semibold has-[:checked]:text-slate-800 has-[:checked]:shadow-sm has-[:checked]:ring-1 has-[:checked]:ring-[var(--theme-border-strong)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--theme-accent-text)]"
            >
              <input
                type="radio"
                name={`${prefix}-icon`}
                value={icon}
                checked={effectiveIcon === icon}
                onChange={() => selectIcon(icon)}
                className="sr-only"
              />
              <WorkspaceBadge icon={icon} color={effectiveColor} size="option" />
              {ICON_NAMES[icon]}
            </label>
          ))}
        </div>
      </fieldset>

      {workspaces.length > 1 && (
        <div className="flex flex-wrap gap-2">
          <button
            ref={moveUpRef}
            type="button"
            className={`${buttonSecondary} min-h-11`}
            aria-label={`Move ${workspace.name} up`}
            disabled={!canRenameOrReorder || index === 0}
            onClick={() => move(-1)}
          >
            Move up
          </button>
          <button
            ref={moveDownRef}
            type="button"
            className={`${buttonSecondary} min-h-11`}
            aria-label={`Move ${workspace.name} down`}
            disabled={!canRenameOrReorder || index === workspaces.length - 1}
            onClick={() => move(1)}
          >
            Move down
          </button>
        </div>
      )}

      {canDelete && workspaces.length > 1 && (
        <div className="border-t border-slate-200 pt-3">
          {!confirmingDelete ? (
            <button
              ref={deleteButtonRef}
              type="button"
              className={`${buttonDanger} min-h-11`}
              disabled={deletePending}
              onClick={() => {
                returnFocusToDeleteRef.current = false
                setConfirmingDelete(true)
              }}
            >
              Delete workspace
            </button>
          ) : (
            <div
              role="alertdialog"
              aria-labelledby={`${prefix}-delete-title`}
              aria-describedby={`${prefix}-delete-description`}
              className="rounded-xl border border-rose-200 bg-rose-50 p-3"
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                event.preventDefault()
                event.stopPropagation()
                closeDeleteConfirm()
              }}
            >
              <p id={`${prefix}-delete-title`} className="text-sm font-semibold text-rose-800">
                Delete “{workspace.name}”?
              </p>
              <p id={`${prefix}-delete-description`} className="mt-1 text-xs text-rose-700">
                {deleteDescription}
              </p>
              {inAgentAccess && (
                <p className="mt-2 rounded-lg border border-rose-200 bg-rose-100 px-2.5 py-2 text-xs font-semibold text-rose-800">
                  {workspaceAgentAccessDeleteWarning(workspace.name)}
                </p>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`${buttonDanger} min-h-11`}
                  disabled={deletePending}
                  onClick={() => void handleDelete()}
                >
                  Delete from this device
                </button>
                <button
                  ref={cancelDeleteRef}
                  type="button"
                  className={`${buttonSecondary} min-h-11`}
                  disabled={deletePending}
                  onClick={closeDeleteConfirm}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

type WorkspacesSectionProps = {
  // The notebook whose sync and data the children edit. Choosing a row here
  // never changes the Timeline; its own chooser does.
  selectedWorkspaceId: string | null
  refreshKey?: string
  isWorkspaceInAgentAccess?: (workspaceKey: string) => boolean
  onBeforeDeleteWorkspace?: (workspace: WorkspaceRecord) => Promise<void>
  onDeleteWorkspace?: (workspace: WorkspaceRecord, deleteLocal: () => Promise<void>) => Promise<void>
  children?: ReactNode
}

export default function WorkspacesSection({
  selectedWorkspaceId,
  refreshKey = '',
  isWorkspaceInAgentAccess,
  onBeforeDeleteWorkspace,
  onDeleteWorkspace,
  children,
}: WorkspacesSectionProps) {
  const { search, hash } = useLocation()
  const navigate = useNavigate()
  const registry = useWorkspaceStore((state) => state.registry)
  const createWorkspace = useWorkspaceStore((state) => state.createWorkspace)
  const statuses = useRowStatuses(refreshKey)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [addName, setAddName] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [addPending, setAddPending] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const [initialFocusWorkspaceId, setInitialFocusWorkspaceId] = useState<string | null>(null)
  const [pendingRowFocusId, setPendingRowFocusId] = useState<string | null>(null)
  const [pendingAddFocus, setPendingAddFocus] = useState(false)
  const addFieldId = useId()
  const addButtonRef = useRef<HTMLButtonElement | null>(null)
  const addInputRef = useRef<HTMLInputElement | null>(null)
  const rowLinkRefs = useRef(new Map<string, HTMLAnchorElement>())
  const writeQueueRef = useRef<Promise<unknown>>(Promise.resolve())

  const enqueueWrite: EnqueueWrite = <T,>(task: () => Promise<T>): Promise<T> => {
    const next = writeQueueRef.current.then(task, task)
    writeQueueRef.current = next.then(() => undefined, () => undefined)
    return next
  }

  const workspaces = useMemo(() => registry?.workspaces ?? [], [registry])
  const showWorkspaceList = workspaces.length >= 2 || fixedWorkspacesEnabled()
  const selectedWorkspace = workspaces.find((workspace) => workspace.id === selectedWorkspaceId) ?? null
  const canAdd = canManageWorkspaces() && workspaces.length < MAX_CUSTOM_WORKSPACES
  const addColor = nextUnusedColor(workspaces)
  const addIcon = nextUnusedIcon(workspaces)

  const clearInitialFocus = useCallback(() => setInitialFocusWorkspaceId(null), [])

  useEffect(() => {
    if (!addOpen) return
    const frame = requestAnimationFrame(() => addInputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [addOpen])

  useEffect(() => {
    if (!pendingAddFocus || addOpen) return
    const frame = requestAnimationFrame(() => {
      addButtonRef.current?.focus({ preventScroll: true })
      setPendingAddFocus(false)
    })
    return () => cancelAnimationFrame(frame)
  }, [pendingAddFocus, addOpen, workspaces.length])

  useEffect(() => {
    if (!pendingRowFocusId) return
    const frame = requestAnimationFrame(() => {
      const target = rowLinkRefs.current.get(pendingRowFocusId)
      if (!target) return
      target.focus({ preventScroll: true })
      setPendingRowFocusId(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [pendingRowFocusId, workspaces])

  const workspaceUrl = (workspace: WorkspaceRecord) => {
    const params = new URLSearchParams(search)
    params.set('tab', 'workspaces')
    params.set('workspace', workspace.key)
    return { pathname: '/settings', search: params.toString(), hash }
  }

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault()
    const error = validateWorkspaceName(addName)
    if (error) {
      setAddError(error)
      return
    }
    setAddPending(true)
    setAddError(null)
    try {
      const created = await enqueueWrite(() => createWorkspace({
        name: addName.trim(),
        color: addColor,
        icon: addIcon,
      }))
      setAddName('')
      setAddOpen(false)
      setExpandedId(created.id)
      setInitialFocusWorkspaceId(created.id)
      setAnnouncement(`Workspace “${created.name}” created.`)
      navigate(workspaceUrl(created), { replace: true })
    } catch (createError) {
      setAddError(createError instanceof Error ? createError.message : 'Could not add the workspace.')
    } finally {
      setAddPending(false)
    }
  }

  const handleEditorDeleted = (deletedId: string, deletedIndex: number) => {
    const current = useWorkspaceStore.getState().registry?.workspaces ?? []
    const remaining = current.filter((workspace) => workspace.id !== deletedId)
    setExpandedId(null)
    if (remaining.length < 2 && !fixedWorkspacesEnabled()) {
      setPendingRowFocusId(null)
      setPendingAddFocus(true)
      return
    }
    const target = remaining.find((workspace) => workspace.id === selectedWorkspaceId) ??
      remaining[Math.min(deletedIndex, remaining.length - 1)] ??
      remaining[0]
    setPendingRowFocusId(target?.id ?? null)
  }

  const addWorkspaceCard = canAdd && (
    <section className="settings-card space-y-3" aria-label="Add workspace">
      {!addOpen ? (
        <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
          <div className="min-w-0">
            <h2 className="settings-title">Workspaces</h2>
            <p className="mt-1 text-sm text-slate-600">
              Add a second stream with its own sync and badge.
            </p>
          </div>
          <button
            ref={addButtonRef}
            type="button"
            className={`${buttonSecondary} min-h-11 shrink-0`}
            onClick={() => {
              setAddOpen(true)
              setAddName('')
              setAddError(null)
            }}
          >
            Add workspace
          </button>
        </div>
      ) : (
        <form onSubmit={(event) => void handleCreate(event)} className="space-y-3">
          <div className="flex items-center gap-2">
            <WorkspaceBadge icon={addIcon} color={addColor} size="option" />
            <div className="min-w-0">
              <h2 className="settings-title text-base">New workspace</h2>
              <p className="text-xs text-slate-500">
                <span>{COLOR_NAMES[addColor]} · {ICON_NAMES[addIcon]}</span>
                {' · '}
                <span>You can change these next.</span>
              </p>
            </div>
          </div>
          <div>
            <label htmlFor={addFieldId} className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Name
            </label>
            <input
              ref={addInputRef}
              id={addFieldId}
              value={addName}
              maxLength={40}
              autoComplete="off"
              placeholder="Work"
              aria-busy={addPending}
              aria-invalid={Boolean(addError)}
              aria-describedby={addError ? `${addFieldId}-error` : undefined}
              disabled={addPending}
              className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2 text-base text-slate-700 outline-none transition focus:border-slate-400 focus-visible:ring-2 focus-visible:ring-[var(--theme-accent-muted-text)]"
              onChange={(event) => {
                setAddName(event.target.value)
                if (addError) setAddError(validateWorkspaceName(event.target.value))
              }}
            />
            {addError && (
              <p id={`${addFieldId}-error`} role="alert" className="mt-1 text-xs text-rose-600">
                {addError}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={`${buttonPrimary} min-h-11`} disabled={addPending}>
              {addPending ? 'Creating…' : 'Create workspace'}
            </button>
            <button
              type="button"
              className={`${buttonSecondary} min-h-11`}
              disabled={addPending}
              onClick={() => {
                setAddOpen(false)
                setAddError(null)
                setPendingAddFocus(true)
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  )

  return (
    <section aria-label={showWorkspaceList ? 'Workspaces' : 'Sync & Data'} className="space-y-4">
      <p role="status" aria-live="polite" className="sr-only">{announcement}</p>
      {showWorkspaceList && workspaces.length > 0 && (
        <div className="settings-card divide-y divide-slate-200 overflow-hidden !p-0">
          {workspaces.map((workspace, index) => {
            const selected = selectedWorkspaceId === workspace.id
            const expanded = expandedId === workspace.id
            const panelId = `workspace-customize-${workspace.id}`
            return (
              <div
                key={workspace.id}
                className={`relative ${selected ? 'bg-[var(--theme-accent-soft)]' : ''}`}
              >
                {selected && (
                  <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px] bg-[var(--theme-accent-text)]" />
                )}
                <div className="flex items-center gap-1 px-2 sm:px-3">
                  <Link
                    ref={(node) => {
                      if (node) rowLinkRefs.current.set(workspace.id, node)
                      else rowLinkRefs.current.delete(workspace.id)
                    }}
                    to={workspaceUrl(workspace)}
                    replace
                    aria-current={selected ? 'true' : undefined}
                    className="group flex min-h-[68px] min-w-0 flex-1 items-center gap-1 rounded-lg py-2 pl-2 pr-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--theme-accent-text)]"
                  >
                    <span className="grid h-11 w-12 shrink-0 place-items-center">
                      <WorkspaceBadge icon={workspace.icon} color={workspace.color} />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col items-start justify-center gap-y-1 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-x-3">
                      <span className="min-w-0 max-w-full break-words text-left text-base font-semibold text-slate-700 [@media(hover:hover)]:group-hover:underline">
                        {workspace.name}
                      </span>
                      <WorkspaceStatus status={statuses[workspace.id]} />
                    </span>
                  </Link>
                  <button
                    type="button"
                    className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-semibold text-slate-600 outline-none transition hover:bg-[var(--theme-hover)] focus-visible:ring-2 focus-visible:ring-[var(--theme-accent-text)]"
                    aria-label={`Customize ${workspace.name}`}
                    aria-expanded={expanded}
                    aria-controls={expanded ? panelId : undefined}
                    onClick={() => setExpandedId((current) => current === workspace.id ? null : workspace.id)}
                  >
                    <span className="hidden sm:inline">Customize</span>
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      className={`h-4 w-4 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`}
                    >
                      <path
                        fillRule="evenodd"
                        d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.58l3.3-3.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.42Z"
                        clipRule="evenodd"
                      />
                    </svg>
                  </button>
                </div>
                {expanded && (
                  <div id={panelId}>
                    <WorkspaceEditor
                      workspace={workspace}
                      workspaces={workspaces}
                      index={index}
                      selectedWorkspaceId={selectedWorkspaceId}
                      status={statuses[workspace.id]}
                      enqueueWrite={enqueueWrite}
                      announce={setAnnouncement}
                      initialFocusName={initialFocusWorkspaceId === workspace.id}
                      onInitialFocusNameHandled={clearInitialFocus}
                      onDeleted={handleEditorDeleted}
                      isWorkspaceInAgentAccess={isWorkspaceInAgentAccess}
                      onBeforeDeleteWorkspace={onBeforeDeleteWorkspace}
                      onDeleteWorkspace={onDeleteWorkspace}
                      onClose={() => setExpandedId(null)}
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {selectedWorkspace && (showWorkspaceList ? (
        <section className="space-y-3" aria-labelledby={`settings-workspace-${selectedWorkspace.id}`}>
          <div className="mx-3 flex min-w-0 flex-wrap items-center gap-2 pt-1 sm:mx-0">
            <WorkspaceBadge icon={selectedWorkspace.icon} color={selectedWorkspace.color} size="option" />
            <h2
              id={`settings-workspace-${selectedWorkspace.id}`}
              className="min-w-0 max-w-full break-words scroll-mt-24 text-sm font-semibold text-slate-700"
            >
              {selectedWorkspace.name}
            </h2>
            <span className="whitespace-nowrap text-sm text-slate-500">· sync and data</span>
          </div>
          {children}
        </section>
      ) : (
        <div className="space-y-4">
          {children}
        </div>
      ))}

      {addWorkspaceCard}
    </section>
  )
}
