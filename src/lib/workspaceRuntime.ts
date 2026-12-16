import { create } from 'zustand'
import * as legacyDatabase from './db'
import * as legacyDays from './dayRepository'
import * as legacyEditor from './pendingEditorSaves'
import * as legacyImportExport from './importExport'
import * as legacySettings from './settingsRepository'
import * as legacyDailyState from './dailySyncState'
import type { createDailySyncState } from './dailySyncState'
import { disposeWorkspaceProviders, getWorkspaceProviders } from './workspaceProviders'
import { getWorkspaceSyncStorage } from './workspaceSyncStorage'
import {
  disposeWorkspaceDatabaseRuntime,
  setWorkspacePersistenceGuard,
  setWorkspaceRegistrationCheck,
  WorkspaceDisposedError,
  type DatabaseRuntime,
} from './db'
import type { createDayRepository } from './dayRepository'
import type { createSettingsRepository } from './settingsRepository'
import type { createPendingEditorSaves } from './pendingEditorSaves'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'
import type { SyncProviderId } from './syncState'
import { SYNC_PROVIDER_LABELS } from './syncState'
import {
  createCustomWorkspace,
  hasWorkspaceRegistryMarkerStorage,
  loadWorkspaceRegistry,
  readWorkspaceRegistryMarker,
  removeCustomWorkspaceFromRegistry,
  reorderCustomWorkspaces,
  subscribeWorkspaceRegistryChanges,
  updateCustomWorkspace,
  type WorkspaceColor,
  type WorkspaceIcon,
  type WorkspaceRecord,
  type WorkspaceRegistry,
} from './workspaceRegistry'
import { DEFAULT_GOOGLE_DRIVE_FILE_NAME, DEFAULT_GOOGLE_DRIVE_FOLDER_NAME } from './googleDriveState'
import { DEFAULT_DROPBOX_PATH } from './dropbox'
import { BLOCKED_RECHECK_MS } from './oneDriveFolder'
import { knownAncestors } from './oneDriveState'
import { DEFAULT_ONEDRIVE_PATH } from './oneDriveGraph'
import { runWorkspaceLeaveHooks } from './workspaceLeaveHooks'
import { setWorkspaceSyncGate, type GateCandidate } from './workspaceSyncGate'
import { emitWorkspaceSyncCompleted } from './workspaceEvents'
import {
  cancelWorkspaceSyncOperations,
  clearWorkspaceDeleting,
  isWorkspaceDeleting,
  markWorkspaceDeleted,
  markWorkspacesLive,
} from './workspaceLifecycle'

export { registerWorkspaceLeaveHook } from './workspaceLeaveHooks'
export { getWorkspaceProviders } from './workspaceProviders'

// A workspace ID or the read-only merged view. `'all'` exists only while there
// are at least two workspaces.
export type WorkspaceView = string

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
  database: legacyDatabase as unknown as DatabaseRuntime,
  days: legacyDays as unknown as ReturnType<typeof createDayRepository>,
  settings: legacySettings as unknown as ReturnType<typeof createSettingsRepository>,
  editor: legacyEditor as unknown as ReturnType<typeof createPendingEditorSaves>,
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

// Appearance and assistant settings are app-wide, stored in a stable host
// workspace so they never change with the Timeline or workspace reordering.
export const appSettingsHostId = (registry?: WorkspaceRegistry | null) => {
  const current = registry === undefined ? useWorkspaceStore.getState().registry : registry
  return current?.settingsHostId ?? current?.workspaces[0]?.id ?? LEGACY_WORKSPACE_ID
}

export const getAppSettingsStorage = () => getWorkspaceStorage(appSettingsHostId()).settings

// Provider and sync bindings stay with their own workspace; everything else
// (appearance, assistant, setup reminders) follows the app-settings host.
const SYNC_SETTING_PREFIXES = [
  'sync.',
  'dropbox.',
  'google_drive.',
  'google-drive.',
  'daily_sync.',
  'daily-sync.',
  'onedrive.',
] as const

export const isAppWideSetting = (key: string) =>
  !SYNC_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))

const copyAppWideSettings = async (fromId: string, toId: string) => {
  if (fromId === toId) return
  const source = getWorkspaceStorage(fromId).settings
  const target = getWorkspaceStorage(toId).settings
  const entries = (await source.listSettings()).filter(([key]) => isAppWideSetting(key))
  await target.setSettings(entries)
}

const reloadSettingsStore = async () => {
  try {
    const { useSettingsStore } = await import('../store/useSettingsStore')
    await useSettingsStore.getState().loadSettings()
  } catch (error) {
    console.error('[Workspaces] settings reload failed', { error })
  }
}

const VIEW_STORAGE_KEY = 'rivolo.workspace.view'
// The writable notebook behind All, so a reload keeps Settings on it.
const ACTIVE_STORAGE_KEY = 'rivolo.workspace.activeId'

const readTabView = (): string | null => {
  try {
    return window.sessionStorage.getItem(VIEW_STORAGE_KEY)
  } catch {
    return null
  }
}

const readTabActive = (): string | null => {
  try {
    return window.sessionStorage.getItem(ACTIVE_STORAGE_KEY)
  } catch {
    return null
  }
}

const writeTabView = (view: WorkspaceView, activeId: string) => {
  try {
    window.sessionStorage.setItem(VIEW_STORAGE_KEY, view)
    window.sessionStorage.setItem(ACTIVE_STORAGE_KEY, activeId)
  } catch {
    // The view still changes for this page.
  }
}

export type WorkspaceStatus = 'loading' | 'ready' | 'error'

export type CreateWorkspaceInput = {
  name: string
  color?: WorkspaceColor
  icon?: WorkspaceIcon
}

export type UpdateWorkspacePatch = {
  name?: string
  color?: WorkspaceColor
  icon?: WorkspaceIcon
}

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
  selectView: (view: WorkspaceView) => Promise<boolean>
  createWorkspace: (input: CreateWorkspaceInput) => Promise<WorkspaceRecord>
  updateWorkspace: (id: string, patch: UpdateWorkspacePatch) => Promise<WorkspaceRecord>
  reorderWorkspaces: (orderedIds: string[]) => Promise<void>
  deleteWorkspace: (id: string) => Promise<void>
}

let initializing: Promise<void> | null = null

const findWorkspace = (registry: WorkspaceRegistry | null, id: string) =>
  registry?.workspaces.find((workspace) => workspace.id === id) ?? null

const requireReady = (state: Pick<WorkspaceState, 'status' | 'registry'>): WorkspaceRegistry => {
  if (state.status !== 'ready' || !state.registry) {
    throw new Error('Your workspaces are not open yet.')
  }
  return state.registry
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  const applyRegistry = (registry: WorkspaceRegistry, preferredView?: WorkspaceView, preferredActive?: string) => {
    markWorkspacesLive(registry.workspaces.map((workspace) => workspace.id))
    const ids = new Set(registry.workspaces.map((workspace) => workspace.id))
    const tabView = preferredView ?? readTabView()
    const tabActive = preferredActive ?? readTabActive()
    const canShowAll = registry.workspaces.length >= 2

    let view: WorkspaceView
    if (tabView === 'all' && canShowAll) view = 'all'
    else if (tabView && ids.has(tabView)) view = tabView
    else view = registry.workspaces[0].id

    let activeId: string
    if (view !== 'all') activeId = view
    else if (tabActive && ids.has(tabActive)) activeId = tabActive
    else activeId = registry.workspaces[0].id

    writeTabView(view, activeId)
    set({ status: 'ready', registry, view, activeId, switching: false, error: null })
  }

  return {
    status: 'loading',
    registry: null,
    view: LEGACY_WORKSPACE_ID,
    activeId: LEGACY_WORKSPACE_ID,
    switching: false,
    error: null,

    initialize: () => {
      if (get().status !== 'loading') return Promise.resolve()
      initializing ??= (async () => {
        try {
          ensureRegistryCrossTabSync()
          // On a fresh or existing single-notebook installation this returns a
          // virtual record without writing to IndexedDB.
          const registry = await loadWorkspaceRegistry()
          applyRegistry(registry)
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

    selectView: async (view) => {
      const { registry, view: current, activeId, switching, status } = get()
      if (status !== 'ready' || !registry || switching) return false
      const valid = view === 'all'
        ? registry.workspaces.length >= 2
        : registry.workspaces.some((workspace) => workspace.id === view)
      if (!valid) return false
      if (view === current) return true
      const nextId = view === 'all' ? activeId : view
      if (!registry.workspaces.some((workspace) => workspace.id === nextId)) return false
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
      writeTabView(view, nextId)
      set({ view, activeId: nextId, switching: false })
      return true
    },

    createWorkspace: async (input) => {
      const before = requireReady(get())
      const known = new Set(before.workspaces.map((workspace) => workspace.id))
      const registry = await createCustomWorkspace(input)
      const created = registry.workspaces.find((workspace) => !known.has(workspace.id)) ??
        registry.workspaces[registry.workspaces.length - 1]
      if (!created) throw new Error('Could not create the workspace.')
      set({ registry })
      return created
    },

    updateWorkspace: async (id, patch) => {
      requireReady(get())
      const registry = await updateCustomWorkspace(id, patch)
      const updated = findWorkspace(registry, id)
      if (!updated) throw new Error('Workspace not found.')
      set({ registry })
      return updated
    },

    reorderWorkspaces: async (orderedIds) => {
      // Reordering never moves app-wide settings: settingsHostId stays fixed.
      requireReady(get())
      const registry = await reorderCustomWorkspaces(orderedIds)
      set({ registry })
    },

    deleteWorkspace: async (id) => {
      requireReady(get())
      // Cross-tab changes land before this destructive operation.
      await refreshWorkspaceRegistry()
      const current = get()
      const registry = requireReady(current)
      const { activeId, view } = current
      if (!findWorkspace(registry, id)) throw new Error('Workspace not found.')
      if (registry.workspaces.length <= 1) throw new Error('You need at least one workspace.')
      if (current.switching) throw new Error('Wait for the workspace switch to finish.')

      const wasActive = activeId === id
      const wasShown = view === id || view === 'all' || wasActive
      const wasAppSettingsHost = appSettingsHostId(registry) === id
      const survivor = registry.workspaces.find((workspace) => workspace.id !== id)
      if (!survivor) throw new Error('You need at least one workspace.')

      try {
        // Stop delayed and in-flight sync before anything is deleted.
        await cancelWorkspaceSyncOperations(id)
        if (wasActive) await runWorkspaceLeaveHooks(id)

        const opened = openedStorages.get(id)
        if (opened) {
          try {
            await opened.database.flushDatabaseSave()
          } catch (error) {
            console.error('[Workspaces] flush before delete failed', { workspaceId: id, error })
          }
        }

        // Disconnect this notebook's own provider bindings. A shared Google
        // account keeps its grant while another workspace still uses it.
        try {
          const providers = getWorkspaceProviders(id)
          const [dropboxState, googleDriveState, oneDriveState, activeProvider] = await Promise.all([
            providers.dropboxState.getDropboxState(),
            providers.googleDriveState.getGoogleDriveState(),
            providers.oneDriveState.getOneDriveState(),
            providers.sync.getActiveProviderId(),
          ])
          if (dropboxState.connected || activeProvider === 'dropbox') {
            await providers.sync.disconnectProvider('dropbox')
          }
          if (oneDriveState.connected || activeProvider === 'onedrive') {
            await providers.sync.disconnectProvider('onedrive')
          }
          if (googleDriveState.connected || activeProvider === 'google-drive') {
            const keepGrant = await isProviderAccountSharedWithOtherWorkspace(id, 'google-drive')
            await providers.sync.disconnectProvider('google-drive', { keepGrant })
          }
        } catch (error) {
          console.error('[Workspaces] provider disconnect before delete failed', { workspaceId: id, error })
        }

        const applyRemoved = (remaining: WorkspaceRegistry) => {
          const remainingIds = new Set(remaining.workspaces.map((workspace) => workspace.id))
          let nextView = view
          if (nextView === id || (!remainingIds.has(nextView) && nextView !== 'all')) {
            nextView = remaining.workspaces[0].id
          }
          if (nextView === 'all' && remaining.workspaces.length < 2) {
            nextView = remaining.workspaces[0].id
          }
          let nextActive = activeId
          if (nextActive === id || !remainingIds.has(nextActive)) {
            nextActive = nextView !== 'all' ? nextView : remaining.workspaces[0].id
          }
          if (nextView !== 'all') nextActive = nextView
          writeTabView(nextView, nextActive)
          set({ registry: remaining, view: nextView, activeId: nextActive, switching: false, error: null })
        }

        if (wasAppSettingsHost) {
          const { runExclusiveSettingsOperation } = await import('../store/useSettingsStore')
          await runExclusiveSettingsOperation(async () => {
            const oldStorage = getWorkspaceStorage(id)
            await oldStorage.database.flushDatabaseSave()
            await copyAppWideSettings(id, survivor.id)
            const remaining = await removeCustomWorkspaceFromRegistry(id, {
              settingsHostId: survivor.id,
            })
            // Repoint the store before releasing the settings queue so the next
            // queued operation reads and writes the surviving host.
            applyRemoved(remaining)
          })
        } else {
          const remaining = await removeCustomWorkspaceFromRegistry(id)
          applyRemoved(remaining)
        }
      } catch (error) {
        clearWorkspaceDeleting(id)
        throw error
      }

      // Registry removal happened first: mark deleted so the disposed runtime
      // can no longer persist or reopen snapshots, journals or backups.
      markWorkspaceDeleted(id)
      openedStorages.delete(id)
      try {
        await disposeWorkspaceProviders(id)
      } catch (error) {
        console.error('[Workspaces] cleanup after delete failed', { workspaceId: id, error })
      }

      if (wasShown) emitWorkspaceSyncCompleted(id)
      if (wasAppSettingsHost) await reloadSettingsStore()
    },
  }
})

const sameRegistry = (left: WorkspaceRegistry | null, right: WorkspaceRegistry) =>
  Boolean(
    left &&
    left.revision === right.revision &&
    left.settingsHostId === right.settingsHostId &&
    left.workspaces.length === right.workspaces.length &&
    left.workspaces.every((workspace, index) => workspace.id === right.workspaces[index]?.id),
  )

const disposeRemovedWorkspace = (id: string) => {
  openedStorages.delete(id)
  void cancelWorkspaceSyncOperations(id)
    .catch(() => undefined)
  void disposeWorkspaceProviders(id).catch((error) => {
    console.error('[Workspaces] cross-tab cleanup failed', { workspaceId: id, error })
  })
}

const adoptRefreshedRegistry = (registry: WorkspaceRegistry) => {
  const state = useWorkspaceStore.getState()
  if (state.status !== 'ready') return
  if (state.registry && registry.revision < state.registry.revision) return
  if (sameRegistry(state.registry, registry)) return
  markWorkspacesLive(registry.workspaces.map((workspace) => workspace.id))
  const nextIds = new Set(registry.workspaces.map((workspace) => workspace.id))
  if (state.registry) {
    for (const workspace of state.registry.workspaces) {
      if (!nextIds.has(workspace.id)) disposeRemovedWorkspace(workspace.id)
    }
  }
  let view = state.view
  if (view !== 'all' && !nextIds.has(view)) view = registry.workspaces[0].id
  if (view === 'all' && registry.workspaces.length < 2) view = registry.workspaces[0].id
  let activeId = nextIds.has(state.activeId) ? state.activeId : registry.workspaces[0].id
  if (view !== 'all') activeId = view
  writeTabView(view, activeId)
  useWorkspaceStore.setState({ registry, view, activeId })
}

let registryRefresh: Promise<WorkspaceRegistry> | null = null
let registrySyncStarted = false

const ensureRegistryCrossTabSync = () => {
  if (registrySyncStarted) return
  registrySyncStarted = true
  subscribeWorkspaceRegistryChanges((registry) => adoptRefreshedRegistry(registry))
}

// Reloads the idempotent registry from storage when another tab changed it.
export const refreshWorkspaceRegistry = async (): Promise<WorkspaceRegistry> => {
  const state = useWorkspaceStore.getState()
  if (state.status !== 'ready' || !state.registry) {
    return state.registry ?? await loadWorkspaceRegistry()
  }
  const marker = readWorkspaceRegistryMarker()
  if (
    marker === state.registry.revision ||
    (marker === null && state.registry.revision === 0 && hasWorkspaceRegistryMarkerStorage())
  ) {
    return state.registry
  }
  registryRefresh ??= loadWorkspaceRegistry()
    .then((registry) => {
      adoptRefreshedRegistry(registry)
      return registry
    })
    .finally(() => { registryRefresh = null })
  return registryRefresh
}

setWorkspaceRegistrationCheck((workspaceId) => {
  const state = useWorkspaceStore.getState()
  if (state.status !== 'ready' || !state.registry) return false
  return Boolean(findWorkspace(state.registry, workspaceId))
})

setWorkspacePersistenceGuard(async (workspaceId) => {
  const state = useWorkspaceStore.getState()
  if (state.status !== 'ready') return
  await refreshWorkspaceRegistry()
  const latest = useWorkspaceStore.getState()
  if (latest.status === 'ready' && !findWorkspace(latest.registry, workspaceId)) {
    disposeWorkspaceDatabaseRuntime(workspaceId)
    throw new WorkspaceDisposedError(workspaceId)
  }
})

export const getActiveWorkspaceId = () => useWorkspaceStore.getState().activeId
export const getActiveWorkspaceStorage = () => getWorkspaceStorage(getActiveWorkspaceId())
export const getActiveWorkspaceProviders = () => getWorkspaceProviders(getActiveWorkspaceId())
export const isActiveWorkspace = (workspaceId: string) => getActiveWorkspaceId() === workspaceId

export function workspaceById(registry: WorkspaceRegistry | null | undefined, id: string): WorkspaceRecord | null
export function workspaceById(id: string, registry?: WorkspaceRegistry | null): WorkspaceRecord | null
export function workspaceById(
  first: WorkspaceRegistry | string | null | undefined,
  second?: string | WorkspaceRegistry | null,
) {
  const registry = typeof first === 'string'
    ? (typeof second === 'string' ? useWorkspaceStore.getState().registry : second ?? useWorkspaceStore.getState().registry)
    : first ?? useWorkspaceStore.getState().registry
  const id = typeof first === 'string' ? first : second as string
  return findWorkspace(registry ?? null, id)
}

export function workspaceByKey(registry: WorkspaceRegistry | null | undefined, key: string): WorkspaceRecord | null
export function workspaceByKey(key: string, registry?: WorkspaceRegistry | null): WorkspaceRecord | null
export function workspaceByKey(
  first: WorkspaceRegistry | string | null | undefined,
  second?: string | WorkspaceRegistry | null,
) {
  const registry = typeof first === 'string'
    ? (typeof second === 'string' ? useWorkspaceStore.getState().registry : second ?? useWorkspaceStore.getState().registry)
    : first ?? useWorkspaceStore.getState().registry
  const key = typeof first === 'string' ? first : second as string
  return registry?.workspaces.find((workspace) => workspace.key === key) ?? null
}

export const activeWorkspaceRecord = (registry: WorkspaceRegistry | null = useWorkspaceStore.getState().registry) =>
  findWorkspace(registry, useWorkspaceStore.getState().activeId)

export const otherWorkspace = (
  workspaceId: string,
  registry: WorkspaceRegistry | null = useWorkspaceStore.getState().registry,
) => registry?.workspaces.find((workspace) => workspace.id !== workspaceId) ?? null

// An OAuth callback completes into the notebook that started it, and shows it.
export const openWorkspaceForCallback = async (workspaceId: string) => {
  const store = useWorkspaceStore.getState()
  await store.initialize()
  const { registry, status } = useWorkspaceStore.getState()
  if (status === 'ready' && findWorkspace(registry, workspaceId) && !isActiveWorkspace(workspaceId)) {
    await store.selectView(workspaceId)
  }
}

// A sign-in started from Settings completes into its notebook and returns to
// that notebook's Settings. The Timeline keeps showing what it showed.
export const settingsPathForCallback = async (workspaceId: string) => {
  await useWorkspaceStore.getState().initialize()
  const { registry, status } = useWorkspaceStore.getState()
  const workspace = status === 'ready' ? findWorkspace(registry, workspaceId) : null
  return workspace
    ? `/settings?tab=workspaces&workspace=${encodeURIComponent(workspace.key)}#settings-sync`
    : '/settings?tab=workspaces#settings-sync'
}

// Provider sign-ins are stored per workspace slot; disconnecting a notebook
// revokes a Google grant only when no other workspace uses the same account.
export const isProviderAccountSharedWithOtherWorkspace = async (workspaceId: string, provider: SyncProviderId) => {
  await refreshWorkspaceRegistry()
  const own = await readNotebookIdentity(workspaceId, provider)
  if (!own.account) return true
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    const theirs = await readNotebookIdentity(otherId, provider)
    if (theirs.connected && (!theirs.account || theirs.account === own.account)) return true
  }
  return false
}

export type NotebookCandidate = GateCandidate
type NotebookIdentity = NotebookCandidate & {
  path: string | null
  alsoPaths?: string[]
  account: string | null
  connected: boolean
}

const normalizePath = (path: string | null | undefined) =>
  path ? path.trim().replace(/\/+$/, '').toLowerCase() || '/' : null

const readNotebookIdentity = async (workspaceId: string, provider: SyncProviderId): Promise<NotebookIdentity> => {
  const providers = getWorkspaceProviders(workspaceId)
  if (provider === 'dropbox') {
    // An empty path syncs the default file once the first pull resolves it.
    const state = await providers.dropboxState.getDropboxState()
    return {
      ...dropboxNotebookPaths(state.filePath?.trim() || DEFAULT_DROPBOX_PATH),
      ids: [],
      ancestors: [],
      account: state.accountId,
      connected: state.connected,
    }
  }
  if (provider === 'onedrive') {
    const state = await providers.oneDriveState.getOneDriveState()
    return {
      ids: state.folderId ? [state.folderId] : [],
      ancestors: knownAncestors(state, state.folderId),
      path: oneDriveNotebookPath(state.filePath),
      account: state.accountId,
      connected: state.connected,
    }
  }
  // Every Google notebook lives in the shared Rivolo folder, and its daily
  // folder is chosen there by file name. Two files with one name collide even
  // with different IDs, and a daily folder ID is the notebook's channel.
  const state = await providers.googleDriveState.getGoogleDriveState()
  const fileName = state.fileName.trim() || DEFAULT_GOOGLE_DRIVE_FILE_NAME
  const status = await providers.sync.getActiveProviderStatus()
  const dailyFolderId = status.daily ? status.notebookChannel ?? null : null
  return {
    ids: [state.fileId, dailyFolderId].filter((id): id is string => Boolean(id)),
    ancestors: [],
    path: googleNotebookPath(fileName),
    account: state.accountId,
    connected: state.connected,
  }
}

// A Dropbox notebook is its Markdown file and, once upgraded, the daily
// folder Rivolo creates beside it (`inbox.md` → `inbox.rivolo-daily`).
const dropboxNotebookPaths = (filePath: string) => {
  const path = normalizePath(filePath)
  return { path, alsoPaths: path?.endsWith('.md') ? [`${path.slice(0, -3)}.rivolo-daily`] : [] }
}

const googleNotebookPath = (fileName: string) =>
  normalizePath(`/${DEFAULT_GOOGLE_DRIVE_FOLDER_NAME}/${fileName.trim() || DEFAULT_GOOGLE_DRIVE_FILE_NAME}`)

// A sharing link or a canonical address names a folder only by exact text. Its
// verified ID and ancestors decide everything else.
const oneDriveNotebookPath = (target: string | null) => {
  const path = target?.trim() || DEFAULT_ONEDRIVE_PATH
  return path.startsWith('/') && !path.startsWith('/drives/') ? normalizePath(path) : path
}

// Identical notebooks and nested folders in the same account would let one
// workspace's sync overwrite the other's notes.
const pathsOverlap = (left: string, right: string, sameAccount: boolean) => {
  if (!left.startsWith('/') || !right.startsWith('/')) return left === right && sameAccount
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left]
  return longer === shorter || longer.startsWith(`${shorter}/`)
}

// OneDrive can spell one personal drive's ID in upper or lower case,
// depending on how the folder was reached.
const shareId = (left: string[], right: string[]) => {
  const ids = new Set(left.map((id) => id.toLowerCase()))
  return right.some((id) => ids.has(id.toLowerCase()))
}

const overlaps = (left: NotebookIdentity, right: NotebookIdentity) => {
  if (shareId(left.ids, [...right.ids, ...right.ancestors]) || shareId(right.ids, left.ancestors)) return true
  // Drive-relative paths in two different accounts can name different folders.
  if (left.account && right.account && left.account !== right.account) return false
  const sameAccount = left.account === right.account
  const leftPaths = [left.path, ...left.alsoPaths ?? []].filter((path): path is string => Boolean(path))
  const rightPaths = [right.path, ...right.alsoPaths ?? []].filter((path): path is string => Boolean(path))
  return leftPaths.some((one) => rightPaths.some((other) => pathsOverlap(one, other, sameAccount)))
}

const currentRegistry = async () => await refreshWorkspaceRegistry()

const otherWorkspaceIds = async (workspaceId: string) => {
  const registry = await currentRegistry()
  return registry.workspaces
    .map((workspace) => workspace.id)
    .filter((id) => id !== workspaceId)
}

const workspaceName = (workspaceId: string) => {
  const registry = useWorkspaceStore.getState().registry
  return findWorkspace(registry, workspaceId)?.name ?? 'Another workspace'
}

const providerTargetLabel = (provider: SyncProviderId) =>
  provider === 'google-drive' ? 'Google Drive notebook' : `${SYNC_PROVIDER_LABELS[provider]} ${provider === 'dropbox' ? 'location' : 'folder'}`

const conflictMessage = (otherId: string, provider: SyncProviderId) =>
  `${workspaceName(otherId)} already syncs with this ${providerTargetLabel(provider)}. Choose a separate ${provider === 'google-drive' ? 'file name' : 'folder'} for each workspace.`

// Checks a target typed for the shown workspace against every other workspace.
// The workspace's own account applies: the same path in another account is
// another notebook.
export const findNotebookTargetConflict = async (
  provider: SyncProviderId,
  target: string,
  workspaceId = getActiveWorkspaceId(),
) => {
  const { account } = await readNotebookIdentity(workspaceId, provider)
  const candidate: NotebookIdentity = provider === 'google-drive'
    ? { ids: [], ancestors: [], path: googleNotebookPath(target), account, connected: true }
    : provider === 'onedrive'
      ? { ids: [], ancestors: [], path: oneDriveNotebookPath(target), account, connected: true }
      : { ...dropboxNotebookPaths(target), ids: [], ancestors: [], account, connected: true }
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    if ((await getWorkspaceProviders(otherId).sync.getActiveProviderId()) !== provider) continue
    if (overlaps(candidate, await readNotebookIdentity(otherId, provider))) {
      return conflictMessage(otherId, provider)
    }
  }
  return null
}

// Sync refuses to run while two workspaces resolve to the same notebook.
// `candidate` is a folder about to be used, before it is stored.
export const assertDistinctNotebook = async (workspaceId: string, candidate?: NotebookCandidate) => {
  try {
    await checkDistinctNotebook(workspaceId, candidate)
  } catch (error) {
    // A stored overlap may be out of date: the OneDrive folder may have been
    // moved out since. Without this the sync that would notice never starts.
    const { sync, oneDriveFolder } = getWorkspaceProviders(workspaceId)
    if (candidate || await sync.getActiveProviderId() !== 'onedrive') throw error
    try { await oneDriveFolder.recheckOneDriveFolder(BLOCKED_RECHECK_MS) } catch { throw error }
    await checkDistinctNotebook(workspaceId)
  }
}

const checkDistinctNotebook = async (workspaceId: string, candidate?: NotebookCandidate) => {
  const provider = await getWorkspaceProviders(workspaceId).sync.getActiveProviderId()
  if (!provider) return
  const stored = await readNotebookIdentity(workspaceId, provider)
  const own = candidate ? { ...stored, ...candidate } : stored
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    if ((await getWorkspaceProviders(otherId).sync.getActiveProviderId()) !== provider) continue
    const theirs = await readNotebookIdentity(otherId, provider)
    if (overlaps(own, theirs)) throw new Error(conflictMessage(otherId, provider))
  }
}

// Every sync run and live-update subscription checks that its workspaces are
// open and that its notebook is its own.
export const assertWorkspaceCanSync = async (
  workspaceId: string,
  relayProvider?: SyncProviderId,
  candidate?: NotebookCandidate,
) => {
  const status = useWorkspaceStore.getState().status
  if (status === 'loading' || status === 'error') {
    throw new Error('Your workspaces are not open yet, so sync is paused.')
  }
  await refreshWorkspaceRegistry()
  const latest = useWorkspaceStore.getState()
  if (latest.status === 'loading' || latest.status === 'error') {
    throw new Error('Your workspaces are not open yet, so sync is paused.')
  }
  if (isWorkspaceDeleting(workspaceId) || !findWorkspace(latest.registry, workspaceId)) {
    throw new Error('This workspace was removed. Sync is paused.')
  }
  const provider = await getWorkspaceProviders(workspaceId).sync.getActiveProviderId()
  if (relayProvider && relayProvider !== provider) {
    throw new Error(`This notebook no longer syncs with ${SYNC_PROVIDER_LABELS[relayProvider]}.`)
  }
  if (!provider) return
  await assertDistinctNotebook(workspaceId, candidate)
}
setWorkspaceSyncGate(assertWorkspaceCanSync)

// The empty-state hero stays free of workspace chrome only on a true first
// run. Once another notebook has notes or sync, the badge stays so an empty
// workspace is never a dead end.
export const otherWorkspaceHasContent = async (workspaceId: string) => {
  const { registry } = useWorkspaceStore.getState()
  if (!registry) return false
  for (const workspace of registry.workspaces) {
    if (workspace.id === workspaceId) continue
    const [days, provider] = await Promise.all([
      getWorkspaceStorage(workspace.id).days.listDays(1),
      getWorkspaceProviders(workspace.id).sync.getActiveProviderId(),
    ])
    if (days.length > 0 || provider) return true
  }
  return false
}
