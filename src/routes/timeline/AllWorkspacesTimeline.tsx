import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { DayBlameDetails } from '../../components/timeline/DayBlame'
import { useShowAuthors, useWorkspaceDayAttribution, type DayAttributionSource } from '../../components/timeline/useDayAttribution'
import { authorHue, authorInitials, groupLineAttribution, type BlameGroup } from '../../lib/editor/blameGutter'
import { useOneDriveWorkspaces } from '../../store/useOneDriveWorkspaces'
import { getWorkspaceStorage, useWorkspaceStore } from '../../lib/workspaceRuntime'
import { requestWorkspaceDay } from '../../lib/workspacePresentation'
import { WORKSPACE_SYNC_COMPLETED_EVENT, type WorkspaceSyncCompletedEvent } from '../../lib/workspaceEvents'
import { useSettingsStore } from '../../store/useSettingsStore'
import { WorkspaceTag } from '../../components/workspaces/WorkspaceBadge'
import { renderSyntaxLine } from './syntaxHighlight'
import {
  compareSourceDays,
  emptyWorkspaceCursors,
  mergeWorkspacePages,
  type SourceCursor,
  type SourceDay,
} from './allWorkspacesPages'

const PAGE_SIZE = 20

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
  const groups = useMemo(
    () => new Map(groupLineAttribution(attribution ?? [], day.dayId, lines).map((group) => [group.start, group])),
    [attribution, day.dayId, lines],
  )
  const contentRef = useRef<HTMLDivElement>(null)
  const [details, setDetails] = useState<{ group: BlameGroup; anchor: HTMLElement; top: number } | null>(null)
  const toggleDetails = (group: BlameGroup, anchor: HTMLElement) => {
    const top = anchor.getBoundingClientRect().bottom - contentRef.current!.getBoundingClientRect().top + 4
    setDetails((current) => current?.group.start === group.start ? null : { group, anchor, top })
  }
  return (
    <div
      ref={contentRef}
      className={`relative mt-2 ${source ? 'grid grid-cols-[44px_minmax(0,1fr)] sm:grid-cols-[36px_minmax(0,1fr)]' : ''}`}
      style={style}
    >
      {lines.map((line, index) => {
        const group = groups.get(index)
        return (
          <Fragment key={index}>
            {group && (
              <div
                className="relative flex items-start justify-center"
                style={{ gridColumn: 1, gridRow: `${group.start + 1} / ${group.end + 2}`, '--blame-hue': authorHue(group.author) } as React.CSSProperties}
              >
                {group.start !== group.end && (
                  <span aria-hidden="true" className="absolute bottom-2 top-4 w-0.5 rounded-full bg-[hsl(var(--blame-hue)_var(--theme-blame-saturation)_var(--theme-blame-lightness))]" />
                )}
                <button
                  type="button"
                  className="z-10 inline-flex min-h-6 w-full items-center justify-center rounded focus-visible:outline-[var(--theme-accent)]"
                  aria-label={group.author || 'Unknown author'}
                  title={group.author || 'Unknown author'}
                  aria-haspopup="dialog"
                  aria-expanded={details?.group.start === group.start}
                  onClick={(event) => toggleDetails(group, event.currentTarget)}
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
        )
      })}
      {source && details && <DayBlameDetails {...details} left={0} onClose={() => setDetails(null)} />}
    </div>
  )
}

const joinNames = (names: string[]) =>
  names.length <= 1 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`

// A read projection of every notebook. It never writes: no editor mounts, and
// opening a day switches to its own workspace first.
export default function AllWorkspacesTimeline() {
  const showAuthors = useShowAuthors()
  const authorSources = useOneDriveWorkspaces()
  const registry = useWorkspaceStore((state) => state.registry)
  const selectView = useWorkspaceStore((state) => state.selectView)
  const fontPreference = useSettingsStore((state) => state.fontPreference)
  const bodyFont = useSettingsStore((state) => state.bodyFont)
  const monospaceFont = useSettingsStore((state) => state.monospaceFont)
  const workspaces = useMemo(() => registry?.workspaces ?? [], [registry])
  const workspaceIds = useMemo(() => workspaces.map((workspace) => workspace.id), [workspaces])
  const [entries, setEntries] = useState<SourceDay[]>([])
  const [cursors, setCursors] = useState<Record<string, SourceCursor>>(() => emptyWorkspaceCursors(workspaceIds))
  const latestCursors = useRef<Record<string, SourceCursor>>(emptyWorkspaceCursors(workspaceIds))
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const retryRefresh = useRef(false)
  const loadingRef = useRef(false)
  const oldestShown = useRef<string | null>(null)
  const refreshPending = useRef(false)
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

  const loadPage = useCallback(async function loadPage(current?: Record<string, SourceCursor>) {
    if (!workspaceIds.length || (current && current !== latestCursors.current)) return
    const refresh = current === undefined
    if (loadingRef.current) {
      if (refresh) refreshPending.current = true
      return
    }
    const start = current ?? emptyWorkspaceCursors(workspaceIds)
    loadingRef.current = true
    setError(null)
    try {
      const floor = refresh ? oldestShown.current : null
      if (floor) {
        // Preserve the date range already on screen, even if its oldest note
        // was deleted. Newer notes can arrive in any workspace.
        const sources = await Promise.all(workspaceIds.map(async (workspaceId) => {
          const { days } = getWorkspaceStorage(workspaceId)
          const [currentDays, older] = await Promise.all([days.listDaysSince(floor), days.listDaysBefore(floor, 1)])
          return { workspaceId, currentDays, done: older.length === 0 }
        }))
        const updated = sources.flatMap(({ workspaceId, currentDays }) => currentDays.map((day) => ({ workspaceId, day })))
        if (updated.length > 0) {
          const next: Record<string, SourceCursor> = {}
          for (const { workspaceId, done } of sources) next[workspaceId] = { oldest: floor, done }
          setEntries(updated.sort((left, right) => compareSourceDays(left, right, workspaceIds)))
          latestCursors.current = next
          setCursors(next)
          return
        }
      }
      const pages = await Promise.all(workspaceIds.map(async (workspaceId) => {
        const cursor = start[workspaceId] ?? { oldest: null, done: false }
        if (cursor.done) return { workspaceId, days: [] as Day[] }
        const { days } = getWorkspaceStorage(workspaceId)
        const fetched = cursor.oldest
          ? await days.listDaysBefore(cursor.oldest, PAGE_SIZE)
          : await days.listDays(PAGE_SIZE)
        return { workspaceId, days: fetched }
      }))
      const { accepted, next } = mergeWorkspacePages(pages, start, PAGE_SIZE, workspaceIds)
      oldestShown.current = accepted.at(-1)?.day.dayId ?? (refresh ? null : oldestShown.current)
      setEntries((previous) => (refresh ? accepted : [...previous, ...accepted])
        .sort((left, right) => compareSourceDays(left, right, workspaceIds)))
      latestCursors.current = next
      setCursors(next)
    } catch (loadError) {
      console.error('[All timeline] load failed', { error: loadError })
      retryRefresh.current = refresh
      setError('Could not read your workspaces. Try again.')
    } finally {
      loadingRef.current = false
      setLoading(false)
      if (refreshPending.current) {
        refreshPending.current = false
        void loadPage()
      }
    }
  }, [workspaceIds])

  useEffect(() => {
    if (!workspaceIds.length) return
    const unsubscribes = workspaceIds.map((workspaceId) => getWorkspaceStorage(workspaceId)
      .database.subscribeDatabasePersisted(() => { void loadPage() }))
    const handleSyncCompleted = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceSyncCompletedEvent>).detail
      if (!detail || workspaceIds.includes(detail.workspaceId)) void loadPage()
    }
    window.addEventListener(WORKSPACE_SYNC_COMPLETED_EVENT, handleSyncCompleted)
    void loadPage()
    return () => {
      unsubscribes.forEach((stop) => stop())
      window.removeEventListener(WORKSPACE_SYNC_COMPLETED_EVENT, handleSyncCompleted)
    }
  }, [loadPage, workspaceIds])

  // All opens at its newest notes, not at the previous workspace's offset.
  useEffect(() => {
    const frame = requestAnimationFrame(() => window.scrollTo(0, 0))
    return () => cancelAnimationFrame(frame)
  }, [])

  const hasMore = workspaceIds.some((workspaceId) => !(cursors[workspaceId]?.done ?? false))

  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !hasMore || loading || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((records) => {
      if (records.some((record) => record.isIntersecting)) void loadPage(cursors)
    }, { rootMargin: '600px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [cursors, hasMore, loadPage, loading])

  const openSource = useCallback(async (workspaceId: string, dayId: string) => {
    requestWorkspaceDay(workspaceId, dayId)
    await selectView(workspaceId)
  }, [selectView])

  const workspaceById = useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    [workspaces],
  )
  const workspaceNames = workspaces.map((workspace) => workspace.name)
  const workspaceChoices = joinNames(workspaceNames)

  return (
    <section aria-label="All workspaces, read-only timeline" className="flex flex-col gap-4 pb-8">
      <p className="mx-auto mt-2 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-[var(--theme-text-muted)] sm:mt-0">
        <svg viewBox="0 0 24 24" className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <rect x="4" y="10" width="16" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
        Read-only · tap a workspace tag to edit
      </p>
      {loading && entries.length === 0 && (
        <p className="py-16 text-center text-sm text-[var(--theme-text-muted)]" role="status">Loading notes…</p>
      )}
      {!loading && entries.length === 0 && !error && (
        <p className="py-16 text-center text-sm text-[var(--theme-text-muted)]">No notes yet in {workspaceChoices}.</p>
      )}
      {entries.map(({ workspaceId, day }) => {
        const workspace = workspaceById.get(workspaceId)
        if (!workspace) return null
        const heading = dayHeading(day.dayId, todayId)
        const label = heading.relative
          ? `Open ${workspace.name}, ${heading.relative}`
          : `Open ${workspace.name} on ${heading.humanDate}`
        const future = day.dayId > todayId
        return (
          <article
            key={`${workspaceId}:${day.dayId}`}
            aria-label={`${workspace.name}, ${heading.relative ? `${heading.relative}, ` : ''}${heading.humanDate}`}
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
              <WorkspaceTag
                icon={workspace.icon}
                color={workspace.color}
                name={workspace.name}
                label={label}
                onClick={() => void openSource(workspaceId, day.dayId)}
              />
            </div>
            <ReadOnlyDayContent day={day} style={textStyle} source={showAuthors ? authorSources.find((source) => source.workspaceId === workspaceId) ?? null : null} />
          </article>
        )
      })}
      {error && (
        <div className="flex flex-col items-center gap-2 py-6 text-center" role="alert">
          <p className="text-sm text-[var(--theme-danger-text)]">{error}</p>
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface)] px-4 text-sm font-semibold text-[var(--theme-text)]"
            onClick={() => void loadPage(retryRefresh.current ? undefined : cursors)}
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
