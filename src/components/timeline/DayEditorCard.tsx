import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import CodeMirror from '@uiw/react-codemirror'
import { EditorView, keymap } from '@codemirror/view'
import type { Extension } from '@codemirror/state'
import { createHighlightPlugin } from '../../lib/editor/searchHighlight'
import { todoKeymap, todoPointerHandler } from '../../lib/editor/todoExtensions'
import { wrapSelectionOnDelimiter } from '../../lib/editor/wrapSelection'
import { editorHighlights } from '../../lib/editorHighlights'
import type { Day } from '../../lib/dayRepository'
import { useSyncStore } from '../../store/useSyncStore'
import { useSettingsStore } from '../../store/useSettingsStore'
import { useIsNarrowViewport } from '../../hooks/useIsNarrowViewport'
import { DayBlameDetails } from './DayBlame'
import { useDayAttribution } from './useDayAttribution'
import { blameGutter, type BlameGroup } from '../../lib/editor/blameGutter'
import { hashtagCompletion } from '../../lib/editor/hashtagCompletion'
import { usePersonalWorkspaceShown } from '../../lib/workspaceRuntime'

type DayEditorCardProps = {
  day: Day
  shouldMountEditor: boolean
  isFuture: boolean
  isToday: boolean
  isYesterday: boolean
  isTomorrow: boolean
  heroReveal: boolean
  title: string
  humanDate: string
  datePart: string
  weekdayPart: string | undefined
  relativeLabel: string | null
  searchQuery: string
  quote: string | null
  dateError: string | null
  autocorrection: boolean
  markdownExtension: Extension
  editorTheme: Extension
  clearActiveLine: Extension
  titleFontFamily: string
  previousDayId: string | null
  nextDayId: string | null
  onChange: (dayId: string, value: string) => void
  onBlur: (dayId: string, event?: FocusEvent) => void
  onDelete: (dayId: string) => void
  onDateChange: (dayId: string, nextDayId: string) => void
  onFocusDay: (dayId: string, position: 'start' | 'end') => void
  onRequestEditorMount: (dayId: string, position: 'start' | 'end') => void
  registerEditor: (dayId: string, view: EditorView | null) => void
  registerDayRef: (dayId: string, node: HTMLDivElement | null) => void
}

type DayEditorCardHeaderProps = {
  day: Day
  isFuture: boolean
  isToday: boolean
  isYesterday: boolean
  isTomorrow: boolean
  title: string
  humanDate: string
  datePart: string
  weekdayPart: string | undefined
  relativeLabel: string | null
  titleFontFamily: string
  onDelete: (dayId: string) => void
  onDateChange: (dayId: string, nextDayId: string) => void
}

const getDayTitleSizeClass = (isToday: boolean, isYesterday: boolean, isTomorrow: boolean) => {
  if (isToday) {
    return 'text-[1.8rem]'
  }

  if (isYesterday || isTomorrow) {
    return 'text-[1.5rem]'
  }

  return 'text-[1.3rem]'
}

export const DayEditorCardHeader = ({
  day,
  isFuture,
  isToday,
  isYesterday,
  isTomorrow,
  title,
  humanDate,
  datePart,
  weekdayPart,
  relativeLabel,
  titleFontFamily,
  onDelete,
  onDateChange,
}: DayEditorCardHeaderProps) => {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const dateInputRef = useRef<HTMLInputElement | null>(null)
  const [showActionsMenu, setShowActionsMenu] = useState(false)

  useEffect(() => {
    if (!showActionsMenu) return

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && menuRef.current?.contains(target)) {
        return
      }
      setShowActionsMenu(false)
    }

    document.addEventListener('pointerdown', handlePointerDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [showActionsMenu])

  const handleOpenDatePicker = () => {
    const input = dateInputRef.current
    if (!input) return
    const picker = (input as HTMLInputElement & { showPicker?: () => void }).showPicker
    if (picker) {
      picker.call(input)
      return
    }
    input.focus()
    input.click()
  }

  const titleSizeClass = getDayTitleSizeClass(isToday, isYesterday, isTomorrow)
  let titleContent = <span className="font-bold text-[var(--theme-title)]">{title}</span>
  if (weekdayPart) {
    titleContent = (
      <>
        <span className="font-bold text-[var(--theme-title)]">{datePart}</span>
        <span className="ml-2 font-normal text-[var(--theme-title-muted)]">{weekdayPart}</span>
      </>
    )
  }
  if (relativeLabel) {
    titleContent = (
      <>
        <span className="font-bold text-[var(--theme-title)]">{relativeLabel}</span>
        <span className="ml-2 font-normal text-[var(--theme-title-muted)]">{humanDate}</span>
      </>
    )
  }

  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="relative flex min-w-0 items-center gap-2 text-left" onClick={handleOpenDatePicker}>
        <h3
          className={`day-title ${titleSizeClass} ${isFuture ? 'opacity-70' : ''}`}
          style={{ fontFamily: titleFontFamily }}
        >
          {titleContent}
        </h3>
        <input
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          type="date"
          aria-label={`Change date for ${day.dayId}`}
          value={day.dayId}
          ref={dateInputRef}
          onChange={(event) => void onDateChange(day.dayId, event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.currentTarget.blur()
            }
          }}
        />
      </div>
      <div className="flex items-center gap-2">
        <div ref={menuRef} className="relative touch-actions">
          <button
            className="flex h-11 w-11 items-center justify-center rounded-full border border-slate-200 bg-white shadow-sm transition hover:border-slate-300"
            type="button"
            aria-label="Open note actions"
            aria-expanded={showActionsMenu}
            aria-controls={`day-actions-${day.dayId}`}
            onClick={() => setShowActionsMenu((state) => !state)}
          >
            <img src="/dots-three.svg" alt="" className="h-4 w-4 opacity-70" />
          </button>
          {showActionsMenu && (
            <div id={`day-actions-${day.dayId}`} className="absolute right-0 top-12 z-10 min-w-[150px] rounded-xl border border-slate-200 bg-white p-1 shadow-lg sm:top-10">
              <button
                className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-rose-600 transition hover:bg-rose-50"
                type="button"
                onClick={() => {
                  setShowActionsMenu(false)
                  void onDelete(day.dayId)
                }}
              >
                <img
                  src="/trash.svg"
                  alt=""
                  className="h-4 w-4"
                  style={{
                    filter: 'invert(29%) sepia(51%) saturate(2878%) hue-rotate(341deg) brightness(91%) contrast(95%)',
                  }}
                />
                Delete note
              </button>
            </div>
          )}
        </div>
        <button
          className="flex h-11 w-11 items-center justify-center rounded-full border border-slate-200 bg-white opacity-0 shadow-sm transition hover:border-slate-300 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 touch-hide pointer-events-none sm:h-8 sm:w-8"
          type="button"
          aria-label="Delete"
          onClick={() => {
            void onDelete(day.dayId)
          }}
        >
          <img
            src="/trash.svg"
            alt=""
            className="h-4 w-4"
            style={{
              filter: 'invert(29%) sepia(51%) saturate(2878%) hue-rotate(341deg) brightness(91%) contrast(95%)',
            }}
          />
        </button>
      </div>
    </div>
  )
}

const DayEditorCard = memo(({
  day,
  shouldMountEditor,
  isFuture,
  isToday,
  isYesterday,
  isTomorrow,
  heroReveal,
  title,
  humanDate,
  datePart,
  weekdayPart,
  relativeLabel,
  searchQuery,
  quote,
  dateError,
  autocorrection,
  markdownExtension,
  editorTheme,
  clearActiveLine,
  titleFontFamily,
  previousDayId,
  nextDayId,
  onChange,
  onBlur,
  onDelete,
  onDateChange,
  onFocusDay,
  onRequestEditorMount,
  registerEditor,
  registerDayRef,
}: DayEditorCardProps) => {
  const usesAuthors = useSyncStore((state) => state.activeProvider === 'onedrive' || Boolean(state.status.daily))
  // Authors take 36px of line width, so phones show them only when asked. Wide
  // windows show them unless turned off, and widen the cards to make up for it.
  const narrowViewport = useIsNarrowViewport()
  const authors = useSettingsStore((state) => narrowViewport ? state.mobileAuthors : state.desktopAuthors)
  const personalShown = usePersonalWorkspaceShown()
  const showBlame = usesAuthors && authors && !personalShown
  const loadAttribution = showBlame && shouldMountEditor
  const containerRef = useRef<HTMLDivElement | null>(null)
  const detailsRef = useRef<HTMLDivElement | null>(null)
  const [details, setDetails] = useState<{ group: BlameGroup; left: number; top: number; content: string } | null>(null)
  const attribution = useDayAttribution(day.dayId, day.contentMd, day.updatedAt, loadAttribution)
  const openAuthorDetails = useCallback((group: BlameGroup, anchor: HTMLElement) => {
    const editor = anchor.closest('.cm-editor')
    const view = editor ? EditorView.findFromDOM(editor as HTMLElement) : null
    if (!view) return
    const content = view.state.doc.toString()
    const card = anchor.closest('.day-editor-card')?.getBoundingClientRect()
    if (!card) return
    const rect = anchor.getBoundingClientRect()
    setDetails((current) => current?.group.start === group.start && current.content === content ? null : {
      group, content, left: Math.max(8, Math.min(rect.left - card.left, card.width - 232)), top: rect.bottom - card.top + 4,
    })
  }, [])
  useEffect(() => {
    if (!details) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.cm-blame-badge')) return
      if (event.target instanceof Node && !detailsRef.current?.contains(event.target)) setDetails(null)
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setDetails(null) }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape) }
  }, [details])
  const authorsExtension = useMemo(() => showBlame ? blameGutter(day.dayId, attribution.attribution, openAuthorDetails) : [],
    [showBlame, day.dayId, attribution.attribution, openAuthorDetails])
  const searchHighlight = useMemo(() => createHighlightPlugin(searchQuery), [searchQuery])
  const hashtagSuggestions = useMemo(() => hashtagCompletion(day.dayId), [day.dayId])
  const quoteHighlight = useMemo(() => (quote ? createHighlightPlugin(quote) : null), [quote])
  const previewContent = useMemo(() => {
    const trimmed = day.contentMd.trim()
    if (!trimmed) {
      return ' '
    }

    return trimmed
      .split('\n')
      .slice(0, 14)
      .join('\n')
  }, [day.contentMd])

  useEffect(() => {
    return () => {
      registerEditor(day.dayId, null)
    }
  }, [day.dayId, registerEditor])

  useEffect(() => {
    return () => {
      document.body.dataset.dayEditorFocus = 'false'
    }
  }, [])

  const navigationKeymap = useMemo(
    () =>
      keymap.of([
        {
          key: 'ArrowUp',
          run: (view) => {
            if (!previousDayId) return false
            const { from, to } = view.state.selection.main
            if (from !== 0 || to !== 0) return false
            onFocusDay(previousDayId, 'end')
            return true
          },
        },
        {
          key: 'ArrowDown',
          run: (view) => {
            if (!nextDayId) return false
            const { from, to } = view.state.selection.main
            const end = view.state.doc.length
            if (from !== end || to !== end) return false
            onFocusDay(nextDayId, 'start')
            return true
          },
        },
      ]),
    [nextDayId, onFocusDay, previousDayId],
  )

  const writingAssistAttributes = useMemo(
    () =>
      EditorView.contentAttributes.of({
        spellcheck: autocorrection ? 'true' : 'false',
        autocorrect: autocorrection ? 'on' : 'off',
        autocapitalize: autocorrection ? 'sentences' : 'off',
      }),
    [autocorrection],
  )

  const editorExtensions = useMemo(() => {
    const extensions: Extension[] = [
      markdownExtension,
      editorTheme,
      clearActiveLine,
      EditorView.lineWrapping,
      writingAssistAttributes,
      wrapSelectionOnDelimiter,
      navigationKeymap,
      todoKeymap,
      todoPointerHandler,
      hashtagSuggestions,
      ...editorHighlights,
      authorsExtension,
    ]
    if (searchHighlight) {
      extensions.push(searchHighlight)
    }
    if (quoteHighlight) {
      extensions.push(quoteHighlight)
    }
    return extensions
  }, [
    authorsExtension,
    clearActiveLine,
    editorTheme,
    hashtagSuggestions,
    markdownExtension,
    navigationKeymap,
    quoteHighlight,
    searchHighlight,
    writingAssistAttributes,
  ])

  const handleContainerRef = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node
      registerDayRef(day.dayId, node)
    },
    [day.dayId, registerDayRef],
  )

  return (
    <div
      ref={handleContainerRef}
      data-scroll-target={isToday ? 'today' : undefined}
      className={`day-editor-card relative scroll-anchor group rounded-[4px] border p-4 transition max-sm:rounded-none max-sm:border-x-0 ${
        heroReveal ? 'hero-reveal' : ''
      } ${
        isFuture
          ? 'day-editor-card-future border-dashed border-slate-200/60 bg-white/70 [box-shadow:var(--theme-card-shadow-soft)] hover:border-slate-300/60'
          : 'border-slate-200/60 bg-white [box-shadow:var(--theme-card-shadow)] hover:border-slate-300/60'
      }`}
    >
      <DayEditorCardHeader
        day={day}
        isFuture={isFuture}
        isToday={isToday}
        isYesterday={isYesterday}
        isTomorrow={isTomorrow}
        title={title}
        humanDate={humanDate}
        datePart={datePart}
        weekdayPart={weekdayPart}
        relativeLabel={relativeLabel}
        titleFontFamily={titleFontFamily}
        onDelete={onDelete}
        onDateChange={onDateChange}
      />
      {dateError && (
        <div className="mt-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-600">
          {dateError}
        </div>
      )}
      {attribution.loading && <span role="status" className="sr-only">Loading authors…</span>}
      {attribution.failed && <span role="alert" className="sr-only">Could not load authors.</span>}
      {showBlame && details?.content === day.contentMd && <div ref={detailsRef}><DayBlameDetails {...details} onClose={() => setDetails(null)} /></div>}
      <div id={`day-blame-${day.dayId}`} className={`mt-3 overflow-hidden ${showBlame ? '' : 'rounded-xl'}`}>
        {shouldMountEditor ? (
          <CodeMirror
            value={day.contentMd}
            extensions={editorExtensions}
            onChange={(value) => onChange(day.dayId, value)}
            onFocus={() => {
              document.body.dataset.dayEditorFocus = 'true'
            }}
            onBlur={(event) => void onBlur(day.dayId, event.nativeEvent)}
            onCreateEditor={(view) => registerEditor(day.dayId, view)}
            basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLineGutter: false, autocompletion: false }}
          />
        ) : (
          <button
            className={`block min-h-[34px] w-full cursor-text rounded-xl border border-slate-100 bg-white px-2 py-1 text-left text-[0.98rem] leading-6 text-[var(--theme-editor-text)] transition hover:border-slate-200 ${showBlame ? 'pl-[42px]' : ''}`}
            type="button"
            aria-label={`Edit note for ${day.dayId}`}
            onClick={() => onRequestEditorMount(day.dayId, 'end')}
          >
            <pre className="max-h-64 overflow-hidden whitespace-pre-wrap break-words font-inherit text-inherit">
              {previewContent}
            </pre>
          </button>
        )}
      </div>
    </div>
  )
})

export default DayEditorCard
