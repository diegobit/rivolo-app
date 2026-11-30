import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Day } from '../../lib/dayRepository'
import { addDays, formatHumanDate, getTodayId, parseDayId } from '../../lib/dates'
import { isIOS } from '../../lib/device'
import { authorHue, authorInitials, groupLineAttribution, type BlameGroup } from '../../lib/editor/blameGutter'
import {
  getBodyFontFamily,
  getMonospaceFontFamily,
  getMonospaceFontLetterSpacing,
  getMonospaceFontSize,
  getTitleFontFamily,
} from '../../lib/fonts'
import {
  getWorkspaceProviders,
  getWorkspaceStorage,
  useWorkspaceStore,
  type WorkspaceRole,
} from '../../lib/workspaceRuntime'
import { workspaceIdForRole } from '../../lib/workspaceRegistry'
import { useSettingsStore } from '../../store/useSettingsStore'
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport'
import { DayBlameDetails } from '../../components/timeline/DayBlame'
import { useWorkspaceDayAttribution, type DayAttributionSource } from '../../components/timeline/useDayAttribution'
import { WorkspaceTag } from '../../components/workspaces/WorkspaceBadge'
import { requestWorkspaceDay, WORKSPACE_LABELS } from '../../lib/workspacePresentation'
import { renderSyntaxLine } from './syntaxHighlight'
import { compareSourceDays, mergeWorkspacePages, type SourceCursor, type SourceDay } from './allWorkspacesPages'

const PAGE_SIZE = 20
const ROLES: WorkspaceRole[] = ['personal', 'team']

// Matches the day titles in the editable timeline.
const MAX_WEEKDAY_OFFSET = 14

const dayHeading = (dayId: string, todayId: string) => {
  const diff = Math.round((parseDayId(dayId).getTime() - parseDayId(todayId).getTime()) / 86_400_000)
  const humanDate = formatHumanDate(dayId, todayId, { includeRelativeLabel: false, includeWeekday: Math.abs(diff) <= MAX_WEEKDAY_OFFSET })
  const [datePart, weekdayPart] = humanDate.split(', ')
  const relative = dayId === todayId ? 'Today'
    : dayId === addDays(todayId, -1) ? 'Yesterday'
      : dayId === addDays(todayId, 1) ? 'Tomorrow' : null
  return { relative, humanDate, datePart, weekdayPart, size: relative === 'Today' ? 'text-[1.8rem]' : relative ? 'text-[1.5rem]' : 'text-[1.3rem]' }
}

function ReadOnlyDayContent({ day, style, source }: { day: Day; style: React.CSSProperties; source: DayAttributionSource | null }) {
  const { attribution } = useWorkspaceDayAttribution(day.dayId, day.contentMd, day.updatedAt, source)
  const lines = useMemo(() => day.contentMd.replace(/\n+$/, '').split('\n'), [day.contentMd])
  const groups = useMemo(() => new Map(groupLineAttribution(attribution ?? [], day.dayId, lines).map((group) => [group.start, group])),
    [attribution, day.dayId, lines])
  const contentRef = useRef<HTMLDivElement>(null)
  const [details, setDetails] = useState<{ group: BlameGroup; anchor: HTMLButtonElement; top: number } | null>(null)

  useEffect(() => {
    if (!details) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !contentRef.current?.contains(event.target)) setDetails(null)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setDetails(null)
      details.anchor.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [details])

  return (
    <div ref={contentRef} className={`relative mt-2 ${source ? 'grid grid-cols-[44px_minmax(0,1fr)] sm:grid-cols-[36px_minmax(0,1fr)]' : ''}`} style={style}>
      {lines.map((line, index) => {
        const group = groups.get(index)
        return <Fragment key={index}>
          {group && (
            <div
              className="relative flex items-start justify-center"
              style={{ gridColumn: 1, gridRow: `${group.start + 1} / ${group.end + 2}`, '--blame-hue': authorHue(group.author) } as React.CSSProperties}
            >
              {group.start !== group.end && <span aria-hidden="true" className="absolute bottom-2 top-4 w-0.5 rounded-full bg-[hsl(var(--blame-hue)_var(--theme-blame-saturation)_var(--theme-blame-lightness))]" />}
              <button
                type="button"
                className="z-10 inline-flex min-h-6 w-full items-center justify-center rounded focus-visible:outline-[var(--theme-accent)]"
                aria-label={group.author || 'Unknown author'}
                title={group.author || 'Unknown author'}
                aria-haspopup="dialog"
                aria-expanded={details?.group.start === group.start}
                onClick={(event) => {
                  const anchor = event.currentTarget
                  const top = anchor.getBoundingClientRect().bottom - contentRef.current!.getBoundingClientRect().top + 4
                  setDetails((current) => current?.group.start === group.start ? null : { group, anchor, top })
                }}
              >
                <span className="flex h-5 w-7 items-center justify-center rounded-full bg-[hsl(var(--blame-hue)_var(--theme-blame-saturation)_var(--theme-blame-lightness))] font-sans text-[11px] font-semibold text-[hsl(var(--blame-hue)_45%_var(--theme-blame-text-lightness))]">
                  {authorInitials(group.author)}
                </span>
              </button>
            </div>
          )}
          <p className="m-0 whitespace-pre-wrap break-words" style={source ? { gridColumn: 2, gridRow: index + 1 } : undefined}>
            {line ? renderSyntaxLine(line, '', `${day.dayId}-${index}`) : <span>&nbsp;</span>}
          </p>
        </Fragment>
      })}
      {details && <DayBlameDetails group={details.group} left={0} top={details.top} onClose={() => {
        setDetails(null)
        details.anchor.focus({ preventScroll: true })
      }} />}
    </div>
  )
}

// A read projection of both notebooks. It never writes: no editor mounts, and
// opening a day switches to its own workspace first.
export default function AllWorkspacesTimeline() {
  const registry = useWorkspaceStore((state) => state.registry)
  const selectView = useWorkspaceStore((state) => state.selectView)
  const fontPreference = useSettingsStore((state) => state.fontPreference)
  const bodyFont = useSettingsStore((state) => state.bodyFont)
  const monospaceFont = useSettingsStore((state) => state.monospaceFont)
  const narrow = useIsNarrowViewport()
  const showAuthors = useSettingsStore((state) => narrow ? state.mobileAuthors : state.desktopAuthors)
  const teamId = registry ? workspaceIdForRole(registry, 'team') : null
  const [authorsSource, setAuthorsSource] = useState<DayAttributionSource | null>(null)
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

  useEffect(() => {
    if (!showAuthors || !teamId) return
    let cancelled = false
    const { sync } = getWorkspaceProviders(teamId)
    void (async () => {
      const provider = await sync.getActiveProviderId()
      if (!provider || cancelled) return
      const status = await sync.getProviderStatus(provider)
      if (!cancelled) setAuthorsSource(provider === 'onedrive' || status.daily ? { workspaceId: teamId, provider, status } : null)
    })().catch((error) => {
      if (!cancelled) console.error('[All timeline] could not read Team attribution source', error)
    })
    return () => { cancelled = true }
  }, [showAuthors, teamId])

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
      const { accepted, next } = mergeWorkspacePages(pages, current, PAGE_SIZE)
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

  // All opens at its newest notes, not at the previous workspace's offset.
  useEffect(() => {
    const frame = requestAnimationFrame(() => window.scrollTo(0, 0))
    return () => cancelAnimationFrame(frame)
  }, [])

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
        Read-only · open Personal or Team to edit
      </p>
      {loading && entries.length === 0 && (
        <p className="py-16 text-center text-sm text-[var(--theme-text-muted)]" role="status">Loading notes…</p>
      )}
      {!loading && entries.length === 0 && !error && (
        <p className="py-16 text-center text-sm text-[var(--theme-text-muted)]">No notes yet in Personal or Team.</p>
      )}
      {entries.map(({ role, day }) => {
        const heading = dayHeading(day.dayId, todayId)
        const label = heading.relative
          ? `Open ${WORKSPACE_LABELS[role].name}, ${heading.relative}`
          : `Open ${WORKSPACE_LABELS[role].name} on ${heading.humanDate}`
        const future = day.dayId > todayId
        const source = role === 'team' && showAuthors && authorsSource?.workspaceId === teamId ? authorsSource : null
        return (
          <article
            key={`${role}:${day.dayId}`}
            aria-label={`${WORKSPACE_LABELS[role].name}, ${heading.relative ? `${heading.relative}, ` : ''}${heading.humanDate}`}
            className={`day-editor-card relative rounded-[4px] border p-4 max-sm:rounded-none max-sm:border-x-0 ${future
              ? 'day-editor-card-future border-dashed border-slate-200/60 bg-white/70 [box-shadow:var(--theme-card-shadow-soft)]'
              : 'border-slate-200/60 bg-white [box-shadow:var(--theme-card-shadow)]'}`}
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <h3 className={`day-title ${heading.size} ${future ? 'opacity-70' : ''}`} style={{ fontFamily: titleFontFamily }}>
                {heading.relative
                  ? <><span className="font-bold text-[var(--theme-title)]">{heading.relative}</span><span className="ml-2 font-normal text-[var(--theme-title-muted)]">{heading.humanDate}</span></>
                  : heading.weekdayPart
                    ? <><span className="font-bold text-[var(--theme-title)]">{heading.datePart}</span><span className="ml-2 font-normal text-[var(--theme-title-muted)]">{heading.weekdayPart}</span></>
                    : <span className="font-bold text-[var(--theme-title)]">{heading.humanDate}</span>}
              </h3>
              <WorkspaceTag view={role} personalColor={personalColor} label={label} onClick={() => void openSource(role, day.dayId)} />
            </div>
            <ReadOnlyDayContent key={source ? 'authors' : 'plain'} day={day} style={textStyle} source={source} />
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
