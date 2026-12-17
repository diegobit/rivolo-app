import { useEffect, useRef } from 'react'
import { formatDayTitle } from '../../lib/dates'
import type { BlameGroup } from '../../lib/editor/blameGutter'

type DayBlameDetailsProps = {
  group: BlameGroup
  // The badge that opened it, which gets focus back.
  anchor: HTMLElement
  left: number
  top: number
  onClose: () => void
}

export function DayBlameDetails({ group, anchor, left, top, onClose }: DayBlameDetailsProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const close = useRef(onClose)
  useEffect(() => { close.current = onClose }, [onClose])

  useEffect(() => {
    // Opened from the keyboard: a pointer leaves focus in the editor.
    const opener = document.activeElement === anchor ? anchor : null
    if (opener) closeRef.current?.focus({ preventScroll: true })
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || dialogRef.current?.contains(event.target) || anchor.contains(event.target)) return
      close.current()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close.current() }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
      opener?.focus({ preventScroll: true })
    }
  }, [anchor])

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label="Line author details"
      className="absolute z-20 w-56 max-w-[calc(100%-16px)] rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-600 shadow-lg"
      style={{ left, top }}
    >
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 break-words py-2 font-semibold">{group.author || 'Unknown author'}</p>
        <button
          ref={closeRef}
          type="button"
          aria-label="Close author details"
          onClick={onClose}
          className="-mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-lg hover:bg-slate-50"
        >
          ×
        </button>
      </div>
      {group.dates.map((date) => <time key={date} dateTime={date} className="block">{formatDayTitle(date)}</time>)}
    </div>
  )
}
