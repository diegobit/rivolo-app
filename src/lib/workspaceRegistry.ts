import { createStore, get } from 'idb-keyval'
import {
  createEmptyWorkspaceSnapshot,
  LEGACY_WORKSPACE_ID,
  workspaceDatabaseKey,
} from './db'
import {
  MAX_CUSTOM_WORKSPACES,
  WORKSPACE_COLORS,
  type WorkspaceColor,
} from './deploymentPolicy'

export { WORKSPACE_COLORS, type WorkspaceColor } from './deploymentPolicy'

export const WORKSPACE_ICONS = [
  'person',
  'team',
  'briefcase',
  'home',
  'book',
  'spark',
  'folder',
  'compass',
] as const
export type WorkspaceIcon = (typeof WORKSPACE_ICONS)[number]

export type WorkspaceRecord = {
  id: string
  key: string
  name: string
  color: WorkspaceColor
  icon: WorkspaceIcon
  createdAt: number
}

export type WorkspaceRegistry = {
  version: 2
  revision: number
  settingsHostId: string
  workspaces: WorkspaceRecord[]
}

type LegacyWorkspaceRole = 'personal' | 'team'
type LegacyWorkspaceRegistry = {
  version: 1
  legacyRole: LegacyWorkspaceRole
  secondaryId: string
  personalColor: string
}

const REGISTRY_KEY = 'rivolo.workspaces.v2'
const LEGACY_REGISTRY_KEY = 'rivolo.workspaces.v1'
const REGISTRY_CHANNEL_NAME = 'rivolo-workspaces'
const REGISTRY_REVISION_KEY = 'rivolo.workspaces.revision'
const TAB_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto
  ? crypto.randomUUID()
  : `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`
const store = createStore('keyval-store', 'keyval')

const WORKSPACE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const PERSONAL_COLORS = ['green', 'yellow', 'orange', 'purple', 'teal', 'slate'] as const
const DEFAULT_NAME_MAX_LENGTH = 40
const DEFAULT_ICON: WorkspaceIcon = 'book'

const isWorkspaceColor = (value: unknown): value is WorkspaceColor =>
  WORKSPACE_COLORS.some((color) => color === value)

const isWorkspaceIcon = (value: unknown): value is WorkspaceIcon =>
  WORKSPACE_ICONS.some((icon) => icon === value)

const isValidWorkspaceKey = (value: unknown): value is string =>
  typeof value === 'string' && value !== 'all' && WORKSPACE_KEY_PATTERN.test(value)

const normalizeWorkspaceName = (value: unknown) => {
  if (typeof value !== 'string') throw new Error('Enter a workspace name.')
  const name = value.trim()
  if (!name || name.length > DEFAULT_NAME_MAX_LENGTH) {
    throw new Error('Workspace names must be 1 to 40 characters.')
  }
  return name
}

const defaultRegistry = (): WorkspaceRegistry => ({
  version: 2,
  revision: 0,
  settingsHostId: LEGACY_WORKSPACE_ID,
  workspaces: [{
    id: LEGACY_WORKSPACE_ID,
    key: 'personal',
    name: 'Personal',
    color: 'blue',
    icon: 'book',
    createdAt: 0,
  }],
})

const readRegistry = (value: unknown): WorkspaceRegistry | null => {
  if (value === undefined) return null
  const registry = value as Partial<WorkspaceRegistry> | null
  if (
    registry?.version !== 2 ||
    !Array.isArray(registry.workspaces) ||
    registry.workspaces.length < 1 ||
    registry.workspaces.length > MAX_CUSTOM_WORKSPACES
  ) {
    throw new Error('Could not read the workspace registry.')
  }
  const ids = new Set<string>()
  const keys = new Set<string>()
  const workspaces = registry.workspaces.map((entry): WorkspaceRecord => {
    const record = entry as Partial<WorkspaceRecord> | null
    if (
      !record ||
      typeof record.id !== 'string' ||
      !record.id ||
      ids.has(record.id) ||
      !isValidWorkspaceKey(record.key) ||
      keys.has(record.key) ||
      typeof record.name !== 'string' ||
      !record.name.trim() ||
      record.name.trim().length > DEFAULT_NAME_MAX_LENGTH ||
      !isWorkspaceColor(record.color) ||
      !isWorkspaceIcon(record.icon) ||
      typeof record.createdAt !== 'number' ||
      !Number.isFinite(record.createdAt)
    ) {
      throw new Error('Could not read the workspace registry.')
    }
    ids.add(record.id)
    keys.add(record.key)
    return {
      id: record.id,
      key: record.key,
      name: record.name.trim(),
      color: record.color,
      icon: record.icon,
      createdAt: record.createdAt,
    }
  })
  const revision = registry.revision === undefined ? 0 : registry.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('Could not read the workspace registry.')
  }
  const settingsHostId = registry.settingsHostId === undefined
    ? (ids.has(LEGACY_WORKSPACE_ID) ? LEGACY_WORKSPACE_ID : workspaces[0].id)
    : registry.settingsHostId
  if (typeof settingsHostId !== 'string' || !ids.has(settingsHostId)) {
    throw new Error('Could not read the workspace registry.')
  }
  return { version: 2, revision, settingsHostId, workspaces }
}

const readLegacyRegistry = (value: unknown): LegacyWorkspaceRegistry | null => {
  if (value === undefined) return null
  const registry = value as Partial<LegacyWorkspaceRegistry> | null
  if (
    registry?.version !== 1 ||
    (registry.legacyRole !== 'personal' && registry.legacyRole !== 'team') ||
    typeof registry.secondaryId !== 'string' ||
    !registry.secondaryId ||
    registry.secondaryId === LEGACY_WORKSPACE_ID
  ) {
    throw new Error('Could not read the workspace registry.')
  }
  return {
    version: 1,
    legacyRole: registry.legacyRole,
    secondaryId: registry.secondaryId,
    personalColor: PERSONAL_COLORS.some((color) => color === registry.personalColor)
      ? registry.personalColor!
      : 'green',
  }
}

// AIT's v1 registry mapped the original notebook to Personal or Team. Convert
// that mapping into v2 records without moving or copying any notebook data;
// the first write stores the upgraded registry.
const convertLegacyRegistry = (legacy: LegacyWorkspaceRegistry): WorkspaceRegistry => {
  const personalId = legacy.legacyRole === 'personal' ? LEGACY_WORKSPACE_ID : legacy.secondaryId
  const teamId = legacy.legacyRole === 'team' ? LEGACY_WORKSPACE_ID : legacy.secondaryId
  return {
    version: 2,
    revision: 0,
    // The legacy notebook holds every pre-workspace app-wide setting, even
    // when AIT v1 mapped that notebook to Team.
    settingsHostId: LEGACY_WORKSPACE_ID,
    workspaces: [
      {
        id: personalId,
        key: 'personal',
        name: 'Personal',
        color: legacy.personalColor as WorkspaceColor,
        icon: 'person',
        createdAt: 0,
      },
      {
        id: teamId,
        key: 'team',
        name: 'Team',
        color: 'blue',
        icon: 'team',
        createdAt: 0,
      },
    ],
  }
}

const readStoredRegistry = async (): Promise<WorkspaceRegistry | null> => {
  const storedV2 = await get(REGISTRY_KEY, store)
  if (storedV2 !== undefined) return readRegistry(storedV2)
  const storedV1 = await get(LEGACY_REGISTRY_KEY, store)
  if (storedV1 !== undefined) return convertLegacyRegistry(readLegacyRegistry(storedV1)!)
  return null
}

export const loadWorkspaceRegistry = async (): Promise<WorkspaceRegistry> =>
  (await readStoredRegistry()) ?? defaultRegistry()

export const createWorkspaceKey = (name: string, existingKeys: Iterable<string>) => {
  const existing = new Set(existingKeys)
  const normalized = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
  let base = normalized.slice(0, 32).replace(/-+$/g, '')
  if (!base || base === 'all') base = 'workspace'
  if (!existing.has(base)) return base

  let suffix = 2
  for (;;) {
    const suffixText = `-${suffix}`
    const truncated = base.slice(0, 32 - suffixText.length).replace(/-+$/g, '') || 'workspace'
    const candidate = `${truncated}${suffixText}`
    if (!existing.has(candidate) && candidate !== 'all') return candidate
    suffix += 1
  }
}

const runRegistryTransaction = async <T>(
  mutate: (current: WorkspaceRegistry, records: IDBObjectStore) => {
    registry: WorkspaceRegistry
    result: T
  },
): Promise<T> =>
  store('readwrite', (records) => new Promise<T>((resolve, reject) => {
    const fail = (error: unknown) => {
      reject(error)
      try {
        records.transaction.abort()
      } catch {
        // The transaction may already have finished.
      }
    }
    const apply = (current: WorkspaceRegistry) => {
      try {
        const mutation = mutate(current, records)
        const registry = readRegistry(mutation.registry)
        if (!registry) throw new Error('Could not save the workspace registry.')
        const { result } = mutation
        records.transaction.oncomplete = () => {
          announceRegistryChange(registry)
          resolve(result)
        }
        records.transaction.onerror = () =>
          reject(records.transaction.error ?? new Error('Could not save the workspace registry.'))
        records.transaction.onabort = () =>
          reject(records.transaction.error ?? new Error('The workspace change was aborted.'))
        records.put(registry, REGISTRY_KEY)
      } catch (error) {
        fail(error)
      }
    }

    try {
      const v2Request = records.get(REGISTRY_KEY)
      v2Request.onerror = () => fail(v2Request.error ?? new Error('Could not read the workspace registry.'))
      v2Request.onsuccess = () => {
        try {
          if (v2Request.result !== undefined) {
            const current = readRegistry(v2Request.result)
            if (!current) throw new Error('Could not read the workspace registry.')
            apply(current)
            return
          }
        } catch (error) {
          fail(error)
          return
        }
        const v1Request = records.get(LEGACY_REGISTRY_KEY)
        v1Request.onerror = () => fail(v1Request.error ?? new Error('Could not read the workspace registry.'))
        v1Request.onsuccess = () => {
          try {
            const legacy = readLegacyRegistry(v1Request.result)
            apply(legacy ? convertLegacyRegistry(legacy) : defaultRegistry())
          } catch (error) {
            fail(error)
          }
        }
      }
    } catch (error) {
      fail(error)
    }
  }))

type WorkspaceInput = {
  name: string
  color?: WorkspaceColor
  icon?: WorkspaceIcon
}

const nextUnusedColor = (workspaces: WorkspaceRecord[]): WorkspaceColor => {
  const used = new Set(workspaces.map((workspace) => workspace.color))
  return WORKSPACE_COLORS.find((color) => !used.has(color)) ?? WORKSPACE_COLORS[0]
}

export const createCustomWorkspace = async (input: WorkspaceInput): Promise<WorkspaceRegistry> => {
  const name = normalizeWorkspaceName(input.name)
  if (input.color !== undefined && !isWorkspaceColor(input.color)) {
    throw new Error('Choose a valid workspace colour.')
  }
  if (input.icon !== undefined && !isWorkspaceIcon(input.icon)) {
    throw new Error('Choose a valid workspace icon.')
  }
  const current = await loadWorkspaceRegistry()
  if (current.workspaces.length >= MAX_CUSTOM_WORKSPACES) {
    throw new Error(`You can have at most ${MAX_CUSTOM_WORKSPACES} workspaces.`)
  }
  const newId = crypto.randomUUID()
  const snapshot = await createEmptyWorkspaceSnapshot()
  let created: WorkspaceRegistry | null = null

  await runRegistryTransaction<void>((workspaceRegistry, records) => {
    if (workspaceRegistry.workspaces.length >= MAX_CUSTOM_WORKSPACES) {
      throw new Error(`You can have at most ${MAX_CUSTOM_WORKSPACES} workspaces.`)
    }
    const record: WorkspaceRecord = {
      id: newId,
      key: createWorkspaceKey(name, workspaceRegistry.workspaces.map((workspace) => workspace.key)),
      name,
      color: input.color ?? nextUnusedColor(workspaceRegistry.workspaces),
      icon: input.icon ?? DEFAULT_ICON,
      createdAt: Date.now(),
    }
    const next: WorkspaceRegistry = {
      version: 2,
      revision: workspaceRegistry.revision + 1,
      settingsHostId: workspaceRegistry.settingsHostId,
      workspaces: [...workspaceRegistry.workspaces, record],
    }
    records.add(snapshot, workspaceDatabaseKey(newId))
    created = next
    return { registry: next, result: undefined }
  })
  return created!
}

export const updateCustomWorkspace = async (
  id: string,
  patch: { name?: string; color?: WorkspaceColor; icon?: WorkspaceIcon },
): Promise<WorkspaceRegistry> => {
  const name = patch.name === undefined ? undefined : normalizeWorkspaceName(patch.name)
  if (patch.color !== undefined && !isWorkspaceColor(patch.color)) {
    throw new Error('Choose a valid workspace colour.')
  }
  if (patch.icon !== undefined && !isWorkspaceIcon(patch.icon)) {
    throw new Error('Choose a valid workspace icon.')
  }
  let updated: WorkspaceRegistry | null = null
  await runRegistryTransaction<void>((current) => {
    const index = current.workspaces.findIndex((workspace) => workspace.id === id)
    if (index === -1) throw new Error('Workspace not found.')
    const existing = current.workspaces[index]
    const nextRecord: WorkspaceRecord = {
      ...existing,
      ...(name === undefined ? {} : { name }),
      ...(patch.color === undefined ? {} : { color: patch.color }),
      ...(patch.icon === undefined ? {} : { icon: patch.icon }),
    }
    const next: WorkspaceRegistry = {
      version: 2,
      revision: current.revision + 1,
      settingsHostId: current.settingsHostId,
      workspaces: current.workspaces.map((workspace, workspaceIndex) =>
        workspaceIndex === index ? nextRecord : workspace),
    }
    updated = next
    return { registry: next, result: undefined }
  })
  return updated!
}

export const reorderCustomWorkspaces = async (orderedIds: string[]): Promise<WorkspaceRegistry> => {
  let reordered: WorkspaceRegistry | null = null
  await runRegistryTransaction<void>((current) => {
    const currentIds = current.workspaces.map((workspace) => workspace.id)
    if (
      orderedIds.length !== currentIds.length ||
      new Set(orderedIds).size !== orderedIds.length ||
      orderedIds.some((id) => !currentIds.includes(id))
    ) {
      throw new Error('Workspace order must include every workspace once.')
    }
    const byId = new Map(current.workspaces.map((workspace) => [workspace.id, workspace]))
    const next: WorkspaceRegistry = {
      version: 2,
      revision: current.revision + 1,
      settingsHostId: current.settingsHostId,
      workspaces: orderedIds.map((id) => byId.get(id)!),
    }
    reordered = next
    return { registry: next, result: undefined }
  })
  return reordered!
}

export const removeCustomWorkspaceFromRegistry = async (
  id: string,
  options: { settingsHostId?: string } = {},
): Promise<WorkspaceRegistry> => {
  let remaining: WorkspaceRegistry | null = null
  await runRegistryTransaction<void>((current) => {
    if (!current.workspaces.some((workspace) => workspace.id === id)) {
      throw new Error('Workspace not found.')
    }
    if (current.workspaces.length <= 1) {
      throw new Error('You need at least one workspace.')
    }
    const workspaces = current.workspaces.filter((workspace) => workspace.id !== id)
    const nextHost = options.settingsHostId ??
      (current.settingsHostId === id ? workspaces[0].id : current.settingsHostId)
    if (!workspaces.some((workspace) => workspace.id === nextHost)) {
      throw new Error('The settings host must be an existing workspace.')
    }
    const next: WorkspaceRegistry = {
      version: 2,
      revision: current.revision + 1,
      settingsHostId: nextHost,
      workspaces,
    }
    remaining = next
    return { registry: next, result: undefined }
  })
  return remaining!
}


// Cross-tab registry notifications: a stale tab refreshes its cached registry
// before sync, deletion or persistence touches a notebook.
type RegistryChangeMessage = {
  sourceTabId: string
  revision: number
  registry?: unknown
}

const registryListeners = new Set<(registry: WorkspaceRegistry) => void>()
let crossTabRegistryStarted = false
let registryChannel: BroadcastChannel | null = null

const isBrowser = () =>
  typeof window !== 'undefined' && typeof window.addEventListener === 'function'

const notifyRegistryListeners = (registry: WorkspaceRegistry) => {
  for (const listener of [...registryListeners]) {
    try {
      listener(registry)
    } catch (error) {
      console.error('[Workspaces] registry listener failed', { error })
    }
  }
}

const receiveRegistryMessage = (value: unknown) => {
  if (!value || typeof value !== 'object') return
  const message = value as Partial<RegistryChangeMessage>
  if (
    typeof message.sourceTabId !== 'string' ||
    message.sourceTabId === TAB_ID ||
    typeof message.revision !== 'number'
  ) return
  if (message.registry !== undefined) {
    try {
      const registry = readRegistry(message.registry)
      if (registry) {
        notifyRegistryListeners(registry)
        return
      }
    } catch {
      // Fall back to reading the stored registry.
    }
  }
  void loadWorkspaceRegistry()
    .then((registry) => {
      if (registry.revision >= message.revision!) notifyRegistryListeners(registry)
    })
    .catch(() => undefined)
}

const ensureCrossTabRegistryStarted = () => {
  if (!isBrowser() || crossTabRegistryStarted) return
  crossTabRegistryStarted = true
  window.addEventListener('storage', (event) => {
    if (event.key !== REGISTRY_REVISION_KEY || !event.newValue) return
    try {
      receiveRegistryMessage(JSON.parse(event.newValue))
    } catch {
      // Ignore malformed cross-tab state.
    }
  })
  if (typeof BroadcastChannel === 'undefined') return
  try {
    registryChannel = new BroadcastChannel(REGISTRY_CHANNEL_NAME)
    registryChannel.onmessage = (event: MessageEvent<unknown>) => receiveRegistryMessage(event.data)
  } catch {
    registryChannel = null
  }
}

const announceRegistryChange = (registry: WorkspaceRegistry) => {
  const message = { sourceTabId: TAB_ID, revision: registry.revision }
  ensureCrossTabRegistryStarted()
  try {
    registryChannel?.postMessage({ ...message, registry } satisfies RegistryChangeMessage)
  } catch {
    // The localStorage marker below remains the fallback path.
  }
  try {
    const storage = isBrowser() ? window.localStorage : null
    storage?.setItem(REGISTRY_REVISION_KEY, JSON.stringify(message))
  } catch {
    // BroadcastChannel already handled capable browsers.
  }
}

export const subscribeWorkspaceRegistryChanges = (listener: (registry: WorkspaceRegistry) => void) => {
  registryListeners.add(listener)
  ensureCrossTabRegistryStarted()
  return () => { registryListeners.delete(listener) }
}

export const hasWorkspaceRegistryMarkerStorage = () => {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function'
  } catch {
    return false
  }
}

export const readWorkspaceRegistryMarker = (): number | null => {
  try {
    if (!hasWorkspaceRegistryMarkerStorage()) return null
    const raw = window.localStorage.getItem(REGISTRY_REVISION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { revision?: unknown }
    return typeof parsed.revision === 'number' ? parsed.revision : null
  } catch {
    return null
  }
}

export const isWorkspaceRegistered = async (workspaceId: string) => {
  const registry = await loadWorkspaceRegistry()
  return registry.workspaces.some((workspace) => workspace.id === workspaceId)
}
