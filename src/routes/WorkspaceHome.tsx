import { useWorkspaceStore } from '../lib/workspaceRuntime'
import Timeline from './Timeline'
import AllWorkspacesTimeline from './timeline/AllWorkspacesTimeline'
import WorkspaceUnavailable from './WorkspaceUnavailable'

// Each writable notebook gets its own Timeline instance, so editors, undo
// history and queued saves never cross from one workspace to another.
export default function WorkspaceHome() {
  const status = useWorkspaceStore((state) => state.status)
  const view = useWorkspaceStore((state) => state.view)
  const activeId = useWorkspaceStore((state) => state.activeId)

  // Wait for the registry so a Team tab never flashes the Personal notebook.
  if (status === 'loading') return null
  if (status === 'error') return <WorkspaceUnavailable />
  if (status === 'ready' && view === 'all') return <AllWorkspacesTimeline />
  return <Timeline key={activeId} />
}
