import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { registerSW } from 'virtual:pwa-register'
import './index.css'
import App from './App.tsx'
import { setWorkspaceLiveRelayHook } from './components/app-shell/useAutoSync'
import { installDebugLogsToggle } from './lib/debugLogs'
import { startWorkspaceRelays } from './store/workspaceRelays'

registerSW({ immediate: true })
installDebugLogsToggle()
startWorkspaceRelays(setWorkspaceLiveRelayHook)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
