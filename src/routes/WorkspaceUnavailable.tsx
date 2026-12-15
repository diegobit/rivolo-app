import { useWorkspaceStore } from '../lib/workspaceRuntime'
import { buttonPrimary } from '../lib/ui'

// Without a verified workspace mapping no editor opens, so notes cannot land
// in the wrong notebook.
export default function WorkspaceUnavailable() {
  const error = useWorkspaceStore((state) => state.error)
  const retry = useWorkspaceStore((state) => state.retry)
  return (
    <section className="mx-3 flex min-h-[46vh] flex-col items-center justify-center gap-3 text-center sm:mx-0" role="alert">
      <p className="text-base font-semibold text-[var(--theme-text)]">Your workspaces could not be opened</p>
      <p className="max-w-md text-sm text-[var(--theme-text-muted)]">
        Your notes are still on this device. {error ? `${error} ` : ''}Try again, or reload the page.
      </p>
      <button type="button" className={buttonPrimary} onClick={() => void retry()}>Try again</button>
    </section>
  )
}
