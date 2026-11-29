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
import { DEFAULT_GOOGLE_DRIVE_FILE_NAME, DEFAULT_GOOGLE_DRIVE_FOLDER_NAME } from './googleDriveState'
import { DEFAULT_DROPBOX_PATH } from './dropbox'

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

// `ids` are remote IDs of the notebook; `ancestors` are the IDs of the folders
// that contain it, when known. A notebook inside the other one's folder, or
// the same folder reached through a sharing link, shares an ID with them.
export type NotebookCandidate = { ids: string[]; ancestors: string[] }
// `alsoPaths` are further locations the notebook writes, such as Dropbox's
// daily folder beside its Markdown file.
type NotebookIdentity = NotebookCandidate & { path: string | null; alsoPaths?: string[]; account: string | null; connected: boolean }

const normalizePath = (path: string | null | undefined) =>
  path ? path.trim().replace(/\/+$/, '').toLowerCase() || '/' : null

const readNotebookIdentity = async (workspaceId: string, provider: SyncProviderId): Promise<NotebookIdentity> => {
  const providers = getWorkspaceProviders(workspaceId)
  if (provider === 'onedrive') {
    const state = await providers.oneDriveState.getOneDriveState()
    return {
      ids: [state.folderId].filter((id): id is string => Boolean(id)),
      ancestors: state.folderId ? state.folderAncestors ?? [] : [],
      path: normalizePath(state.filePath),
      account: state.accountId,
      connected: state.connected,
    }
  }
  if (provider === 'dropbox') {
    // An empty path syncs the default file once the first pull resolves it.
    const state = await providers.dropboxState.getDropboxState()
    return { ...dropboxNotebookPaths(state.filePath?.trim() || DEFAULT_DROPBOX_PATH), ids: [], ancestors: [], account: state.accountId, connected: state.connected }
  }
  // Every Google notebook lives in the shared Rivolo folder, and its daily
  // folder is chosen there by file name. Two files with one name collide even
  // with different IDs.
  const state = await providers.googleDriveState.getGoogleDriveState()
  return {
    ids: [state.fileId].filter((id): id is string => Boolean(id)),
    ancestors: [],
    path: googleNotebookPath(state.fileName),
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

// Identical notebooks and nested folders in the same account would let one
// workspace's sync overwrite the other's notes.
const pathsOverlap = (left: string, right: string, sameAccount: boolean) => {
  if (!left.startsWith('/') || !right.startsWith('/')) return left === right && sameAccount
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left]
  return longer === shorter || longer.startsWith(`${shorter}/`)
}

const overlaps = (left: NotebookIdentity, right: NotebookIdentity) => {
  if (left.ids.some((id) => right.ids.includes(id) || right.ancestors.includes(id))) return true
  if (right.ids.some((id) => left.ancestors.includes(id))) return true
  // Paths in two different accounts never meet.
  if (left.account && right.account && left.account !== right.account) return false
  const sameAccount = left.account === right.account
  const leftPaths = [left.path, ...left.alsoPaths ?? []].filter((path): path is string => Boolean(path))
  const rightPaths = [right.path, ...right.alsoPaths ?? []].filter((path): path is string => Boolean(path))
  return leftPaths.some((one) => rightPaths.some((other) => pathsOverlap(one, other, sameAccount)))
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
// The workspace's own account applies: the same path in another account is
// another notebook.
export const findNotebookTargetConflict = async (provider: SyncProviderId, target: string, workspaceId = getActiveWorkspaceId()) => {
  const { account } = await readNotebookIdentity(workspaceId, provider)
  const candidate: NotebookIdentity = provider === 'google-drive'
    ? { ids: [], ancestors: [], path: googleNotebookPath(target), account, connected: true }
    : provider === 'dropbox'
      ? { ...dropboxNotebookPaths(target), ids: [], ancestors: [], account, connected: true }
      : { ids: target.startsWith('/drives/') ? [target] : [], ancestors: [], path: normalizePath(target), account, connected: true }
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    if ((await getWorkspaceProviders(otherId).sync.getActiveProviderId()) !== provider) continue
    if (overlaps(candidate, await readNotebookIdentity(otherId, provider))) return conflictMessage(workspaceId, provider)
  }
  return null
}

// Sync refuses to run while both workspaces resolve to the same notebook.
// `candidate` is a folder about to be used, before it is stored.
export const assertDistinctNotebook = async (workspaceId: string, candidate?: NotebookCandidate) => {
  const provider = await getWorkspaceProviders(workspaceId).sync.getActiveProviderId()
  if (!provider) return
  const stored = await readNotebookIdentity(workspaceId, provider)
  const own = candidate ? { ...stored, ...candidate } : stored
  for (const otherId of await otherWorkspaceIds(workspaceId)) {
    if ((await getWorkspaceProviders(otherId).sync.getActiveProviderId()) !== provider) continue
    const theirs = await readNotebookIdentity(otherId, provider)
    if (overlaps(own, theirs)) throw new Error(conflictMessage(workspaceId, provider))
    // A sharing link names its folder only once resolved. Until the other
    // workspace resolves its folder path, both could be the same folder. Two
    // links resolve in turn, and the second is checked by folder ID.
    if (provider === 'onedrive' && own.path && !own.path.startsWith('/') &&
        theirs.connected && !theirs.ids.length && theirs.path?.startsWith('/')) {
      throw new Error(`${roleName(otherId)} has to sync once before ${roleName(workspaceId)} can, to confirm they use different OneDrive folders. Open ${roleName(otherId)} to sync it.`)
    }
  }
}

// A provider has one sign-in per device until separate sign-ins ship
// (milestone C). Two workspaces may share it only while both are bound to
// the verified account behind that sign-in; otherwise one notebook's
// requests could reach the other's account or files.
const PROVIDER_LABELS: Record<SyncProviderId, string> = { onedrive: 'OneDrive', dropbox: 'Dropbox', 'google-drive': 'Google Drive' }
const connectionKey = (provider: SyncProviderId) => `rivolo.connection-account.${provider}`
const attemptKey = (provider: SyncProviderId) => `rivolo.sign-in-attempt.${provider}`
const UNVERIFIED_ACCOUNT = 'unverified'
// An abandoned redirect must not pause sync for ever. An attempt that reached
// its code exchange never expires back to the previous account.
const PENDING_SIGN_IN_MS = 10 * 60_000

type ConnectionRecord =
  | { state: 'verified'; account: string }
  | { state: 'unverified' }
  | { state: 'pending' }
  | { state: 'none' }

// Several sign-ins can overlap, in tabs or popups. Each has its own entry,
// and the account is known again only when the last one settles.
type Attempt = { since: number; exchanging: boolean }
type SignInMarker = { attempts: Record<string, Attempt>; previous: string | null; finished: string[] }

const readRawConnection = (provider: SyncProviderId): { ok: true; raw: string | null } | { ok: false } => {
  try {
    return { ok: true, raw: window.localStorage.getItem(connectionKey(provider)) }
  } catch {
    return { ok: false }
  }
}

// Throws unless the value is stored: a sign-in must not start while its pause
// is only in memory.
const writeRawConnection = (provider: SyncProviderId, value: string | null) => {
  const key = connectionKey(provider)
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
    if (window.localStorage.getItem(key) === value) return
  } catch {
    // Reported below.
  }
  throw new Error('Rivolo could not save the sign-in state on this device. Allow site storage, then try again.')
}

const parseMarker = (raw: string): SignInMarker | null => {
  try {
    const value = JSON.parse(raw) as Partial<SignInMarker> & { pending?: unknown; since?: unknown }
    const previous = typeof value.previous === 'string' ? value.previous : null
    // The marker written before attempts had IDs.
    if (value.pending === true && typeof value.since === 'number') {
      return { attempts: { earlier: { since: value.since, exchanging: false } }, previous, finished: [] }
    }
    if (!value.attempts || typeof value.attempts !== 'object') return null
    const attempts: Record<string, Attempt> = {}
    for (const [id, attempt] of Object.entries(value.attempts)) {
      if (attempt && typeof attempt.since === 'number') attempts[id] = { since: attempt.since, exchanging: attempt.exchanging === true }
    }
    const finished = Array.isArray(value.finished) ? value.finished.filter((entry): entry is string => typeof entry === 'string') : []
    return { attempts, previous, finished }
  } catch {
    return null
  }
}

// Drops abandoned attempts. One that was exchanging when it was abandoned may
// have replaced the credential, so it settles as unverified.
const pruneMarker = (marker: SignInMarker, now = Date.now()): SignInMarker => {
  const attempts: Record<string, Attempt> = {}
  const finished = [...marker.finished]
  for (const [id, attempt] of Object.entries(marker.attempts)) {
    if (now - attempt.since < PENDING_SIGN_IN_MS) attempts[id] = attempt
    else if (attempt.exchanging) finished.push(UNVERIFIED_ACCOUNT)
  }
  return { attempts, previous: marker.previous, finished }
}

// The stored value once no attempt is in progress.
const settledValue = (marker: SignInMarker) => {
  if (!marker.finished.length) return marker.previous
  const [first] = marker.finished
  return marker.finished.every((account) => account === first) ? first : UNVERIFIED_ACCOUNT
}

const parseConnection = (raw: string | null): ConnectionRecord => {
  if (!raw) return { state: 'none' }
  if (raw === UNVERIFIED_ACCOUNT) return { state: 'unverified' }
  if (raw.startsWith('{')) {
    const marker = parseMarker(raw)
    if (!marker) return { state: 'unverified' }
    const pruned = pruneMarker(marker)
    if (Object.keys(pruned.attempts).length) return { state: 'pending' }
    const settled = settledValue(pruned)
    return settled?.startsWith('{') ? { state: 'unverified' } : parseConnection(settled)
  }
  return { state: 'verified', account: raw }
}

// A storage read failure is not a legacy installation without a record.
const readConnection = (provider: SyncProviderId): ConnectionRecord => {
  const read = readRawConnection(provider)
  return read.ok ? parseConnection(read.raw) : { state: 'unverified' }
}

const currentMarker = (provider: SyncProviderId): SignInMarker => {
  const read = readRawConnection(provider)
  if (!read.ok) throw new Error('Rivolo could not read the sign-in state on this device. Allow site storage, then try again.')
  const marker = read.raw?.startsWith('{') ? parseMarker(read.raw) : null
  if (marker) return pruneMarker(marker)
  if (read.raw?.startsWith('{')) return { attempts: {}, previous: UNVERIFIED_ACCOUNT, finished: [] }
  return { attempts: {}, previous: read.raw, finished: [] }
}

const saveMarker = (provider: SyncProviderId, marker: SignInMarker) => {
  if (Object.keys(marker.attempts).length) writeRawConnection(provider, JSON.stringify(marker))
  else writeRawConnection(provider, settledValue(marker))
}

const rememberAttempt = (provider: SyncProviderId, attemptId: string | null) => {
  try {
    if (attemptId) window.sessionStorage.setItem(attemptKey(provider), attemptId)
    else window.sessionStorage.removeItem(attemptKey(provider))
  } catch {
    // The callback then starts its own attempt before exchanging.
  }
}

// The attempt this tab started before a redirect, for its callback.
export const providerSignInAttempt = (provider: SyncProviderId) => {
  try {
    return window.sessionStorage.getItem(attemptKey(provider))
  } catch {
    return null
  }
}

// Before a provider sign-in: sync on that provider pauses in every workspace
// that shares it until the new account is confirmed. Throws when the pause
// cannot be stored. Returns the attempt ID that settles it.
export const beginProviderSignIn = (provider: SyncProviderId) => {
  if (!fixedWorkspacesEnabled()) return ''
  const attemptId = crypto.randomUUID()
  const marker = currentMarker(provider)
  marker.attempts[attemptId] = { since: Date.now(), exchanging: false }
  saveMarker(provider, marker)
  rememberAttempt(provider, attemptId)
  return attemptId
}

// Right before an authorization code is exchanged. From here on the shared
// credential may change, so this attempt can no longer restore the previous
// account. Throws when that cannot be stored; the code must not be exchanged.
export const markProviderExchange = (provider: SyncProviderId, attemptId: string | null) => {
  if (!fixedWorkspacesEnabled()) return ''
  const id = attemptId || crypto.randomUUID()
  const marker = currentMarker(provider)
  marker.attempts[id] = { since: Date.now(), exchanging: true }
  saveMarker(provider, marker)
  return id
}

const settleAttempt = (provider: SyncProviderId, attemptId: string, outcome: string | null) => {
  if (!fixedWorkspacesEnabled()) return
  try {
    const marker = currentMarker(provider)
    const attempt = marker.attempts[attemptId]
    delete marker.attempts[attemptId]
    // A cancelled attempt that already exchanged its code is not a cancel.
    const result = outcome ?? (attempt?.exchanging ? UNVERIFIED_ACCOUNT : null)
    if (result) marker.finished.push(result)
    saveMarker(provider, marker)
  } catch {
    // The attempt stays pending until it expires, so sync stays paused.
  }
  if (providerSignInAttempt(provider) === attemptId) rememberAttempt(provider, null)
}

export const finishProviderSignIn = (provider: SyncProviderId, attemptId: string, verifiedAccountId: string | null) =>
  settleAttempt(provider, attemptId, verifiedAccountId ?? UNVERIFIED_ACCOUNT)

// The sign-in ended before any code was exchanged.
export const cancelProviderSignIn = (provider: SyncProviderId, attemptId: string | null) => {
  if (attemptId) settleAttempt(provider, attemptId, null)
}

// A sign-in that failed after its code exchange may already have replaced the
// shared credential, so the account behind it is no longer known.
export const failProviderSignIn = (provider: SyncProviderId, attemptId: string) =>
  settleAttempt(provider, attemptId, UNVERIFIED_ACCOUNT)

// An expired or disconnected binding cannot sync, so it does not hold the
// sign-in; reconnecting it records a new account.
const readProviderBinding = async (workspaceId: string, provider: SyncProviderId) => {
  const providers = getWorkspaceProviders(workspaceId)
  const state = provider === 'onedrive' ? await providers.oneDriveState.getOneDriveState()
    : provider === 'dropbox' ? await providers.dropboxState.getDropboxState()
      : await providers.googleDriveState.getGoogleDriveState()
  return { uses: state.connected, account: state.accountId }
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
// A relay names the provider it uses: it may run only while that provider is
// the workspace's active one.
export const assertWorkspaceCanSync = async (workspaceId: string, relayProvider?: SyncProviderId, candidate?: NotebookCandidate) => {
  const status = useWorkspaceStore.getState().status
  if (status === 'loading' || status === 'error') {
    throw new Error('Your workspaces are not open yet, so sync is paused.')
  }
  if (status === 'needs-role' && fixedWorkspacesEnabled() && await loadWorkspaceRegistry()) {
    throw new Error('Workspaces were set up in another tab. Reload this tab to keep syncing.')
  }
  const provider = await getWorkspaceProviders(workspaceId).sync.getActiveProviderId()
  if (relayProvider && relayProvider !== provider) {
    throw new Error(`This notebook no longer syncs with ${PROVIDER_LABELS[relayProvider]}.`)
  }
  if (!provider) return
  const problem = await findProviderSharingProblem(workspaceId, provider)
  if (problem) throw new Error(problem)
  await assertDistinctNotebook(workspaceId, candidate)
}
setWorkspaceSyncGate(assertWorkspaceCanSync)

// Agent access is one profile per browser. In the AIT build it belongs to the
// workspace that enabled it; a profile from before workspaces belongs to the
// original notebook.
const AGENT_ACCESS_WORKSPACE_KEY = 'rivolo.agent-access-workspace'

// Null when storage cannot be read: then no workspace shows the controls.
export const agentAccessWorkspaceId = (): string | null => {
  try {
    return window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY) ?? LEGACY_WORKSPACE_ID
  } catch {
    return null
  }
}

// Records the owner before Agent access is enabled. Throws when it cannot be
// stored, so the profile is never enabled without an owner. Returns a function
// that restores the previous owner if enabling fails.
export const claimAgentAccessWorkspace = (workspaceId: string) => {
  const failure = new Error('Rivolo could not save which workspace owns Agent access on this device. Allow site storage, then try again.')
  let previous: string | null
  try {
    previous = window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY)
    window.localStorage.setItem(AGENT_ACCESS_WORKSPACE_KEY, workspaceId)
    if (window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY) !== workspaceId) throw failure
  } catch {
    throw failure
  }
  // Another tab may have claimed it since; then its claim stands.
  return () => {
    try {
      if (window.localStorage.getItem(AGENT_ACCESS_WORKSPACE_KEY) !== workspaceId) return
      if (previous === null) window.localStorage.removeItem(AGENT_ACCESS_WORKSPACE_KEY)
      else window.localStorage.setItem(AGENT_ACCESS_WORKSPACE_KEY, previous)
    } catch {
      // The claimed owner stays; it names the workspace that tried to enable.
    }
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
