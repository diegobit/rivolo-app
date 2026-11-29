import { useEffect, useId, useState, type ReactNode } from 'react'
import { SYNC_PROVIDER_LABELS } from '../../lib/syncState'
import {
  getWorkspaceProviders,
  useWorkspaceStore,
  type PersonalColor,
  type WorkspaceRole,
} from '../../lib/workspaceRuntime'
import { PERSONAL_COLORS, workspaceIdForRole } from '../../lib/workspaceRegistry'
import { WORKSPACE_LABELS, workspaceTone } from '../../lib/workspacePresentation'
import { switchWorkspaceFromSettings } from '../../lib/settingsPlace'

const COLOR_NAMES: Record<PersonalColor, string> = {
  green: 'Green',
  yellow: 'Yellow',
  orange: 'Orange',
  purple: 'Purple',
  teal: 'Teal',
  slate: 'Slate',
}

type RowStatus = { text: string; connected: boolean }

const formatSyncTime = (timestamp: number | null) => {
  if (!timestamp) return null
  const minutes = Math.round((Date.now() - timestamp) / 60_000)
  if (minutes < 1) return 'synced just now'
  if (minutes < 60) return `synced ${minutes} min ago`
  return `synced ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp)}`
}

// Reads each notebook's own sync binding, so both rows stay accurate while
// only one of them is open.
const useRowStatuses = (refreshKey: unknown) => {
  const registry = useWorkspaceStore((state) => state.registry)
  const [statuses, setStatuses] = useState<Partial<Record<WorkspaceRole, RowStatus>>>({})
  useEffect(() => {
    if (!registry) return
    let cancelled = false
    void Promise.all((['personal', 'team'] as const).map(async (role) => {
      const { sync } = getWorkspaceProviders(workspaceIdForRole(registry, role))
      const provider = await sync.getActiveProviderId()
      // Team connects before it takes notes; Personal may stay on the device.
      if (!provider) return [role, { text: role === 'team' ? 'Not connected' : 'On this device only', connected: false }] as const
      const status = await sync.getActiveProviderStatus()
      const label = SYNC_PROVIDER_LABELS[provider]
      if (!status.connected) return [role, { text: `${label} · Not connected`, connected: false }] as const
      const when = formatSyncTime(status.lastSyncAt)
      return [role, { text: [label, status.accountEmail ?? status.accountName, when].filter(Boolean).join(' · '), connected: true }] as const
    })).then((entries) => {
      if (!cancelled) setStatuses(Object.fromEntries(entries))
    }).catch((error) => console.error('[Workspaces] status failed', { error }))
    return () => { cancelled = true }
  }, [registry, refreshKey])
  return statuses
}

const Dot = ({ tone }: { tone: string }) => (
  <span
    aria-hidden="true"
    data-tone={tone}
    className="workspace-tone h-3 w-3 shrink-0 rounded-full border border-[var(--ws-ring)] bg-[var(--ws-ink)]"
  />
)

type PersonalPaletteProps = { value: PersonalColor; onChange: (color: PersonalColor) => void }

const PersonalPalette = ({ value, onChange }: PersonalPaletteProps) => {
  const name = useId()
  return (
    <fieldset>
      <legend className="text-sm font-semibold text-slate-700">Workspace color</legend>
      <p className="mt-1 text-xs text-slate-500">Shown on the Personal badge and its tags in All. Team is always blue.</p>
      <div className="mt-2 flex flex-wrap gap-1">
        {PERSONAL_COLORS.map((color) => (
          <label
            key={color}
            className="workspace-swatch group relative inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl px-2.5 text-sm text-slate-700 transition hover:bg-slate-50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[rgb(var(--theme-accent-rgb)/0.42)]"
          >
            <input
              type="radio"
              name={name}
              value={color}
              checked={value === color}
              onChange={() => onChange(color)}
              className="sr-only"
            />
            <span
              aria-hidden="true"
              data-tone={color}
              className="workspace-tone grid h-6 w-6 place-items-center rounded-full border border-[var(--ws-ring)] bg-[var(--ws-bg)] text-[11px] font-bold text-[var(--ws-ink)]"
            >
              {value === color ? '✓' : ''}
            </span>
            {COLOR_NAMES[color]}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

type WorkspacesSectionProps = {
  // The open workspace's sync and Agent controls.
  children: ReactNode
  // Changes when sync finishes, so the row summaries refresh.
  refreshKey: unknown
  teamSetup?: ReactNode
  // Changes when something asks for the sync controls, which reopens a closed row.
  openRequest?: number
}

// Settings for the fixed AIT workspaces. The open row is the notebook shown in
// the timeline; opening the other row switches to it, so every control below
// it acts on the notebook named in its header.
export default function WorkspacesSection({ children, refreshKey, teamSetup, openRequest = 0 }: WorkspacesSectionProps) {
  const view = useWorkspaceStore((state) => state.view)
  const activeId = useWorkspaceStore((state) => state.activeId)
  const registry = useWorkspaceStore((state) => state.registry)
  const switching = useWorkspaceStore((state) => state.switching)
  const selectView = useWorkspaceStore((state) => state.selectView)
  const updatePersonalColor = useWorkspaceStore((state) => state.updatePersonalColor)
  const statuses = useRowStatuses(refreshKey)
  const [colorError, setColorError] = useState<string | null>(null)
  const baseId = useId()
  const personalColor = registry?.personalColor ?? 'green'
  const shownRole: WorkspaceRole | null = view === 'all' ? null : view
  // The shown workspace's row opens by default and can be closed; opening the
  // other row switches workspace.
  const [closedRole, setClosedRole] = useState<WorkspaceRole | null>(null)
  const openRole = shownRole && closedRole !== shownRole ? shownRole : null
  const [lastOpenRequest, setLastOpenRequest] = useState(openRequest)
  if (openRequest !== lastOpenRequest) {
    setLastOpenRequest(openRequest)
    setClosedRole(null)
  }

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:p-4" aria-labelledby={`${baseId}-title`}>
      <div>
        <h2 id={`${baseId}-title`} className="text-lg font-bold text-slate-700">Workspaces</h2>
        <p className="mt-1 text-xs text-slate-500">Notebooks and cloud sync</p>
      </div>
      {shownRole === null && (
        <p className="mt-3 rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-soft)] px-3 py-2 text-sm text-slate-600">
          You are viewing All, which is read-only. Open a workspace to change its sync.
        </p>
      )}
      <div className="mt-4 space-y-2">
        {(['personal', 'team'] as const).map((role) => {
          const open = openRole === role
          const panelId = `${baseId}-${role}`
          const status = statuses[role]
          return (
            <div key={role} className="overflow-hidden rounded-xl border border-slate-200 bg-white">
              <button
                type="button"
                className="flex min-h-12 w-full items-center gap-2.5 px-3 py-2 text-left outline-none transition-colors hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--theme-accent-rgb)/0.42)] disabled:cursor-wait sm:px-4"
                id={`settings-workspace-${role}`}
                aria-expanded={open}
                aria-controls={open ? panelId : undefined}
                aria-current={role === shownRole ? 'true' : undefined}
                disabled={switching}
                onClick={() => {
                  if (role === shownRole) {
                    setClosedRole(open ? role : null)
                    return
                  }
                  switchWorkspaceFromSettings(
                    { anchorId: `settings-workspace-${role}`, sectionId: 'settings-sync' },
                    activeId,
                    registry ? workspaceIdForRole(registry, role) : null,
                    () => selectView(role),
                  )
                }}
              >
                <Dot tone={workspaceTone(role, personalColor)} />
                <span className="text-sm font-semibold text-slate-700">{WORKSPACE_LABELS[role].name}</span>
                <span className="min-w-0 flex-1 truncate text-right text-xs text-slate-500">
                  {status?.text ?? ''}
                </span>
                <svg
                  className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
                  viewBox="0 0 20 20"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.06l3.71-3.83a.75.75 0 1 1 1.08 1.04l-4.25 4.39a.75.75 0 0 1-1.08 0L5.21 8.27a.75.75 0 0 1 .02-1.06Z" clipRule="evenodd" />
                </svg>
              </button>
              {open && (
                <div id={panelId} className="space-y-4 border-t border-slate-200 px-2 py-3 sm:px-4">
                  {role === 'personal' && !status?.connected && (
                    <p className="text-sm text-slate-600">Personal notes stay on this device until you connect cloud sync.</p>
                  )}
                  {role === 'team' && teamSetup}
                  {role === 'team' && teamSetup ? (
                    // OneDrive is Team's way in; the rest stays one tap away.
                    <details className="group">
                      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-1 text-sm font-medium text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--theme-accent-rgb)/0.42)] [&::-webkit-details-marker]:hidden">
                        Other options: Dropbox, Google Drive
                        <svg className="h-4 w-4 shrink-0 text-slate-400 transition-transform group-open:rotate-180" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                          <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.06l3.71-3.83a.75.75 0 1 1 1.08 1.04l-4.25 4.39a.75.75 0 0 1-1.08 0L5.21 8.27a.75.75 0 0 1 .02-1.06Z" clipRule="evenodd" />
                        </svg>
                      </summary>
                      <div className="pt-1">{children}</div>
                    </details>
                  ) : children}
                  {role === 'personal' && (
                    <>
                      <PersonalPalette
                        value={personalColor}
                        onChange={(color) => {
                          setColorError(null)
                          void updatePersonalColor(color).catch((error) => {
                            console.error('[Workspaces] colour failed', { error })
                            setColorError('Could not save the color. Try again.')
                          })
                        }}
                      />
                      {colorError && <p role="alert" className="text-sm text-rose-600">{colorError}</p>}
                    </>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
