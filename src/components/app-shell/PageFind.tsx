import { useEffect, useRef, useState } from 'react'
import { isPrimaryModifierPressed } from '../../lib/device'

const HIGHLIGHT_NAME = 'rivolo-page-find'
const buttonClass = 'flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-lg hover:bg-[var(--theme-hover)] disabled:opacity-40'

type FindWindow = Window & {
  find?: (query: string, caseSensitive: boolean, backwards: boolean, wrap: boolean) => boolean
}

export default function PageFind() {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [noMatch, setNoMatch] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const currentMatch = useRef<Range | null>(null)

  useEffect(() => {
    const openFind = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || !isPrimaryModifierPressed(event) ||
        !event.shiftKey || event.altKey || event.key.toLowerCase() !== 'f') return
      if (typeof (window as FindWindow).find !== 'function' || document.querySelector('[aria-modal="true"]')) return
      event.preventDefault()
      if (inputRef.current) {
        inputRef.current.focus({ preventScroll: true })
        inputRef.current.select()
        return
      }
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setOpen(true)
    }
    window.addEventListener('keydown', openFind, true)
    return () => window.removeEventListener('keydown', openFind, true)
  }, [])

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus({ preventScroll: true })
    return () => { globalThis.CSS?.highlights?.delete(HIGHLIGHT_NAME) }
  }, [open])

  const close = () => {
    setOpen(false)
    setQuery('')
    setNoMatch(false)
    currentMatch.current = null
    returnFocus.current?.focus({ preventScroll: true })
  }

  const find = (text: string, backwards = false) => {
    const browser = window as FindWindow
    const selection = window.getSelection()
    const form = formRef.current
    const input = inputRef.current
    if (!selection || !form || !input || !browser.find) return
    const inputStart = input.selectionStart
    const inputEnd = input.selectionEnd

    // The browser advances from the DOM selection. Keep a copy while the
    // search field has focus so Enter can navigate between matches.
    const previous = currentMatch.current
    if (previous && !previous.collapsed) {
      selection.removeAllRanges()
      selection.addRange(previous)
    }
    // The browser would otherwise find the query in the search field itself.
    form.style.visibility = 'hidden'
    let found: boolean
    try {
      found = Boolean(text) && browser.find(text, false, backwards, true)
    } finally {
      form.style.visibility = ''
    }
    currentMatch.current = found && selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null
    input.focus({ preventScroll: true })
    input.setSelectionRange(inputStart, inputEnd)
    const highlights = globalThis.CSS?.highlights
    highlights?.delete(HIGHLIGHT_NAME)
    if (currentMatch.current && typeof Highlight === 'function') {
      highlights?.set(HIGHLIGHT_NAME, new Highlight(currentMatch.current))
    }
    setNoMatch(Boolean(text) && !found)
  }

  if (!open) return null

  return (
    <form
      ref={formRef}
      role="search"
      aria-label="Find in page"
      className="fixed right-3 top-[max(0.75rem,env(safe-area-inset-top))] z-[60] w-[min(23rem,calc(100%-1.5rem))] rounded-xl border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] p-2 text-[var(--theme-text)] shadow-[var(--theme-float-shadow)]"
      onSubmit={(event) => { event.preventDefault(); find(query) }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
        } else if (event.key === 'Enter' && event.shiftKey && event.target === inputRef.current) {
          event.preventDefault()
          find(query, true)
        }
      }}
    >
      <div className="flex items-center gap-1">
        <input
          ref={inputRef}
          type="search"
          aria-label="Find in page"
          placeholder="Find in page"
          className="h-11 min-w-0 flex-1 rounded-lg border border-[var(--theme-border)] bg-[var(--theme-surface)] px-3 text-base"
          value={query}
          onChange={(event) => {
            const value = event.currentTarget.value
            setQuery(value)
            currentMatch.current = null
            if (!(event.nativeEvent as InputEvent).isComposing) find(value)
          }}
          onCompositionEnd={(event) => find(event.currentTarget.value)}
        />
        <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" className={buttonClass} disabled={!query} onClick={() => find(query, true)}>↑</button>
        <button type="submit" aria-label="Next match" title="Next match (Enter)" className={buttonClass} disabled={!query}>↓</button>
        <button type="button" aria-label="Close find in page" className={buttonClass} onClick={close}>×</button>
      </div>
      <p role="status" className={noMatch ? 'px-3 pt-1 text-xs text-[var(--theme-text-muted)]' : 'sr-only'}>{noMatch ? 'No matches' : ''}</p>
    </form>
  )
}
