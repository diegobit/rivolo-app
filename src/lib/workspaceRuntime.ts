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
  savePersonalColor,
  workspaceIdForRole,
  type PersonalColor,
  type WorkspaceRegistry,
  type WorkspaceRole,
} from './workspaceRegistry'
import { getWorkspaceSyncStorage } from './workspaceSyncStorage'
import { runWorkspaceLeaveHooks } from './workspaceLeaveHooks'
import { setWorkspaceSyncGate } from './workspaceSyncGate'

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
  updatePersonalColor: (color: PersonalColor) => Promise<void>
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

    updatePersonalColor: async (color) => {
      if (get().status !== 'ready') return
      const registry = await savePersonalColor(color)
      set({ registry })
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

type NotebookIdentity = { ids: string[]; path: string | null; account: string | null }

const normalizePath = (path: string | null | undefined) =>
  path ? path.trim().replace(/\/+$/, '').toLowerCase() || '/' : null

const readNotebookIdentity = async (workspaceId: string, provider: SyncProviderId): Promise<NotebookIdentity> => {
  const providers = getWorkspaceProviders(workspaceId)
  if (provider === 'onedrive') {
    const state = await providers.oneDriveState.getOneDriveState()
    return { ids: [state.folderId].filter((id): id is string => Boolean(id)), path: normalizePath(state.filePath), account: state.accountId }
  }
  if (provider === 'dropbox') {
    const state = await providers.dropboxState.getDropboxState()
    return { ids: [], path: normalizePath(state.filePath), account: state.accountId }
  }
  const state = await providers.googleDriveState.getGoogleDriveState()
  return { ids: [state.fileId, state.folderId].filter((id): id is string => Boolean(id)), path: null, account: state.accountId }
}

// Identical notebooks and nested folders in the same account would let one
// workspace's sync overwrite the other's notes.
const overlaps = (left: NotebookIdentity, right: NotebookIdentity) => {
  if (left.ids.some((id) => right.ids.includes(id))) return true
  if (!left.path || !right.path || !left.path.startsWith('/') || !right.path.startsWith('/')) {
    return Boolean(left.path && left.path === right.path && left.account === right.account)
  }
  if (left.account && right.account && left.account !== right.account) return false
  const [shorter, longer] = left.path.length <= right.path.length ? [left.path, right.path] : [right.path, left.path]
  return longer === shorter || longer.startsWith(`${shorter}/`)
}

// A tab still waiting for the role prompt has no registry in memory, but
// another tab may already have created one and its sibling workspace.
const currentRegistry = async () =>
  useWorkspaceStore.getState().registry ?? (fixedWorkspacesEnabled() ? await loadWorkspaceRegistry() : null)

const otherWorkspaceIds = async (workspaceId: string) => {
  const registry = await currentRegistry()
  if (!registry) return []
  return (['personal', 'team'] as const)
    .map((role) => workspaceIdForRole(registry, role))
    .filter((id) => id !== workspaceId)
}

const conflictMessage = (workspaceId: string, provider: SyncProviderId) => {
  const role = workspaceRoleOf(useWorkspaceStore.getState().registry, workspaceId)
  const other = role === 'team' ? 'Personal' : 'Team'
  return `${other} already syncs with this ${provider === 'onedrive' ? 'OneDrive folder' : provider === 'dropbox' ? 'Dropbox location' : 'Google Drive notebook'}. Choose a separate folder for each workspace.`
}

// Checks a target typed for the shown workspace against the other one.
export const findNotebookTargetConflict = async (provider: SyncProviderId, target: string) => {
  const workspaceId = getActiveWorkspaceId()
  const candidate: NotebookIdentity = {
    ids: target.startsWith('/drives/') ? [target] : [],
    path: normalizePath(target),
    account: null,
  }
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    if ((await getWorkspaceProviders(otherId).sync.getActiveProviderId()) !== provider) continue
    if (overlaps(candidate, await readNotebookIdentity(otherId, provider))) return conflictMessage(workspaceId, provider)
  }
  return null
}

// Sync refuses to run while both workspaces resolve to the same notebook.
export const assertDistinctNotebook = async (workspaceId: string) => {
  const provider = await getWorkspaceProviders(workspaceId).sync.getActiveProviderId()
  if (!provider) return
  const own = await readNotebookIdentity(workspaceId, provider)
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    if ((await getWorkspaceProviders(otherId).sync.getActiveProviderId()) !== provider) continue
    if (overlaps(own, await readNotebookIdentity(otherId, provider))) throw new Error(conflictMessage(workspaceId, provider))
  }
}

// A provider has one sign-in per device until separate sign-ins ship
// (milestone C). Two workspaces may share it only while both are bound to
// the verified account behind that sign-in; otherwise one notebook's
// requests could reach the other's account or files.
const PROVIDER_LABELS: Record<SyncProviderId, string> = { onedrive: 'OneDrive', dropbox: 'Dropbox', 'google-drive': 'Google Drive' }
const connectionKey = (provider: SyncProviderId) => `rivolo.connection-account.${provider}`
const UNVERIFIED_ACCOUNT = 'unverified'
// An abandoned redirect must not pause sync for ever.
const PENDING_SIGN_IN_MS = 10 * 60_000

type ConnectionRecord =
  | { state: 'verified'; account: string }
  | { state: 'unverified' }
  | { state: 'pending'; since: number; previous: string | null }
  | { state: 'none' }

const readRawConnection = (provider: SyncProviderId) => {
  try {
    return window.localStorage.getItem(connectionKey(provider))
  } catch {
    return null
  }
}

const writeRawConnection = (provider: SyncProviderId, value: string | null) => {
  try {
    if (value === null) window.localStorage.removeItem(connectionKey(provider))
    else window.localStorage.setItem(connectionKey(provider), value)
  } catch {
    // Without storage, shared sign-ins stay unverified and are not shared.
  }
}

const parseConnection = (raw: string | null): ConnectionRecord => {
  if (!raw) return { state: 'none' }
  if (raw === UNVERIFIED_ACCOUNT) return { state: 'unverified' }
  if (raw.startsWith('{')) {
    try {
      const value = JSON.parse(raw) as { pending?: unknown; since?: unknown; previous?: unknown }
      if (value.pending === true && typeof value.since === 'number') {
        const previous = typeof value.previous === 'string' ? value.previous : null
        if (Date.now() - value.since < PENDING_SIGN_IN_MS) return { state: 'pending', since: value.since, previous }
        return parseConnection(previous)
      }
    } catch {
      return { state: 'unverified' }
    }
    return { state: 'unverified' }
  }
  return { state: 'verified', account: raw }
}

const readConnection = (provider: SyncProviderId) => parseConnection(readRawConnection(provider))

const pendingPrevious = (provider: SyncProviderId) => {
  const raw = readRawConnection(provider)
  const record = parseConnection(raw)
  return record.state === 'pending' ? record.previous : raw
}

// Before a provider sign-in: sync on that provider pauses in every workspace
// that shares it until the new account is confirmed.
export const beginProviderSignIn = (provider: SyncProviderId) => {
  if (!fixedWorkspacesEnabled()) return
  writeRawConnection(provider, JSON.stringify({ pending: true, since: Date.now(), previous: pendingPrevious(provider) }))
}

export const finishProviderSignIn = (provider: SyncProviderId, verifiedAccountId: string | null) => {
  if (!fixedWorkspacesEnabled()) return
  writeRawConnection(provider, verifiedAccountId ?? UNVERIFIED_ACCOUNT)
}

export const cancelProviderSignIn = (provider: SyncProviderId) => {
  if (!fixedWorkspacesEnabled()) return
  const record = parseConnection(readRawConnection(provider))
  if (record.state === 'pending') writeRawConnection(provider, record.previous)
}

// A sign-in that failed after its code exchange may already have replaced the
// shared credential, so the account behind it is no longer known.
export const failProviderSignIn = (provider: SyncProviderId) => {
  if (!fixedWorkspacesEnabled()) return
  writeRawConnection(provider, UNVERIFIED_ACCOUNT)
}

const readProviderBinding = async (workspaceId: string, provider: SyncProviderId) => {
  const providers = getWorkspaceProviders(workspaceId)
  const state = provider === 'onedrive' ? await providers.oneDriveState.getOneDriveState()
    : provider === 'dropbox' ? await providers.dropboxState.getDropboxState()
      : await providers.googleDriveState.getGoogleDriveState()
  const active = (await providers.sync.getActiveProviderId()) === provider
  return { uses: active || state.connected, account: state.accountId }
}

const roleName = (workspaceId: string) => {
  const role = workspaceRoleOf(useWorkspaceStore.getState().registry, workspaceId)
  return role === 'team' ? 'Team' : role === 'personal' ? 'Personal' : 'this notebook'
}

// Why this workspace may not use the provider right now, or null.
export const findProviderSharingProblem = async (workspaceId: string, provider: SyncProviderId) => {
  if (!fixedWorkspacesEnabled()) return null
  const label = PROVIDER_LABELS[provider]
  const record = readConnection(provider)
  const own = await readProviderBinding(workspaceId, provider)
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    const other = await readProviderBinding(otherId, provider)
    if (!other.uses) continue
    if (record.state === 'pending') return `Finish signing in to ${label} to keep syncing.`
    if (record.state !== 'verified') {
      return `Rivolo could not confirm which ${label} account is signed in. Reconnect ${label} in ${roleName(workspaceId)} to keep syncing.`
    }
    if (own.account !== record.account) {
      return `${label} is signed in with the account ${roleName(otherId)} uses. Reconnect ${roleName(workspaceId)} with that account to keep syncing.`
    }
    if (other.account !== record.account) {
      return `${label} is signed in with another account than ${roleName(otherId)} uses. Both workspaces sync with one ${label} account for now.`
    }
  }
  if (!own.uses) return null
  // A sign-in in progress for another workspace could hand this one a new token.
  if (record.state === 'pending') return `Finish signing in to ${label} to keep syncing.`
  // The sign-in can belong to another account even with no other user, for
  // example after the workspace that signed in last disconnects.
  if (own.account && record.state === 'verified' && record.account !== own.account) {
    return `${label} is signed in with another account than ${roleName(workspaceId)} uses. Reconnect ${label} in ${roleName(workspaceId)} to keep syncing.`
  }
  if (own.account && record.state === 'unverified') {
    return `Rivolo could not confirm which ${label} account is signed in. Reconnect ${label} in ${roleName(workspaceId)} to keep syncing.`
  }
  return null
}

// Every sync run and live-update subscription checks that its workspaces are
// open, that its provider is not shared with the other workspace, and that
// its notebook is its own.
export const assertWorkspaceCanSync = async (workspaceId: string) => {
  const status = useWorkspaceStore.getState().status
  if (status === 'loading' || status === 'error') {
    throw new Error('Your workspaces are not open yet, so sync is paused.')
  }
  if (status === 'needs-role' && fixedWorkspacesEnabled() && await loadWorkspaceRegistry()) {
    throw new Error('Workspaces were set up in another tab. Reload this tab to keep syncing.')
  }
  const provider = await getWorkspaceProviders(workspaceId).sync.getActiveProviderId()
  if (!provider) return
  const problem = await findProviderSharingProblem(workspaceId, provider)
  if (problem) throw new Error(problem)
  await assertDistinctNotebook(workspaceId)
}
setWorkspaceSyncGate(assertWorkspaceCanSync)

// Agent access is one profile per browser. In the AIT build it belongs to the
// workspace that enabled it; a profile from before workspaces belongs to the
// original notebook.
const AGENT_ACCESS_WORKSPACE_KEY = 'rivolo.agent-access-workspace'

export const agentAccessWorkspaceId = () => {
  try {
    return window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY) ?? LEGACY_WORKSPACE_ID
  } catch {
    return LEGACY_WORKSPACE_ID
  }
}

export const recordAgentAccessWorkspace = (workspaceId: string) => {
  try {
    window.localStorage.setItem(AGENT_ACCESS_WORKSPACE_KEY, workspaceId)
  } catch {
    // Without storage the profile stays with the original notebook.
  }
}

// The empty-state hero stays free of workspace chrome only on a true first
// run. Once the other notebook has notes or sync, the badge stays so an empty
// workspace is never a dead end.
export const otherWorkspaceHasContent = async (workspaceId: string) => {
  const { registry } = useWorkspaceStore.getState()
  if (!registry) return false
  for (const role of ['personal', 'team'] as const) {
    const otherId = workspaceIdForRole(registry, role)
    if (otherId === workspaceId) continue
    const [days, provider] = await Promise.all([
      getWorkspaceStorage(otherId).days.listDays(1),
      getWorkspaceProviders(otherId).sync.getActiveProviderId(),
    ])
    if (days.length > 0 || provider) return true
  }
  return false
}
