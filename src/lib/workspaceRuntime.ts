import { create } from 'zustand'
import * as legacyDatabase from './db'
import * as legacyDays from './dayRepository'
import * as legacyEditor from './pendingEditorSaves'
import * as legacyImportExport from './importExport'
import * as legacySettings from './settingsRepository'
import * as legacyDailyState from './dailySyncState'
import type { createDailySyncState } from './dailySyncState'
import { getWorkspaceProviders } from './workspaceProviders'
import { LEGACY_WORKSPACE_ID, type DatabaseRuntime } from './db'
import type { createDayRepository } from './dayRepository'
import type { createSettingsRepository } from './settingsRepository'
import type { createPendingEditorSaves } from './pendingEditorSaves'
import { fixedWorkspacesEnabled } from './deploymentPolicy'
import type { SyncProviderId } from './syncState'
import {
  initializeWorkspaceRegistry,
  loadWorkspaceRegistry,
  workspaceIdForRole,
  type PersonalColor,
  type WorkspaceRegistry,
  type WorkspaceRole,
} from './workspaceRegistry'
import { getWorkspaceSyncStorage } from './workspaceSyncStorage'
import { runWorkspaceLeaveHooks } from './workspaceLeaveHooks'

export { registerWorkspaceLeaveHook } from './workspaceLeaveHooks'
export { getWorkspaceProviders } from './workspaceProviders'

export type WorkspaceView = WorkspaceRole | 'all'

export type WorkspaceStorage = {
  id: string
  database: DatabaseRuntime
  days: ReturnType<typeof createDayRepository>
  settings: ReturnType<typeof createSettingsRepository>
  editor: ReturnType<typeof createPendingEditorSaves>
  importer: {
    importMarkdownToDb: typeof legacyImportExport.importMarkdownToDb
    exportMarkdownFromDb: typeof legacyImportExport.exportMarkdownFromDb
  }
  backups: ReturnType<typeof legacyImportExport.createRollbackBackups>
  dailyState: ReturnType<typeof createDailySyncState>
}

// The legacy notebook reuses the module-level bindings, so a workspace switch
// never creates a second runtime for the same snapshot.
const legacyStorage: WorkspaceStorage = {
  id: LEGACY_WORKSPACE_ID,
  database: legacyDatabase,
  days: legacyDays,
  settings: legacySettings,
  editor: legacyEditor,
  importer: legacyImportExport,
  backups: legacyImportExport,
  dailyState: legacyDailyState,
}

const openedStorages = new Map<string, WorkspaceStorage>([[LEGACY_WORKSPACE_ID, legacyStorage]])

export const getWorkspaceStorage = (workspaceId: string): WorkspaceStorage => {
  const opened = openedStorages.get(workspaceId)
  if (opened) return opened
  const bound = getWorkspaceSyncStorage(workspaceId)
  const storage: WorkspaceStorage = {
    id: workspaceId,
    database: bound.database,
    days: bound.days,
    settings: bound.settings,
    editor: bound.editor,
    importer: bound.importer,
    backups: bound.backups,
    dailyState: bound.state,
  }
  openedStorages.set(workspaceId, storage)
  return storage
}

const VIEW_STORAGE_KEY = 'rivolo.workspace.view'
// The writable notebook behind All, so a reload keeps Settings on it.
const ROLE_STORAGE_KEY = 'rivolo.workspace.role'

const readTabView = (): WorkspaceView | null => {
  try {
    const value = window.sessionStorage.getItem(VIEW_STORAGE_KEY)
    return value === 'personal' || value === 'team' || value === 'all' ? value : null
  } catch {
    return null
  }
}

const readTabRole = (): WorkspaceRole | null => {
  try {
    const value = window.sessionStorage.getItem(ROLE_STORAGE_KEY)
    return value === 'personal' || value === 'team' ? value : null
  } catch {
    return null
  }
}

const writeTabView = (view: WorkspaceView, role: WorkspaceRole) => {
  try {
    window.sessionStorage.setItem(VIEW_STORAGE_KEY, view)
    window.sessionStorage.setItem(ROLE_STORAGE_KEY, role)
  } catch {
    // The view still changes for this page.
  }
}

export type WorkspaceStatus = 'disabled' | 'loading' | 'needs-role' | 'ready' | 'error'

type WorkspaceState = {
  status: WorkspaceStatus
  registry: WorkspaceRegistry | null
  view: WorkspaceView
  // The writable notebook behind the editor. All keeps the last one so sync and
  // settings stay attached to a notebook while the read-only view is open.
  activeId: string
  switching: boolean
  error: string | null
  initialize: () => Promise<void>
  retry: () => Promise<void>
  assignLegacyRole: (role: WorkspaceRole) => Promise<void>
  selectView: (view: WorkspaceView) => Promise<boolean>
}

const isLegacyNotebookBlank = async () => {
  const [days, syncState] = await Promise.all([
    legacyDays.listDays(1),
    legacySettings.getJsonSetting<{ activeProvider?: unknown }>('sync.state'),
  ])
  return days.length === 0 && !syncState?.activeProvider
}

let initializing: Promise<void> | null = null

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  const applyRegistry = (registry: WorkspaceRegistry) => {
    const view = readTabView() ?? 'personal'
    const role: WorkspaceRole = view === 'all' ? readTabRole() ?? 'personal' : view
    set({
      status: 'ready',
      registry,
      view,
      activeId: workspaceIdForRole(registry, role),
      error: null,
    })
  }

  return {
    status: fixedWorkspacesEnabled() ? 'loading' : 'disabled',
    registry: null,
    view: 'personal',
    activeId: LEGACY_WORKSPACE_ID,
    switching: false,
    error: null,

    initialize: () => {
      if (!fixedWorkspacesEnabled() || get().status !== 'loading') return Promise.resolve()
      initializing ??= (async () => {
        try {
          const saved = await loadWorkspaceRegistry()
          if (saved) {
            applyRegistry(saved)
            return
          }
          // A fresh or blank installation starts in Personal. A notebook that
          // already holds notes or a sync binding keeps working as it is
          // until its owner says which workspace it belongs to.
          if (await isLegacyNotebookBlank()) {
            applyRegistry(await initializeWorkspaceRegistry('personal'))
            return
          }
          set({ status: 'needs-role', activeId: LEGACY_WORKSPACE_ID })
        } catch (error) {
          console.error('[Workspaces] initialize failed', { error })
          set({
            status: 'error',
            activeId: LEGACY_WORKSPACE_ID,
            error: error instanceof Error ? error.message : 'Could not open your workspaces.',
          })
        } finally {
          initializing = null
        }
      })()
      return initializing
    },

    retry: async () => {
      if (get().status !== 'error') return
      set({ status: 'loading', error: null })
      await get().initialize()
    },

    assignLegacyRole: async (role) => {
      if (get().status !== 'needs-role') return
      const registry = await initializeWorkspaceRegistry(role)
      // The legacy notebook stays open. Its role decides which view shows it.
      const view: WorkspaceView = registry.legacyRole
      writeTabView(view, registry.legacyRole)
      set({ status: 'ready', registry, view, activeId: LEGACY_WORKSPACE_ID, error: null })
    },

    selectView: async (view) => {
      const { registry, view: current, activeId, switching, status } = get()
      if (status !== 'ready' || !registry || switching) return false
      if (view === current) return true
      const nextId = view === 'all' ? activeId : workspaceIdForRole(registry, view)
      set({ switching: true })
      try {
        // Leaving an editor, even for All on the same notebook, saves its
        // typed text first so the next view reads it.
        if (current !== 'all') {
          await runWorkspaceLeaveHooks(activeId)
          await getWorkspaceStorage(activeId).database.flushDatabaseSave()
        }
      } catch (error) {
        console.error('[Workspaces] switch blocked', { error })
        set({ switching: false })
        return false
      }
      writeTabView(view, workspaceRoleOf(registry, nextId) ?? 'personal')
      set({ view, activeId: nextId, switching: false })
      return true
    },
  }
})

export const getActiveWorkspaceId = () => useWorkspaceStore.getState().activeId
export const getActiveWorkspaceStorage = () => getWorkspaceStorage(getActiveWorkspaceId())
export const getActiveWorkspaceProviders = () => getWorkspaceProviders(getActiveWorkspaceId())
export const isActiveWorkspace = (workspaceId: string) => getActiveWorkspaceId() === workspaceId

export const workspaceRoleOf = (registry: WorkspaceRegistry | null, workspaceId: string): WorkspaceRole | null => {
  if (!registry) return null
  if (workspaceIdForRole(registry, 'personal') === workspaceId) return 'personal'
  if (workspaceIdForRole(registry, 'team') === workspaceId) return 'team'
  return null
}

export type { PersonalColor, WorkspaceRegistry, WorkspaceRole }

// An OAuth callback completes into the notebook that started it, and shows it.
export const openWorkspaceForCallback = async (workspaceId: string) => {
  const store = useWorkspaceStore.getState()
  await store.initialize()
  const { registry, status } = useWorkspaceStore.getState()
  const role = workspaceRoleOf(registry, workspaceId)
  if (status === 'ready' && role && !isActiveWorkspace(workspaceId)) await store.selectView(role)
}

// Provider sign-ins are shared by every workspace on this device. Disconnecting
// one notebook revokes the sign-in only when no other workspace uses it.
export const isProviderUsedByOtherWorkspace = async (workspaceId: string, provider: SyncProviderId) => {
  const { registry } = useWorkspaceStore.getState()
  if (!registry) return false
  const others = (['personal', 'team'] as const)
    .map((role) => workspaceIdForRole(registry, role))
    .filter((id) => id !== workspaceId)
  for (const id of others) {
    const providers = getWorkspaceProviders(id)
    const connected = provider === 'onedrive' ? (await providers.oneDriveState.getOneDriveState()).connected
      : provider === 'dropbox' ? (await providers.dropboxState.getDropboxState()).connected
        : (await providers.googleDriveState.getGoogleDriveState()).connected
    if (connected) return true
  }
  return false
}

// Provider credentials are shared by every workspace on this device until
// separate sign-ins ship. Record whose account the shared sign-in belongs to,
// and pause any notebook bound to a different account.
const connectionAccountKey = (provider: SyncProviderId) => `rivolo.connection-account.${provider}`
// A fresh sign-in whose account could not be read pauses every notebook on
// that provider until a sign-in confirms the account.
const UNVERIFIED_ACCOUNT = 'unverified'

const PROVIDER_LABELS: Record<SyncProviderId, string> = { onedrive: 'OneDrive', dropbox: 'Dropbox', 'google-drive': 'Google Drive' }

const readProviderAccount = async (workspaceId: string, provider: SyncProviderId) => {
  const providers = getWorkspaceProviders(workspaceId)
  if (provider === 'onedrive') return (await providers.oneDriveState.getOneDriveState()).accountId
  if (provider === 'dropbox') return (await providers.dropboxState.getDropboxState()).accountId
  return (await providers.googleDriveState.getGoogleDriveState()).accountId
}

export const recordProviderSignIn = (provider: SyncProviderId, verifiedAccountId: string | null) => {
  try {
    window.localStorage.setItem(connectionAccountKey(provider), verifiedAccountId ?? UNVERIFIED_ACCOUNT)
  } catch {
    // Without storage the account check below has nothing to compare.
  }
}

const assertProviderAccount = async (workspaceId: string, provider: SyncProviderId) => {
  // One notebook cannot be crossed with another; Rivolo keeps its behaviour.
  if (!fixedWorkspacesEnabled()) return
  let signedIn: string | null = null
  try {
    signedIn = window.localStorage.getItem(connectionAccountKey(provider))
  } catch {
    return
  }
  // Installations that have not signed in since this check shipped have no record.
  if (!signedIn) return
  const label = PROVIDER_LABELS[provider]
  const role = workspaceRoleOf(useWorkspaceStore.getState().registry, workspaceId)
  const name = role === 'team' ? 'Team' : role === 'personal' ? 'Personal' : 'this notebook'
  if (signedIn === UNVERIFIED_ACCOUNT) {
    throw new Error(`Rivolo could not confirm which ${label} account is signed in. Reconnect ${name} to keep syncing it.`)
  }
  const bound = await readProviderAccount(workspaceId, provider)
  if (bound && bound !== signedIn) {
    throw new Error(`${label} is now signed in with another account. Reconnect ${name} to keep syncing it.`)
  }
}

// Every sync run checks that its notebook is still reachable with the
// device's provider sign-in.
export const assertWorkspaceCanSync = async (workspaceId: string) => {
  const status = useWorkspaceStore.getState().status
  if (status === 'loading' || status === 'error') {
    throw new Error('Your workspaces are not open yet, so sync is paused.')
  }
  const provider = await getWorkspaceProviders(workspaceId).sync.getActiveProviderId()
  if (!provider) return
  await assertProviderAccount(workspaceId, provider)
}
