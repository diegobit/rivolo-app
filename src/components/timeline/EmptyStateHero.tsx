import type { MutableRefObject } from 'react'
import { Link } from 'react-router-dom'
import AppLogo from '../AppLogo'
import type { AppIdentity } from '../../lib/appIdentity'

type EmptyStateHeroProps = {
  isLogoAnimating: boolean
  heroFontFamily: string
  buttonPrimaryClassName: string
  onStartToday: () => void
  heroLogoRef: MutableRefObject<HTMLImageElement | null>
  // The wordmark: plain Rivolo, or Rivolo × AIT.
  brand: AppIdentity
  // Personal and Team are the AIT workspaces; Rivolo is the single notebook.
  copy: 'rivolo' | 'personal' | 'team'
  // A Team notebook is shared, so it connects before anyone writes in it.
  requireConnection?: boolean
  // One line under Connect OneDrive saying what the sign-in sets up.
  setupNote?: string | null
  // AIT workspaces offer OneDrive first; Start Today stays below it.
  oneDriveSetup?: {
    busy: boolean
    error: string | null
    onConnect: () => void
  } | null
  // False while the OneDrive setup plan is still loading.
  actionsReady?: boolean
}

export default function EmptyStateHero({
  isLogoAnimating,
  heroFontFamily,
  buttonPrimaryClassName,
  onStartToday,
  heroLogoRef,
  brand,
  copy,
  requireConnection = false,
  setupNote = null,
  oneDriveSetup = null,
  actionsReady = true,
}: EmptyStateHeroProps) {

  return (
    <section className="hero-empty relative my-auto flex min-h-[60vh] flex-col items-center justify-center gap-8 px-6 py-16 text-center sm:px-12 sm:py-20">
      <div className="absolute right-0 -top-20 h-44 w-44 rounded-full bg-[rgb(var(--theme-accent-rgb)/0.10)] blur-3xl lg:-right-16" aria-hidden="true" />
      <div className="absolute -bottom-24 left-0 h-36 w-36 rounded-full bg-[rgb(var(--theme-accent-rgb)/0.10)] blur-3xl lg:-left-10" aria-hidden="true" />
      <div className="relative flex items-center justify-center">
        <span className="absolute -inset-6 rounded-full bg-white/70 blur-2xl" aria-hidden="true" />
        <AppLogo identity={brand} size="hero" logoRef={heroLogoRef} animating={isLogoAnimating} />
      </div>
      <div className="hero-copy max-w-[550px] space-y-4" style={{ fontFamily: heroFontFamily }}>
        {copy === 'personal' ? (
          <>
            <p className="text-2xl text-slate-600">Your own daily flow.</p>
            <p className="text-2xl text-slate-600">Personal notes stay yours.</p>
          </>
        ) : copy === 'team' ? (
          <>
            <p className="text-2xl text-slate-600">Your team’s daily flow.</p>
            <p className="text-2xl text-slate-600">Add your voice to the day.</p>
          </>
        ) : (
          <>
            <p className="text-2xl text-slate-600">Rivolo replaces notes <br className="hero-break" /> with a daily flow.</p>
            <p className="text-2xl text-slate-600">Structure emerges only <br className="hero-break" /> when you ask for it.</p>
          </>
        )}
        <p className="text-2xl text-slate-600">{copy === 'rivolo' ? 'Stop organizing. Start writing.' : 'Structure emerges only when you ask for it.'}</p>
      </div>
      {!actionsReady ? (
        // Holds the buttons' space so the hero does not jump when they appear.
        <div key="pending" className="min-h-[3.25rem]" aria-hidden="true" />
      ) : oneDriveSetup ? (
        <div key="onedrive" className="flex flex-col items-center gap-3">
          <button
            className={`${buttonPrimaryClassName} !h-auto min-h-12 px-6 py-3 text-base`}
            type="button"
            disabled={oneDriveSetup.busy}
            onClick={oneDriveSetup.onConnect}
          >
            {oneDriveSetup.busy ? 'Opening Microsoft sign-in…' : 'Connect OneDrive'}
          </button>
          {setupNote && <p className="max-w-xs text-sm text-slate-500">{setupNote}</p>}
          {requireConnection && (
            <Link
              className="inline-flex min-h-11 items-center rounded-full px-4 text-sm font-semibold text-[var(--theme-accent-text)] transition hover:bg-[rgb(var(--theme-accent-rgb)/0.10)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--theme-accent-rgb)/0.42)]"
              to="/settings#settings-sync"
            >
              Other options in Settings
            </Link>
          )}
          {oneDriveSetup.error && <p role="alert" className="max-w-xs text-sm text-rose-600">{oneDriveSetup.error}</p>}
          {!requireConnection && <button
            className="mt-2 inline-flex min-h-11 items-center rounded-full px-4 text-sm font-semibold text-[var(--theme-accent-text)] transition hover:bg-[rgb(var(--theme-accent-rgb)/0.10)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--theme-accent-rgb)/0.42)]"
            type="button"
            onClick={onStartToday}
          >
            Skip for now. Start Today
          </button>}
        </div>
      ) : requireConnection ? (
        // Without a deployment folder, Team connects from its Settings row.
        <div key="team-settings" className="flex flex-col items-center gap-3">
          <Link className={`${buttonPrimaryClassName} !h-auto min-h-12 px-6 py-3 text-base`} to="/settings#settings-sync">
            Connect the Team notebook
          </Link>
          <p className="max-w-xs text-sm text-slate-500">Team notes are shared, so they sync before you write.</p>
        </div>
      ) : (
        <div key="local" className="flex flex-col items-center gap-4">
          <button className={`${buttonPrimaryClassName} !h-auto min-h-12 px-6 py-3 text-base`} type="button" onClick={onStartToday}>
            Start Today
          </button>
          <p></p>
        </div>
      )}
    </section>
  )
}
