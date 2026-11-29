// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeStorage, createStorage, loadStorage, type Storage } from '../test/helpers/storage'

let storage: Storage

beforeEach(async () => {
  storage = await createStorage()
})

afterEach(() => {
  closeStorage(storage)
})

it('keeps one mapping when setup overlaps and preserves the legacy Team notebook', async () => {
  const day = '2026-11-28'
  await storage.repository.saveDay(day, 'Existing team note')
  await storage.db.flushDatabaseSave()

  const { initializeWorkspaceRegistry, workspaceIdForRole } = await import('./workspaceRegistry')
  const [first, retry] = await Promise.all([
    initializeWorkspaceRegistry('team'),
    initializeWorkspaceRegistry('team'),
  ])
  expect(retry).toEqual(first)
  expect(await initializeWorkspaceRegistry('personal')).toEqual(first)

  const team = storage.db.getWorkspaceDatabaseRuntime(workspaceIdForRole(first, 'team'))
  const personal = storage.db.getWorkspaceDatabaseRuntime(workspaceIdForRole(first, 'personal'))
  expect(await team.getDatabase()).toBe(storage.database)
  const personalNotes = storage.repository.createDayRepository(personal)
  const personalSettings = storage.settings.createSettingsRepository(personal)
  expect(await personalNotes.getDay(day)).toBeNull()

  await storage.settings.setSetting('sync.state', 'team settings')
  await personalSettings.setSetting('sync.state', 'personal settings')
  await personalNotes.saveDay(day, 'Private note')
  await personal.flushDatabaseSave()
  expect((await storage.repository.getDay(day))?.contentMd).toBe('Existing team note')

  const personalDatabase = await personal.getDatabase()
  personalDatabase.close()
  storage.database.close()
  vi.resetModules()
  storage = await loadStorage()

  const { loadWorkspaceRegistry } = await import('./workspaceRegistry')
  expect(await loadWorkspaceRegistry()).toEqual(first)
  const personalAfterReload = storage.db.getWorkspaceDatabaseRuntime(first.secondaryId)
  const personalNotesAfterReload = storage.repository.createDayRepository(personalAfterReload)
  try {
    expect((await personalNotesAfterReload.getDay(day))?.contentMd).toBe('Private note')
    expect((await storage.repository.getDay(day))?.contentMd).toBe('Existing team note')
    expect(await storage.settings.getSetting('sync.state')).toBe('team settings')
    expect(await storage.settings.createSettingsRepository(personalAfterReload).getSetting('sync.state')).toBe('personal settings')
  } finally {
    const reopenedPersonalDatabase = await personalAfterReload.getDatabase()
    reopenedPersonalDatabase.close()
  }
})

it('preserves concurrent appends through the original and explicitly bound legacy repositories', async () => {
  const day = '2026-11-28'
  await storage.repository.saveDay(day, 'Existing note')
  const legacy = storage.db.getWorkspaceDatabaseRuntime(storage.db.LEGACY_WORKSPACE_ID)
  const explicit = storage.repository.createDayRepository(legacy)

  await Promise.all([
    storage.repository.appendToDay(day, 'First addition'),
    explicit.appendLineToDay(day, 'Second addition'),
  ])

  expect((await explicit.getDay(day))?.contentMd).toBe('Existing note\n\nFirst addition\nSecond addition')
})

it('saves a valid Personal colour and refuses Team blue', async () => {
  const { initializeWorkspaceRegistry, savePersonalColor, loadWorkspaceRegistry } = await import('./workspaceRegistry')
  await initializeWorkspaceRegistry('personal')

  expect((await savePersonalColor('orange')).personalColor).toBe('orange')
  expect((await loadWorkspaceRegistry())?.personalColor).toBe('orange')
  await expect(savePersonalColor('blue' as never)).rejects.toThrow('Choose one of the Personal colours')
  expect((await loadWorkspaceRegistry())?.personalColor).toBe('orange')
})
