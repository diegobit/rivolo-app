import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import AppShell from './components/AppShell'
import WorkspaceHome from './routes/WorkspaceHome.tsx'
import WorkspaceUnavailable from './routes/WorkspaceUnavailable.tsx'
import { useWorkspaceStore } from './lib/workspaceRuntime'

const OneDriveCallback = lazy(() => import('./routes/OneDriveCallback.tsx'))
const DropboxCallback = lazy(() => import('./routes/DropboxCallback.tsx'))
const Privacy = lazy(() => import('./routes/Privacy.tsx'))
const Settings = lazy(() => import('./routes/Settings.tsx'))

// Unsaved targets, backups and statuses in Settings belong to one notebook, so
// the page starts fresh for another one.
function WorkspaceSettings() {
  const status = useWorkspaceStore((state) => state.status)
  const activeId = useWorkspaceStore((state) => state.activeId)
  if (status === 'loading') return null
  if (status === 'error') return <WorkspaceUnavailable />
  return <Settings key={activeId} />
}

export default function App() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route path="/" element={<WorkspaceHome />} />
        <Route
          path="/settings"
          element={<Suspense fallback={null}><WorkspaceSettings /></Suspense>}
        />
        <Route
          path="/privacy"
          element={<Suspense fallback={null}><Privacy /></Suspense>}
        />
        <Route
          path="/auth/dropbox/callback"
          element={<Suspense fallback={null}><DropboxCallback /></Suspense>}
        />
        <Route path="/auth/onedrive/callback" element={<Suspense fallback={null}><OneDriveCallback /></Suspense>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
