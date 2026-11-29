import type { PersonalColor, WorkspaceView } from '../../lib/workspaceRuntime'
import { WORKSPACE_LABELS, workspaceTone } from '../../lib/workspacePresentation'

const PersonGlyph = () => (
  <svg viewBox="0 0 20 20" className="h-[1.15em] w-[1.15em]" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <circle cx="10" cy="6.5" r="3" />
    <path d="M4 16.5c.6-3 3-4.8 6-4.8s5.4 1.8 6 4.8" strokeLinecap="round" />
  </svg>
)

const TeamGlyph = () => (
  <svg viewBox="0 0 20 20" className="h-[1.15em] w-[1.15em]" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <circle cx="7.5" cy="7" r="2.6" />
    <circle cx="13.6" cy="7.8" r="2.1" />
    <path d="M2.8 16c.5-2.6 2.4-4.1 4.7-4.1s4.2 1.5 4.7 4.1M12.4 12.2c2.3-.4 4.2.9 4.8 3.4" strokeLinecap="round" />
  </svg>
)

const BlendGlyph = () => (
  <svg viewBox="0 0 20 20" className="h-[1.15em] w-[1.15em]" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <circle cx="7.4" cy="10" r="4.4" />
    <circle cx="12.6" cy="10" r="4.4" />
  </svg>
)

type WorkspaceBadgeProps = {
  view: WorkspaceView
  personalColor: PersonalColor
  size?: 'trigger' | 'option'
  animateKey?: string
}

export default function WorkspaceBadge({ view, personalColor, size = 'trigger', animateKey }: WorkspaceBadgeProps) {
  // Team carries the AIT artwork: branding follows the workspace.
  const artwork = view === 'team' ? 'ait' : undefined
  const dimension = size === 'trigger' ? 'h-[30px] w-[30px] text-[18px]' : 'h-7 w-7 text-[16px]'
  return (
    <span
      aria-hidden="true"
      data-tone={workspaceTone(view, personalColor)}
      data-artwork={artwork}
      className={`workspace-tone workspace-badge grid shrink-0 place-items-center rounded-full border border-[var(--ws-ring)] bg-[var(--ws-bg)] text-[var(--ws-ink)] ${dimension}`}
    >
      <span key={animateKey} className={`grid place-items-center ${animateKey ? 'workspace-badge-enter' : ''}`}>
        {view === 'personal' && <PersonGlyph />}
        {view === 'team' && (artwork
          ? <>
              {/* The brand colours in light mode, the white mark in dark mode. */}
              <img src="/ait-brain.svg" alt="" className={`ait-brain ait-brain-light ${size === 'trigger' ? 'h-[19px]' : 'h-[16px]'} w-auto`} />
              <img src="/ait-brain-white.svg" alt="" className={`ait-brain ait-brain-white ${size === 'trigger' ? 'h-[18px]' : 'h-[15px]'} w-auto`} />
            </>
          : <TeamGlyph />)}
        {view === 'all' && <BlendGlyph />}
      </span>
    </span>
  )
}

export const WorkspaceTag = ({ view, personalColor, onClick, label }: {
  view: 'personal' | 'team'
  personalColor: PersonalColor
  onClick?: () => void
  label: string
}) => (
  <button
    type="button"
    data-tone={workspaceTone(view, personalColor)}
    className="workspace-tone relative inline-flex min-h-7 items-center after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] rounded-full border border-[var(--ws-ring)] bg-[var(--ws-bg)] px-2.5 text-xs font-medium text-[var(--ws-ink)] transition hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ws-ink)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--theme-surface)]"
    aria-label={label}
    title={label}
    onClick={onClick}
  >
    {WORKSPACE_LABELS[view].name}
  </button>
)
