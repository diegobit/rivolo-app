// The summary of a Settings <details className="settings-disclosure">: a full
// row with a chevron that turns when open, like the provider rows.
export default function DisclosureSummary({ children }: { children: React.ReactNode }) {
  return (
    <summary className="-mx-2 flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-lg px-2 text-sm font-medium text-slate-600 outline-none hover:text-slate-800 focus-visible:ring-2 focus-visible:ring-[var(--theme-accent-text)]">
      <span>{children}</span>
      <svg className="settings-chevron h-4 w-4 shrink-0 text-slate-500" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
        <path
          fillRule="evenodd"
          d="M5.3 7.3a1 1 0 0 1 1.4 0L10 10.58l3.3-3.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 0 1 0-1.42Z"
          clipRule="evenodd"
        />
      </svg>
    </summary>
  )
}
