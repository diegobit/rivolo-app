import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Day } from '../../lib/dayRepository'
import { addDays, formatHumanDate, getTodayId, parseDayId } from '../../lib/dates'
import { isIOS } from '../../lib/device'
import {
  getBodyFontFamily,
  getMonospaceFontFamily,
  getMonospaceFontLetterSpacing,
  getMonospaceFontSize,
  getTitleFontFamily,
} from '../../lib/fonts'
import {
  getWorkspaceStorage,
  useWorkspaceStore,
  type WorkspaceRole,
} from '../../lib/workspaceRuntime'
import { workspaceIdForRole } from '../../lib/workspaceRegistry'
import { useSettingsStore } from '../../store/useSettingsStore'
import { WorkspaceTag } from '../../components/workspaces/WorkspaceBadge'
import { requestWorkspaceDay, WORKSPACE_LABELS } from '../../lib/workspacePresentation'
import { renderSyntaxLine } from './syntaxHighlight'

const PAGE_SIZE = 20
const ROLES: WorkspaceRole[] = ['personal', 'team']

type SourceDay = { role: WorkspaceRole; day: Day }

type SourceCursor = { oldest: string | null; done: boolean }

// Personal before Team on a shared date, newest date first.
const compareSourceDays = (left: SourceDay, right: SourceDay) =>
  right.day.dayId.localeCompare(left.day.dayId) || ROLES.indexOf(left.role) - ROLES.indexOf(right.role)

const dayHeading = (dayId: string, todayId: string) => {
  const diff = Math.round((parseDayId(dayId).getTime() - parseDayId(todayId).getTime()) / 86_400_000)
  const humanDate = formatHumanDate(dayId, todayId, { includeRelativeLabel: false, includeWeekday: Math.abs(diff) <= 6 })
  const relative = dayId === todayId ? 'Today'
    : dayId === addDays(todayId, -1) ? 'Yesterday'
      : dayId === addDays(todayId, 1) ? 'Tomorrow' : null
  return { relative, humanDate, size: relative === 'Today' ? 'text-[1.8rem]' : relative ? 'text-[1.5rem]' : 'text-[1.3rem]' }
}

// A read projection of both notebooks. It never writes: no editor mounts, and
// opening a day switches to its own workspace first.
export default function AllWorkspacesTimeline() {
  const registry = useWorkspaceStore((state) => state.registry)
  const selectView = useWorkspaceStore((state) => state.selectView)
  const fontPreference = useSettingsStore((state) => state.fontPreference)
  const bodyFont = useSettingsStore((state) => state.bodyFont)
  const monospaceFont = useSettingsStore((state) => state.monospaceFont)
  const [entries, setEntries] = useState<SourceDay[]>([])
  const [cursors, setCursors] = useState<Record<WorkspaceRole, SourceCursor>>({
    personal: { oldest: null, done: false },
    team: { oldest: null, done: false },
  })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const loadingRef = useRef(false)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const todayId = getTodayId()
  const titleFontFamily = useMemo(() => getTitleFontFamily('handlee'), [])
  const textStyle = useMemo<React.CSSProperties>(() => {
    const monospace = fontPreference === 'monospace'
    return {
      fontSize: monospace ? (isIOS() && monospaceFont === 'iawriter' ? '1rem' : getMonospaceFontSize(monospaceFont)) : '0.98rem',
      lineHeight: 1.5,
      fontFamily: monospace ? getMonospaceFontFamily(monospaceFont) : getBodyFontFamily(bodyFont),
      letterSpacing: monospace ? getMonospaceFontLetterSpacing(monospaceFont) : 'normal',
      fontFeatureSettings: "'liga' 0, 'calt' 0",
      color: 'var(--theme-editor-text)',
    }
  }, [bodyFont, fontPreference, monospaceFont])

  const loadPage = useCallback(async (current: Record<WorkspaceRole, SourceCursor>) => {
    if (!registry || loadingRef.current) return
    loadingRef.current = true
    setError(null)
    try {
      const pages = await Promise.all(ROLES.map(async (role) => {
        const cursor = current[role]
        if (cursor.done) return { role, days: [] as Day[] }
        const { days } = getWorkspaceStorage(workspaceIdForRole(registry, role))
        const fetched = cursor.oldest
          ? await days.listDaysBefore(cursor.oldest, PAGE_SIZE)
          : await days.listDays(PAGE_SIZE)
        return { role, days: fetched }
      }))
      // Show only dates both notebooks have covered, so a later page can never
      // insert a day above one that is already on screen.
      const boundaries = pages
        .filter(({ role, days }) => !current[role].done && days.length === PAGE_SIZE)
        .map(({ days }) => days[days.length - 1].dayId)
      const floor = boundaries.length ? boundaries.reduce((a, b) => (a > b ? a : b)) : null
      const accepted: SourceDay[] = []
      const next = { ...current }
      for (const { role, days } of pages) {
        const kept = floor ? days.filter((day) => day.dayId >= floor) : days
        accepted.push(...kept.map((day) => ({ role, day })))
        const oldest = kept.at(-1)?.dayId ?? current[role].oldest
        next[role] = {
          oldest,
          done: current[role].done || (days.length < PAGE_SIZE && kept.length === days.length),
        }
      }
      setEntries((previous) => [...previous, ...accepted].sort(compareSourceDays))
      setCursors(next)
    } catch (loadError) {
      console.error('[All timeline] load failed', { error: loadError })
      setError('Could not read your workspaces. Try again.')
    } finally {
      loadingRef.current = false
      setLoading(false)
    }
  }, [registry])

  useEffect(() => {
    void loadPage({ personal: { oldest: null, done: false }, team: { oldest: null, done: false } })
  }, [loadPage])

  const hasMore = !cursors.personal.done || !cursors.team.done

  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !hasMore || loading || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((records) => {
      if (records.some((record) => record.isIntersecting)) void loadPage(cursors)
    }, { rootMargin: '600px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [cursors, hasMore, loadPage, loading])

  const openSource = useCallback(async (role: WorkspaceRole, dayId: string) => {
    requestWorkspaceDay(role, dayId)
    await selectView(role)
  }, [selectView])

  const personalColor = registry?.personalColor ?? 'green'

  return (
    <section aria-label="All workspaces, read-only timeline" className="flex flex-col gap-4 pb-8">
      <p className="mx-auto mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-[var(--theme-text-muted)] sm:mt-0">
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <rect x="4" y="10" width="16" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
        Read-only · open a tag to edit
      </p>
      {loading && entries.length === 0 && (
        <p className="py-16 text-center text-sm text-[var(--theme-text-muted)]" role="status">Loading notes…</p>
      )}
      {!loading && entries.length === 0 && !error && (
        <p className="py-16 text-center text-sm text-[var(--theme-text-muted)]">No notes yet in Personal or Team.</p>
      )}
      {entries.map(({ role, day }) => {
        const heading = dayHeading(day.dayId, todayId)
        const label = `Open ${WORKSPACE_LABELS[role].name} on ${heading.relative ?? heading.humanDate}`
        const lines = day.contentMd.replace(/\n+$/, '').split('\n')
        return (
          <article
            key={`${role}:${day.dayId}`}
            aria-label={`${WORKSPACE_LABELS[role].name}, ${heading.relative ? `${heading.relative}, ` : ''}${heading.humanDate}`}
            className="day-editor-card relative rounded-[4px] border border-slate-200/60 bg-white p-4 [box-shadow:var(--theme-card-shadow)] max-sm:rounded-none max-sm:border-x-0"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <h3 className={`day-title ${heading.size} ${day.dayId > todayId ? 'opacity-70' : ''}`} style={{ fontFamily: titleFontFamily }}>
                {heading.relative
                  ? <><span className="font-bold text-[var(--theme-title)]">{heading.relative}</span><span className="ml-2 font-normal text-[var(--theme-title-muted)]">{heading.humanDate}</span></>
                  : <span className="font-bold text-[var(--theme-title)]">{heading.humanDate}</span>}
              </h3>
              <WorkspaceTag view={role} personalColor={personalColor} label={label} onClick={() => void openSource(role, day.dayId)} />
            </div>
            <div className="mt-2" style={textStyle}>
              {lines.map((line, index) => (
                <p key={index} className="m-0 whitespace-pre-wrap break-words">
                  {line ? renderSyntaxLine(line, '', `${role}-${day.dayId}-${index}`) : <span>&nbsp;</span>}
                </p>
              ))}
            </div>
          </article>
        )
      })}
      {error && (
        <div className="flex flex-col items-center gap-2 py-6 text-center" role="alert">
          <p className="text-sm text-[var(--theme-danger-text)]">{error}</p>
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface)] px-4 text-sm font-semibold text-[var(--theme-text)]"
            onClick={() => void loadPage(cursors)}
          >
            Try again
          </button>
        </div>
      )}
      {hasMore && entries.length > 0 && (
        <div ref={sentinelRef} className="flex justify-center py-4">
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-full px-4 text-sm font-semibold text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]"
            onClick={() => void loadPage(cursors)}
          >
            Show older notes
          </button>
        </div>
      )}
    </section>
  )
}
