import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { showWorkspaceChrome } from '../../lib/deploymentPolicy'
import { lockPageScroll } from '../../lib/pageScrollLock'
import {
  isWorkspaceShortcut,
  workspaceShortcutLabel,
  workspaceViewLabel,
} from '../../lib/workspacePresentation'
import { useWorkspaceStore } from '../../lib/workspaceRuntime'
import type {
  WorkspaceColor,
  WorkspaceIcon,
  WorkspaceRegistry,
} from '../../lib/workspaceRegistry'
import WorkspaceBadge from './WorkspaceBadge'

const titleBadgeLayout = 'relative z-10 inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 px-1.5'
const mobileBadgeLayout = 'relative z-10 inline-flex h-11 w-11 items-center justify-center'

type BadgeOption = {
  value: string
  name: string
  detail: string
  icon: WorkspaceIcon | 'all'
  color: WorkspaceColor | 'neutral'
}

const WORKSPACE_DETAIL = 'Notes'
const MANAGE_MENU_KEY = '__manage-workspaces__'

const badgeForView = (registry: WorkspaceRegistry | null, view: string) => {
  if (view === 'all') {
    return { icon: 'all' as const, color: 'neutral' as const, name: 'All' }
  }
  const workspace = registry?.workspaces.find((candidate) => candidate.id === view)
  if (workspace) {
    return { icon: workspace.icon, color: workspace.color, name: workspace.name }
  }
  return { icon: 'all' as const, color: 'neutral' as const, name: workspaceViewLabel(registry, view) }
}

function TitleBadgeContent({ view, icon, color, open }: {
  view: string
  icon: WorkspaceIcon | 'all'
  color: WorkspaceColor | 'neutral'
  open?: boolean
}) {
  return (
    <>
      <WorkspaceBadge icon={icon} color={color} animateKey={open !== undefined ? view : undefined} />
      {/* Keep the chevron's space in Settings so the whole title stays put. */}
      <span
        aria-hidden="true"
        className={`ml-px h-1.5 w-1.5 border-b-[1.5px] border-r-[1.5px] border-current opacity-80 transition-transform motion-reduce:transition-none ${
          open ? 'translate-y-px rotate-[225deg]' : '-translate-y-0.5 rotate-45'
        } ${open === undefined ? 'invisible' : ''}`}
      />
    </>
  )
}

export function WorkspaceTitleBadge({ view, registry, narrow = false, mobileFrameClassName }: {
  view: string
  registry: WorkspaceRegistry | null
  narrow?: boolean
  mobileFrameClassName?: string
}) {
  const badge = badgeForView(registry, view)
  return (
    <span
      role="img"
      aria-label={badge.name}
      className={narrow ? `${mobileFrameClassName ?? mobileBadgeLayout} workspace-tone workspace-header-control` : titleBadgeLayout}
      data-tone={narrow ? badge.color : undefined}
    >
      {narrow
        ? <WorkspaceBadge icon={badge.icon} color={badge.color} size="glyph" />
        : <TitleBadgeContent view={view} icon={badge.icon} color={badge.color} />}
    </span>
  )
}

type WorkspaceChooserProps = {
  narrow: boolean
  mobileButtonClassName?: string
  // The shortcut switches workspaces on the timeline.
  shortcutEnabled: boolean
  // The shell makes the page behind the phone menu inert.
  onMobileMenuOpenChange?: (open: boolean) => void
}

export default function WorkspaceChooser({ narrow, mobileButtonClassName, shortcutEnabled, onMobileMenuOpenChange }: WorkspaceChooserProps) {
  const status = useWorkspaceStore((state) => state.status)
  const view = useWorkspaceStore((state) => state.view)
  const registry = useWorkspaceStore((state) => state.registry)
  const switching = useWorkspaceStore((state) => state.switching)
  const selectView = useWorkspaceStore((state) => state.selectView)
  const workspaces = useMemo(() => registry?.workspaces ?? [], [registry])
  const canShowAll = workspaces.length >= 2
  const options: BadgeOption[] = [
    ...workspaces.map((workspace) => ({
      value: workspace.id,
      name: workspace.name,
      detail: WORKSPACE_DETAIL,
      icon: workspace.icon,
      color: workspace.color,
    })),
    ...(canShowAll
      ? [{
          value: 'all',
          name: 'All',
          detail: 'Both workspaces · read-only',
          icon: 'all' as const,
          color: 'neutral' as const,
        }]
      : []),
  ]
  const optionValues = options.map((option) => option.value)
  const menuValues = [...optionValues, MANAGE_MENU_KEY]
  const currentBadge = badgeForView(registry, view)
  const currentName = workspaceViewLabel(registry, view)
  const [open, setOpen] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const optionRefs = useRef(new Map<string, HTMLElement>())
  const panelId = useId()

  const restoreFocusRef = useRef(false)
  const close = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus
    setOpen(false)
  }, [setOpen])

  // Focus returns once the panel is gone and the shell is no longer inert.
  useEffect(() => {
    if (open || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    const frame = requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open])

  const choose = useCallback(async (next: string, restoreFocus = true) => {
    close(restoreFocus)
    if (next === view) return
    const switched = await selectView(next)
    setAnnouncement(switched
      ? `Showing ${workspaceViewLabel(registry, next)}${next === 'all' ? ', read-only.' : '.'}`
      : 'Could not switch workspace. Your notes are still open.')
  }, [close, registry, selectView, view])

  const mobileMenuOpen = open && narrow
  useLayoutEffect(() => {
    if (!mobileMenuOpen) return
    onMobileMenuOpenChange?.(true)
    return () => onMobileMenuOpenChange?.(false)
  }, [mobileMenuOpen, onMobileMenuOpenChange])

  useLayoutEffect(() => {
    if (!mobileMenuOpen) return
    const positionMenu = () => {
      const trigger = triggerRef.current?.getBoundingClientRect()
      const panel = panelRef.current
      if (!trigger || !panel) return
      panel.style.setProperty('--workspace-menu-top', `${trigger.bottom + 7}px`)
      panel.style.setProperty('--workspace-menu-right', `${document.documentElement.clientWidth - trigger.right}px`)
    }
    positionMenu()
    const viewport = window.visualViewport
    window.addEventListener('resize', positionMenu)
    window.addEventListener('scroll', positionMenu)
    viewport?.addEventListener('resize', positionMenu)
    viewport?.addEventListener('scroll', positionMenu)
    return () => {
      window.removeEventListener('resize', positionMenu)
      window.removeEventListener('scroll', positionMenu)
      viewport?.removeEventListener('resize', positionMenu)
      viewport?.removeEventListener('scroll', positionMenu)
    }
  }, [mobileMenuOpen])

  useEffect(() => {
    if (!mobileMenuOpen) return
    // Close the keyboard and hold the page still while the menu is open.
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
    }
  }, [mobileMenuOpen])

  // Handle shortcuts even if the editor still has focus after opening.
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close(true)
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [close, open])

  // Focus the current workspace when the chooser opens.
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      optionRefs.current.get(view)?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [open, view])

  // The phone menu intercepts outside taps with the portal's backdrop.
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
    if (!shortcutEnabled || status !== 'ready' || !showWorkspaceChrome(workspaces.length) || workspaces.length < 2) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || switching || !isWorkspaceShortcut(event)) return
      // Another dialog or popover owns the keyboard.
      if (document.querySelector('[aria-modal="true"], [role="dialog"]')) return
      event.preventDefault()
      // From All, the shortcut opens the primary workspace rather than All again.
      const next = view === workspaces[0].id ? workspaces[1].id : workspaces[0].id
      void choose(next, open)
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [choose, open, shortcutEnabled, status, switching, view, workspaces])

  if (status !== 'ready' || !registry || workspaces.length === 0 || !showWorkspaceChrome(workspaces.length)) return null

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      if (!narrow) {
        // The menu is one stop: Tab moves on and closes it.
        close(false)
        return
      }
      // The mobile dialog keeps focus inside it.
      const focusable = [...(panelRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]') ?? [])]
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
    if (event.nativeEvent.isComposing || !menuValues.length) return
    const current = menuValues.findIndex((candidate) => optionRefs.current.get(candidate) === document.activeElement)
    const destinations: Record<string, number> = {
      ArrowDown: current < 0 ? 0 : (current + 1) % menuValues.length,
      ArrowUp: current < 0 ? menuValues.length - 1 : (current + menuValues.length - 1) % menuValues.length,
      Home: 0,
      End: menuValues.length - 1,
    }
    if (event.key in destinations) {
      event.preventDefault()
      optionRefs.current.get(menuValues[destinations[event.key]])?.focus()
    }
  }

  const triggerLabel = `Change workspace · ${currentName}`
  const shortcut = workspaceShortcutLabel()
  const shortcutTitle = workspaces.length >= 2
    ? `${triggerLabel} · ${shortcut} switches ${workspaces[0].name} and ${workspaces[1].name}`
    : triggerLabel

  const renderOption = (option: BadgeOption) => {
    const selected = option.value === view
    return (
      <button
        key={option.value}
        ref={(node) => {
          if (node) optionRefs.current.set(option.value, node)
          else optionRefs.current.delete(option.value)
        }}
        type="button"
        role="menuitemradio"
        aria-checked={selected}
        tabIndex={narrow || selected ? 0 : -1}
        disabled={switching}
        onClick={() => void choose(option.value)}
        className={`grid min-h-12 w-full items-center rounded-xl py-1.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)] ${
          narrow ? 'grid-cols-[auto_minmax(0,1fr)_0.75rem] gap-2 px-2' : 'grid-cols-[auto_minmax(0,1fr)_1rem] gap-2.5 px-2.5'
        } ${selected ? 'bg-[var(--theme-accent-soft)]' : 'hover:bg-[var(--theme-hover)]'}`}
      >
        <WorkspaceBadge icon={option.icon} color={option.color} size="option" />
        <span className="grid min-w-0 leading-snug">
          <span className="font-medium text-[var(--theme-text)] [overflow-wrap:anywhere]">{option.name}</span>
          <span className="text-xs text-[var(--theme-text-muted)]">{option.detail}</span>
        </span>
        <span aria-hidden="true" className={`text-sm font-semibold text-[var(--theme-accent-muted-text)] ${selected ? 'visible' : 'invisible'}`}>✓</span>
      </button>
    )
  }

  const optionsMenu = (
    <>
      <div role="menu" aria-label="Switch workspace" className="flex flex-col gap-0.5">
        {workspaces.map((workspace) => renderOption({
          value: workspace.id,
          name: workspace.name,
          detail: WORKSPACE_DETAIL,
          icon: workspace.icon,
          color: workspace.color,
        }))}
        {canShowAll && (
          <>
            <div role="separator" className="mx-2 my-0.5 h-px bg-[var(--theme-border)]" />
            {renderOption({
              value: 'all',
              name: 'All',
              detail: 'Both workspaces · read-only',
              icon: 'all',
              color: 'neutral',
            })}
          </>
        )}
        <div role="separator" className="mx-2 my-0.5 h-px bg-[var(--theme-border)]" />
        <Link
          ref={(node) => {
            if (node) optionRefs.current.set(MANAGE_MENU_KEY, node)
            else optionRefs.current.delete(MANAGE_MENU_KEY)
          }}
          to="/settings?tab=workspaces"
          role="menuitem"
          tabIndex={-1}
          onClick={() => close(false)}
          className="flex min-h-11 items-center justify-center rounded-xl px-2.5 text-xs font-semibold text-[var(--theme-text-muted)] outline-none transition hover:bg-[var(--theme-hover)] hover:text-[var(--theme-text)] focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)]"
        >
          Manage workspaces
        </Link>
      </div>
    </>
  )

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`workspace-trigger hero-ui-fade-up motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-accent)] ${narrow
          ? `${mobileButtonClassName ?? mobileBadgeLayout} workspace-tone workspace-header-control`
          : `${titleBadgeLayout} rounded-xl text-[var(--theme-text-subtle)] transition hover:text-[var(--theme-text-muted)]`
        }`}
        aria-haspopup={narrow ? 'dialog' : 'menu'}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={triggerLabel}
        data-tone={narrow ? currentBadge.color : undefined}
        tabIndex={narrow ? 0 : undefined}
        title={shortcutTitle}
        onClick={() => (open ? close(true) : setOpen(true))}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          setOpen(true)
        }}
      >
        {narrow
          ? <WorkspaceBadge icon={currentBadge.icon} color={currentBadge.color} size="glyph" animateKey={view} />
          : <TitleBadgeContent view={view} icon={currentBadge.icon} color={currentBadge.color} open={open} />}
      </button>
      {open && !narrow && (
        <div
          ref={panelRef}
          id={panelId}
          onKeyDown={handlePanelKeyDown}
          className="absolute left-1/2 top-full z-50 mt-1 w-72 -translate-x-1/2 rounded-2xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] p-1.5 shadow-[var(--theme-float-shadow)]"
        >
          {optionsMenu}
        </div>
      )}
      {mobileMenuOpen && createPortal(
        <div className="fixed inset-x-0 top-0 z-[70]" style={{ bottom: 'var(--keyboard-offset, 0px)' }} onKeyDown={handlePanelKeyDown}>
          <div className="absolute inset-0" aria-hidden="true" onClick={() => close(true)} />
          <div
            ref={panelRef}
            id={panelId}
            role="dialog"
            aria-modal="true"
            aria-label="Switch workspace"
            className="workspace-mobile-menu absolute rounded-2xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] shadow-[var(--theme-float-shadow)]"
          >
            <div className="max-h-[inherit] overflow-y-auto overscroll-contain p-1.5">{optionsMenu}</div>
          </div>
        </div>,
        document.body,
      )}
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </>
  )
}
