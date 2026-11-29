import { createStore, get, update } from 'idb-keyval'
import {
  createEmptyWorkspaceSnapshot,
  LEGACY_WORKSPACE_ID,
  workspaceDatabaseKey,
} from './db'

export type WorkspaceRole = 'personal' | 'team'

export const PERSONAL_COLORS = ['green', 'yellow', 'orange', 'purple', 'teal', 'slate'] as const
export type PersonalColor = typeof PERSONAL_COLORS[number]

export type WorkspaceRegistry = {
  version: 1
  legacyRole: WorkspaceRole
  secondaryId: string
  personalColor: PersonalColor
}

const REGISTRY_KEY = 'rivolo.workspaces.v1'
const store = createStore('keyval-store', 'keyval')

const isPersonalColor = (value: unknown): value is PersonalColor =>
  PERSONAL_COLORS.some((color) => color === value)

const readRegistry = (value: unknown): WorkspaceRegistry | null => {
  if (value === undefined) return null
  const registry = value as Partial<WorkspaceRegistry> | null
  if (registry?.version !== 1 ||
      (registry.legacyRole !== 'personal' && registry.legacyRole !== 'team') ||
      typeof registry.secondaryId !== 'string' ||
      !registry.secondaryId || registry.secondaryId === LEGACY_WORKSPACE_ID) {
    throw new Error('Could not read the workspace registry.')
  }
  return {
    version: 1,
    legacyRole: registry.legacyRole,
    secondaryId: registry.secondaryId,
    personalColor: isPersonalColor(registry.personalColor) ? registry.personalColor : 'green',
  }
}

export const loadWorkspaceRegistry = async () => readRegistry(await get(REGISTRY_KEY, store))

export const workspaceIdForRole = (registry: WorkspaceRegistry, role: WorkspaceRole) =>
  registry.legacyRole === role ? LEGACY_WORKSPACE_ID : registry.secondaryId

// The caller determines the role of the existing notebook. This function only
// commits the mapping and the new empty sibling. It never relocates old data.
export const initializeWorkspaceRegistry = async (legacyRole: WorkspaceRole) => {
  const existing = await loadWorkspaceRegistry()
  if (existing) return existing

  const snapshot = await createEmptyWorkspaceSnapshot()
  const initial: WorkspaceRegistry = {
    version: 1,
    legacyRole,
    secondaryId: crypto.randomUUID(),
    personalColor: 'green',
  }
  return store('readwrite', (records) => new Promise<WorkspaceRegistry>((resolve, reject) => {
    const transaction = records.transaction
    const request = records.get(REGISTRY_KEY)
    let result = initial
    transaction.oncomplete = () => resolve(result)
    transaction.onabort = () => reject(transaction.error ?? new Error('Could not initialize workspaces.'))
    request.onsuccess = () => {
      try {
        const saved = readRegistry(request.result)
        if (saved) {
          result = saved
          return
        }
        records.add(snapshot, workspaceDatabaseKey(initial.secondaryId))
        records.add(initial, REGISTRY_KEY)
      } catch (error) {
        reject(error)
        transaction.abort()
      }
    }
  }))
}

export const isPersonalColorKey = isPersonalColor

// The Personal colour is local to this installation. Team is always blue.
export const savePersonalColor = async (color: PersonalColor) => {
  if (!isPersonalColor(color)) throw new Error('Choose one of the Personal colours.')
  let saved: WorkspaceRegistry | null = null
  await update(REGISTRY_KEY, (value) => {
    const registry = readRegistry(value)
    if (!registry) throw new Error('Workspaces are not set up yet.')
    saved = { ...registry, personalColor: color }
    return saved
  }, store)
  return saved as unknown as WorkspaceRegistry
}
