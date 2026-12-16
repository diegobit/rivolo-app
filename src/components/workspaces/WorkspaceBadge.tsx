import type { WorkspaceArtwork } from '../../lib/deploymentPolicy'
import type { WorkspaceColor, WorkspaceIcon } from '../../lib/workspaceRegistry'

const Glyph = ({ children }: { children: React.ReactNode }) => (
  <svg
    viewBox="0 0 20 20"
    className="h-[1.15em] w-[1.15em]"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
)

const PersonGlyph = () => (
  <Glyph>
    <circle cx="10" cy="6.5" r="3" />
    <path d="M4 16.5c.6-3 3-4.8 6-4.8s5.4 1.8 6 4.8" />
  </Glyph>
)

const TeamGlyph = () => (
  <Glyph>
    <circle cx="7.5" cy="7" r="2.6" />
    <circle cx="13.6" cy="7.8" r="2.1" />
    <path d="M2.8 16c.5-2.6 2.4-4.1 4.7-4.1s4.2 1.5 4.7 4.1M12.4 12.2c2.3-.4 4.2.9 4.8 3.4" />
  </Glyph>
)

const BriefcaseGlyph = () => (
  <Glyph>
    <rect x="3" y="6.5" width="14" height="10" rx="2" />
    <path d="M7.5 6.5V5.2A1.2 1.2 0 0 1 8.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2v1.3M3 11.5h14M9 11.5v1.8h2v-1.8" />
  </Glyph>
)

const HomeGlyph = () => (
  <Glyph>
    <path d="M3.5 9.6 10 4l6.5 5.6M5.5 8.4V16h9V8.4M8.5 16v-4h3v4" />
  </Glyph>
)

const BookGlyph = () => (
  <Glyph>
    <path d="M10 5.6C8.5 4.6 6.6 4.3 5 4.8v10c1.6-.5 3.5-.2 5 .8 1.5-1 3.4-1.3 5-.8v-10c-1.6-.5-3.5-.2-5 .8ZM10 5.6v10" />
  </Glyph>
)

const SparkGlyph = () => (
  <Glyph>
    <path d="M10 3.5 11.7 8.3 16.5 10l-4.8 1.7L10 16.5l-1.7-4.8L3.5 10l4.8-1.7L10 3.5Z" />
  </Glyph>
)

const FolderGlyph = () => (
  <Glyph>
    <path d="M3 7a1.5 1.5 0 0 1 1.5-1.5h3L9 7.5h6.5A1.5 1.5 0 0 1 17 9v5.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z" />
  </Glyph>
)

const CompassGlyph = () => (
  <Glyph>
    <circle cx="10" cy="10" r="7" />
    <path d="m13.2 6.8-1.9 4.5-4.5 1.9 1.9-4.5 4.5-1.9Z" />
  </Glyph>
)

const BlendGlyph = () => (
  <Glyph>
    <circle cx="7.4" cy="10" r="4.4" />
    <circle cx="12.6" cy="10" r="4.4" />
  </Glyph>
)

const GLYPHS: Record<WorkspaceIcon, () => React.JSX.Element> = {
  person: PersonGlyph,
  team: TeamGlyph,
  briefcase: BriefcaseGlyph,
  home: HomeGlyph,
  book: BookGlyph,
  spark: SparkGlyph,
  folder: FolderGlyph,
  compass: CompassGlyph,
}

type WorkspaceBadgeProps = {
  icon: WorkspaceIcon | 'all'
  color: WorkspaceColor | 'neutral'
  size?: 'trigger' | 'option' | 'glyph'
  animateKey?: string
  artwork?: WorkspaceArtwork | null
}

export default function WorkspaceBadge({
  icon,
  color,
  size = 'trigger',
  animateKey,
  artwork = null,
}: WorkspaceBadgeProps) {
  const dimension = size === 'trigger' ? 'h-[30px] w-[30px] text-[18px]' : 'h-7 w-7 text-[16px]'
  const shape = size === 'glyph'
    ? 'workspace-header-glyph h-5 w-5 text-[15px]'
    : `${dimension} rounded-full border border-[var(--ws-ring)] bg-[var(--ws-bg)]`
  const IconGlyph = icon === 'all' ? BlendGlyph : GLYPHS[icon]
  return (
    <span
      aria-hidden="true"
      data-tone={color}
      data-icon={icon}
      data-artwork={artwork ?? undefined}
      className={`workspace-tone workspace-badge grid shrink-0 place-items-center text-[var(--ws-ink)] ${shape}`}
    >
      <span key={animateKey} className={`grid place-items-center ${animateKey ? 'workspace-badge-enter' : ''}`}>
        <IconGlyph />
      </span>
    </span>
  )
}

type WorkspaceTagProps = {
  icon: WorkspaceIcon | 'all'
  color: WorkspaceColor | 'neutral'
  name: string
  onClick?: () => void
  label?: string
}

export const WorkspaceTag = ({ icon, color, name, onClick, label }: WorkspaceTagProps) => {
  const accessibleLabel = label ?? name
  return (
    <button
      type="button"
      data-tone={color}
      className="workspace-tone relative inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-full border border-[var(--ws-ring)] bg-[var(--ws-bg)] px-2.5 text-xs font-medium text-[var(--ws-ink)] transition after:absolute after:-inset-x-1 after:-inset-y-[9px] after:content-[''] hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ws-ink)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--theme-surface)]"
      aria-label={accessibleLabel}
      title={accessibleLabel}
      onClick={onClick}
    >
      <WorkspaceBadge icon={icon} color={color} size="glyph" />
      <span className="truncate">{name}</span>
    </button>
  )
}
