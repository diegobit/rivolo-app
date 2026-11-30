import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { isApplePlatform } from '../../lib/device'
import { lockPageScroll } from '../../lib/pageScrollLock'
import { isWorkspaceShortcut, WORKSPACE_LABELS, workspaceShortcutLabel } from '../../lib/workspacePresentation'
import { useWorkspaceStore, type WorkspaceRole, type WorkspaceView } from '../../lib/workspaceRuntime'
import WorkspaceBadge from './WorkspaceBadge'

const VIEWS: WorkspaceView[] = ['personal', 'team', 'all']


type WorkspaceChooserProps = {
  narrow: boolean
  // The shortcut only opens the chooser on the timeline.
  shortcutEnabled: boolean
  // The phone sheet is modal: the shell makes the page behind it inert.
  onSheetOpenChange?: (open: boolean) => void
  // A one-line summary of the existing notebook, shown in the role prompt.
  existingNotebook?: string
}

export default function WorkspaceChooser({ narrow, shortcutEnabled, onSheetOpenChange, existingNotebook }: WorkspaceChooserProps) {
  const status = useWorkspaceStore((state) => state.status)
  const view = useWorkspaceStore((state) => state.view)
  const registry = useWorkspaceStore((state) => state.registry)
  const switching = useWorkspaceStore((state) => state.switching)
  const selectView = useWorkspaceStore((state) => state.selectView)
  const assignLegacyRole = useWorkspaceStore((state) => state.assignLegacyRole)
  const personalColor = registry?.personalColor ?? 'green'
  const [open, setOpen] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const [roleError, setRoleError] = useState<string | null>(null)
  const [assigning, setAssigning] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const optionRefs = useRef(new Map<WorkspaceView, HTMLButtonElement>())
  const panelId = useId()
  const needsRole = status === 'needs-role'

  const restoreFocusRef = useRef(false)
  const close = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus
    setOpen(false)
  }, [])

  // Focus returns once the panel is gone and the shell is no longer inert.
  useEffect(() => {
    if (open || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    const frame = requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open])

  const choose = useCallback(async (next: WorkspaceView) => {
    close(true)
    if (next === view) return
    const switched = await selectView(next)
    setAnnouncement(switched
      ? `Showing ${WORKSPACE_LABELS[next].name}${next === 'all' ? ', read-only.' : '.'}`
      : 'Could not switch workspace. Your notes are still open.')
  }, [close, selectView, view])

  const assignRole = useCallback(async (role: WorkspaceRole) => {
    setRoleError(null)
    setAssigning(true)
    try {
      await assignLegacyRole(role)
      close(true)
      setAnnouncement(`This notebook is now ${WORKSPACE_LABELS[role].name}.`)
    } catch (error) {
      console.error('[Workspaces] role assignment failed', { error })
      setRoleError('Could not set up workspaces. Your notes are unchanged. Try again.')
    } finally {
      setAssigning(false)
    }
  }, [assignLegacyRole, close])

  const sheetOpen = open && narrow
  useEffect(() => {
    onSheetOpenChange?.(sheetOpen)
    if (!sheetOpen) return
    // A keyboard would cover the sheet; close it and hold the page still.
    if (document.activeElement instanceof HTMLElement && document.activeElement.closest('.cm-editor, #bottom-tray, input, textarea')) {
      document.activeElement.blur()
    }
    const unlock = lockPageScroll()
    const preventBackgroundTouch = (event: TouchEvent) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return
      event.preventDefault()
    }
    document.addEventListener('touchmove', preventBackgroundTouch, { passive: false })
    return () => {
      document.removeEventListener('touchmove', preventBackgroundTouch)
      unlock()
      onSheetOpenChange?.(false)
    }
  }, [onSheetOpenChange, sheetOpen])

  // Handle shortcuts even if the editor still has focus after opening.
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close(true)
        return
      }
      if (needsRole || switching || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      // On some keyboard layouts the unshifted number row produces symbols.
      const digit = /^[1-3]$/.test(event.key) ? event.key : /^Digit([1-3])$/.exec(event.code)?.[1]
      if (!digit) return
      event.preventDefault()
      event.stopPropagation()
      void choose(VIEWS[Number(digit) - 1])
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [choose, close, needsRole, open, switching])

  // Focus the current workspace when the chooser opens.
  useEffect(() => {
    if (!open || assigning) return
    const frame = requestAnimationFrame(() => {
      if (needsRole) {
        panelRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
        return
      }
      optionRefs.current.get(view)?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [assigning, needsRole, open, view])

  // The desktop menu closes on an outside press; the phone sheet uses its scrim.
  useEffect(() => {
    if (!open || narrow) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target || panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      close(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [close, narrow, open])

  useEffect(() => {
    if (!shortcutEnabled || (status !== 'ready' && !needsRole)) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || !isWorkspaceShortcut(event)) return
      // Another dialog or popover owns the keyboard.
      if (document.querySelector('[aria-modal="true"], [role="dialog"]')) return
      event.preventDefault()
      setOpen(true)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [needsRole, shortcutEnabled, status])

  if (status !== 'ready' && !needsRole) return null

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      if (!narrow && !needsRole) {
        // The menu is one stop: Tab moves on and closes it.
        close(false)
        return
      }
      // The sheet and the role prompt keep focus inside them.
      const focusable = [...(panelRef.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])]
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
      return
    }
    if (needsRole || event.nativeEvent.isComposing) return
    const current = VIEWS.findIndex((candidate) => optionRefs.current.get(candidate) === document.activeElement)
    const destinations: Record<string, number> = {
      ArrowDown: (current + 1) % VIEWS.length,
      ArrowUp: (current + VIEWS.length - 1) % VIEWS.length,
      Home: 0,
      End: VIEWS.length - 1,
    }
    if (event.key in destinations) {
      event.preventDefault()
      optionRefs.current.get(VIEWS[destinations[event.key]])?.focus()
    }
  }

  const triggerLabel = needsRole
    ? 'Set up workspaces'
    : `Change workspace · ${WORKSPACE_LABELS[view].name}`
  const shortcut = workspaceShortcutLabel()

  const options = (
    <div role="menu" aria-label="Switch workspace" className="flex flex-col gap-0.5">
      {VIEWS.map((candidate, index) => {
        const selected = candidate === view
        return (
          <button
            key={candidate}
            ref={(node) => {
              if (node) optionRefs.current.set(candidate, node)
              else optionRefs.current.delete(candidate)
            }}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            aria-keyshortcuts={String(index + 1)}
            tabIndex={narrow || selected ? 0 : -1}
            disabled={switching}
            onClick={() => void choose(candidate)}
            className={`grid min-h-12 w-full grid-cols-[auto_minmax(0,1fr)_auto_1rem] items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)] ${
              selected ? 'bg-[var(--theme-accent-soft)]' : 'hover:bg-[var(--theme-hover)]'
            }`}
          >
            <WorkspaceBadge view={candidate} personalColor={personalColor} size="option" />
            <span className="grid min-w-0 leading-snug">
              <span className="font-medium text-[var(--theme-text)] [overflow-wrap:anywhere]">{WORKSPACE_LABELS[candidate].name}</span>
              <span className="text-xs text-[var(--theme-text-muted)]">{WORKSPACE_LABELS[candidate].detail}</span>
            </span>
            {!narrow && <kbd className="text-[11px] text-[var(--theme-text-muted)]" aria-hidden="true">{index + 1}</kbd>}
            {narrow && <span aria-hidden="true" />}
            <span aria-hidden="true" className={`text-sm font-semibold text-[var(--theme-accent-muted-text)] ${selected ? 'visible' : 'invisible'}`}>✓</span>
          </button>
        )
      })}
      {!narrow && (
        <p className="px-2.5 pb-1 pt-1.5 text-[11px] text-[var(--theme-text-muted)]">
          {shortcut} opens this menu · 1–3 to choose
        </p>
      )}
    </div>
  )

  const rolePrompt = (
    <div className="flex flex-col gap-3 p-2" role="group" aria-labelledby={`${panelId}-role-title`}>
      <div>
        <p id={`${panelId}-role-title`} className="text-sm font-semibold text-[var(--theme-text)]">Where do these notes belong?</p>
        <p className="mt-1 text-sm leading-5 text-[var(--theme-text-muted)]">
          Rivolo now keeps Personal and Team notes apart. Your current notes and their sync stay as they are. The other workspace starts empty.
        </p>
        {existingNotebook && (
          <p className="mt-2 rounded-lg bg-[var(--theme-surface-soft)] px-2.5 py-1.5 text-xs text-[var(--theme-text-muted)]">
            Current notebook: <span className="font-medium text-[var(--theme-text-soft)]">{existingNotebook}</span>
          </p>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        {(['personal', 'team'] as const).map((role) => (
          <button
            key={role}
            type="button"
            disabled={assigning}
            onClick={() => void assignRole(role)}
            className="flex min-h-12 items-center justify-center gap-2 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 text-sm font-medium text-[var(--theme-text)] transition hover:bg-[var(--theme-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)] disabled:cursor-wait disabled:opacity-60"
          >
            <WorkspaceBadge view={role} personalColor={personalColor} size="option" />
            {WORKSPACE_LABELS[role].name}
          </button>
        ))}
      </div>
      {roleError && <p role="alert" className="text-sm text-[var(--theme-danger-text)]">{roleError}</p>}
    </div>
  )

  const content = needsRole ? rolePrompt : options

  return (
    <>
      {/* The empty-state hero keeps its own wordmark; the chooser fades in
          with the rest of the header once the first note exists. */}
      <span aria-hidden="true" className="workspace-times hero-ui-fade-up relative z-10 px-0.5 text-xs text-[var(--theme-text-subtle)]">×</span>
      <button
        ref={triggerRef}
        type="button"
        className="workspace-trigger hero-ui-fade-up relative z-10 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-xl px-1.5 motion-reduce:transition-none text-[var(--theme-text-subtle)] transition hover:text-[var(--theme-text-muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)]"
        aria-haspopup={needsRole ? 'dialog' : 'menu'}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={triggerLabel}
        title={`${triggerLabel} (${shortcut})`}
        aria-keyshortcuts={isApplePlatform() ? 'Meta+Shift+Period' : 'Control+Shift+Period'}
        onClick={() => (open ? close(true) : setOpen(true))}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          setOpen(true)
        }}
      >
        <span className="relative">
          {needsRole
            ? <WorkspaceBadge view="all" personalColor={personalColor} />
            : <WorkspaceBadge view={view} personalColor={personalColor} animateKey={view} />}
          {needsRole && (
            <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--theme-surface)] bg-[var(--theme-accent)]" />
          )}
        </span>
        <span
          aria-hidden="true"
          className={`ml-px h-1.5 w-1.5 border-b-[1.5px] border-r-[1.5px] border-current opacity-80 transition-transform motion-reduce:transition-none ${
            open ? 'translate-y-px rotate-[225deg]' : '-translate-y-0.5 rotate-45'
          }`}
        />
      </button>
      {open && !narrow && (
        <div
          ref={panelRef}
          id={panelId}
          role={needsRole ? 'dialog' : undefined}
          aria-label={needsRole ? 'Set up workspaces' : undefined}
          onKeyDown={handlePanelKeyDown}
          className={`absolute left-1/2 top-full z-50 mt-1 -translate-x-1/2 rounded-2xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] p-1.5 shadow-[var(--theme-float-shadow)] ${needsRole ? 'w-80' : 'w-72'}`}
        >
          {content}
        </div>
      )}
      {open && narrow && createPortal(
        <div className="fixed inset-x-0 top-0 z-[70]" style={{ bottom: 'var(--keyboard-offset, 0px)' }} onKeyDown={handlePanelKeyDown}>
          <div className="mobile-menu-scrim workspace-scrim absolute inset-0 motion-reduce:animate-none" aria-hidden="true" onClick={() => close(true)} />
          <div
            ref={panelRef}
            id={panelId}
            role="dialog"
            aria-modal="true"
            aria-label={needsRole ? 'Set up workspaces' : 'Switch workspace'}
            className="workspace-sheet absolute inset-x-0 bottom-0 rounded-t-3xl border-t border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] px-2 pt-2 shadow-[var(--theme-float-shadow)]"
          >
            <p className="px-2.5 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-[var(--theme-text-muted)]">
              {needsRole ? 'Set up workspaces' : 'Workspace'}
            </p>
            {content}
          </div>
        </div>,
        document.body,
      )}
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </>
  )
}
