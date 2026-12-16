type AccordionRowProps = {
  label: string
  summary?: string
  badgeText?: string
  badgeClass?: string
  isActive?: boolean
  isOpen: boolean
  onToggle: () => void
  panelId: string
  panelClassName?: string
  children: React.ReactNode
}

export default function AccordionRow({
  label,
  summary,
  badgeText,
  badgeClass,
  isActive,
  isOpen,
  onToggle,
  panelId,
  panelClassName = '',
  children,
}: AccordionRowProps) {
  // Inside a section card, a box means "this collapses": every collapsible row
  // owns its own box, and other controls stay unboxed.
  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      <button
        type="button"
        className="flex min-h-12 w-full items-center gap-2 px-3 py-2 text-left sm:px-4 outline-none transition-colors hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--theme-accent-muted-text)]"
        aria-expanded={isOpen}
        aria-controls={panelId}
        aria-description={summary && isActive ? 'Active provider' : undefined}
        onClick={onToggle}
      >
        {isActive !== undefined && (
          <svg
            // Phones skip the alignment spacer so the provider name keeps its width.
            className={`h-4 w-4 shrink-0 text-[var(--theme-accent)] ${isActive ? '' : 'hidden sm:invisible sm:block'}`}
            viewBox="0 0 20 20"
            fill="currentColor"
            aria-hidden="true"
          >
            <path
              fillRule="evenodd"
              d="M16.7 5.3a1 1 0 0 1 0 1.4l-7.5 7.5a1 1 0 0 1-1.4 0L3.3 9.7a1 1 0 1 1 1.4-1.4l3.3 3.29 6.8-6.79a1 1 0 0 1 1.4 0Z"
              clipRule="evenodd"
            />
          </svg>
        )}
        <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-3">
          <span className={`min-w-0 break-words text-sm font-semibold text-slate-700 ${summary ? 'sm:shrink-0' : ''}`}>{label}</span>
          {summary && <span className="min-w-0 flex-1 break-words text-xs text-slate-500 sm:text-right">{summary}</span>}
        </span>
        {badgeText && (
          <span className={`shrink-0 rounded-full px-2 py-1 text-xs font-semibold ${badgeClass}`}>
            {badgeText}
          </span>
        )}
        <svg
          className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          viewBox="0 0 20 20"
          fill="currentColor"
          aria-hidden="true"
        >
          <path
            fillRule="evenodd"
            d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.58l3.3-3.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.42Z"
            clipRule="evenodd"
          />
        </svg>
      </button>

      {isOpen && (
        <div
          id={panelId}
          className={`space-y-4 px-3 pb-4 sm:px-4 ${panelClassName}`}
        >
          {children}
        </div>
      )}
    </div>
  )
}
