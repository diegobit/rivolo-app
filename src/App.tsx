import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import AppShell from './components/AppShell'
import Timeline from './routes/Timeline.tsx'
import { useWorkspaceStore } from './lib/workspaceRuntime'

const DropboxCallback = lazy(() => import('./routes/DropboxCallback.tsx'))
const Privacy = lazy(() => import('./routes/Privacy.tsx'))
const Settings = lazy(() => import('./routes/Settings.tsx'))

// Each writable notebook gets its own Timeline instance, so editors, undo
// history and queued saves never cross from one workspace to another.
function WorkspaceTimeline() {
  const activeId = useWorkspaceStore((state) => state.activeId)
  return <Timeline key={activeId} />
}

export default function App() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route path="/" element={<WorkspaceTimeline />} />
        <Route
          path="/settings"
          element={<Suspense fallback={null}><Settings /></Suspense>}
        />
        <Route
          path="/privacy"
          element={<Suspense fallback={null}><Privacy /></Suspense>}
        />
        <Route
          path="/auth/dropbox/callback"
          element={<Suspense fallback={null}><DropboxCallback /></Suspense>}
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
