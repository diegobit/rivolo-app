import * as legacyDatabase from './db'
import type { DatabaseRuntime } from './db'
import { dayFtsRowid, executeSql, queryFirstRow, type RivoloDatabase } from './sqliteRuntime'
import { getPendingEditorDayIds } from './pendingEditorSaves'
import { decodeNotebookDay } from './notebookDays'
import * as legacySettings from './settingsRepository'
import { SYNC_PROVIDER_LABELS, type SyncProviderId } from './syncState'
import { emitDailyEventQueued } from './workspaceEvents'
import { LEGACY_WORKSPACE_ID } from './workspaceIds'

export type NotebookTarget = {
  provider: SyncProviderId
  folder: string
  account: string | null
  generation: number
}
export type TargetGuard = (db: RivoloDatabase, target: NotebookTarget) => void
export type DailyState = {
  dayId: string; item: string | null; eTag: string | null; baseline: string | null
  uploadedHash: string | null; localRevision: number; deleted: boolean
  error?: string | null
  // The person chose this device's copy, but its upload is not confirmed. The
  // ordinary sync keeps both copies until the choice is made again.
  keepDevice?: true
  deleteUncertain?: true | { ref: string; revision: string }
  // Written before an upload: the hash sent and the local document it was
  // merged from. If the reply is lost, the next pass recognises its own upload.
  pending?: { hash: string; base: string; remoteRevision?: string; remoteRef?: string; createRef?: string; applied?: { uploaded: string; previous: string; submitted: string } } | null
}
export const freshDailyState = (dayId: string): DailyState =>
  ({ dayId, item: null, eTag: null, baseline: null, uploadedHash: null, localRevision: 0, deleted: false })
export type DayChange = { dayId: string; revision: number; deleted: boolean }
export const targetKey = (target: NotebookTarget) => JSON.stringify([target.provider, target.account, target.folder])

// What other devices are told after this one changes a cloud notebook. Only
// identifiers: never note text, author names or credentials.
export type DailyEvent =
  | { type: 'day-changed'; dayId: string; item: string; revision: string; deleted?: true }
  | { type: 'inventory-invalidated'; revision: string }
export type OutboxEntry = { item: string; value: string; event: DailyEvent }
// During a long relay outage, one request to check every day replaces more
// notices than this.
export const MAX_QUEUED_EVENTS = 50
const WHOLE_NOTEBOOK = 'inventory'

const queueDailyEventInDatabase = (db: RivoloDatabase, target: NotebookTarget, event: DailyEvent) => {
  const context = targetKey(target)
  const write = (item: string, value: DailyEvent) =>
    executeSql(db, 'INSERT INTO onedrive_outbox VALUES (?, ?, ?) ON CONFLICT(context, item) DO UPDATE SET value = excluded.value',
      [context, item, JSON.stringify(value)])
  const others = queryFirstRow<{ total: number; whole: number | null }>(db,
    'SELECT COUNT(*) AS total, SUM(item = ?) AS whole FROM onedrive_outbox WHERE context = ? AND item != ?',
    [WHOLE_NOTEBOOK, context, event.type === 'day-changed' ? event.item : WHOLE_NOTEBOOK])
  if (event.type === 'day-changed' && !others?.whole && (others?.total ?? 0) < MAX_QUEUED_EVENTS) {
    write(event.item, event)
    return
  }
  // A new revision each time, so finishing an earlier send cannot clear it.
  executeSql(db, 'DELETE FROM onedrive_outbox WHERE context = ?', [context])
  write(WHOLE_NOTEBOOK, event.type === 'day-changed' ? { type: 'inventory-invalidated', revision: crypto.randomUUID() } : event)
}

export const writeDailyStateInDatabase = (db: RivoloDatabase, target: NotebookTarget, state: DailyState) => {
  executeSql(db, 'INSERT INTO onedrive_daily_state VALUES (?, ?, ?, ?, ?) ON CONFLICT(target, day_id) DO UPDATE SET revision = excluded.revision, value = excluded.value, error = excluded.error',
    [targetKey(target), state.dayId, state.localRevision, JSON.stringify(state), state.error ?? null])
}

export const writeDayInDatabase = (db: RivoloDatabase, id: string, content: string | null) => {
  const day = content === null ? null : decodeNotebookDay(content, id)
  if (!day) executeSql(db, 'DELETE FROM days WHERE day_id = ?', [id])
  else {
    executeSql(db, 'INSERT INTO days VALUES (?, ?, ?, ?, ?) ON CONFLICT(day_id) DO UPDATE SET human_title = excluded.human_title, content_md = excluded.content_md, updated_at = excluded.updated_at',
      [id, day.humanTitle, day.contentMd, Date.now(), Date.now()])
  }
  if (db.selectValue("SELECT name FROM sqlite_master WHERE name = 'days_fts'")) {
    const rowid = dayFtsRowid(id)
    executeSql(db, 'DELETE FROM days_fts WHERE rowid = ?', [rowid])
    if (day) {
      executeSql(db, 'INSERT INTO days_fts (rowid, day_id, human_title, content_md) VALUES (?, ?, ?, ?)', [
        rowid, id, day.humanTitle, day.contentMd,
      ])
    }
  }
}

export type NotebookProgress = { inventoryComplete: boolean; loaded: number; total: number; lastReconciledAt: number | null; completedOnce?: boolean }

type DailyDatabase = Pick<DatabaseRuntime, 'flushDatabaseSave' | 'queryAll' | 'queryOne' | 'runAtomicDatabaseMutation'>
type DailySettings = Pick<typeof legacySettings, 'getJsonSetting' | 'setJsonSetting'>

export const createDailySyncState = (
  database: DailyDatabase,
  settings: DailySettings,
  pendingEditorDays: () => ReadonlySet<string>,
  options: {
    markOtherProvidersDirty?: (db: RivoloDatabase, active: SyncProviderId) => void
    onProgress?: (target: NotebookTarget) => void
    onEventQueued?: () => void
  } = {},
) => {
  const { flushDatabaseSave, queryAll, queryOne, runAtomicDatabaseMutation } = database
  const { getJsonSetting, setJsonSetting } = settings
  const getDayChange = async (dayId: string): Promise<DayChange> => {
    const row = await queryOne<{ revision: number; deleted: number }>('SELECT revision, deleted FROM onedrive_day_changes WHERE day_id = ?', [dayId])
    return { dayId, revision: row?.revision ?? 0, deleted: Boolean(row?.deleted) }
  }
  // One SQLite read captures both tombstones and days with no journal row yet.
  const snapshotDayRevisions = async () => {
    const rows = await queryAll<{ day_id: string; revision: number }>(`
      SELECT day_id, revision FROM onedrive_day_changes
      UNION ALL SELECT day_id, 0 FROM days WHERE day_id NOT IN (SELECT day_id FROM onedrive_day_changes)`)
    return new Map(rows.map(({ day_id, revision }) => [day_id, revision]))
  }
  const getDailyState = async (target: NotebookTarget, dayId: string): Promise<DailyState | null> => {
    const row = await queryOne<{ value: string }>('SELECT value FROM onedrive_daily_state WHERE target = ? AND day_id = ?', [targetKey(target), dayId])
    return row ? JSON.parse(row.value) as DailyState : null
  }
  const listDailyStateIds = async (target: NotebookTarget) =>
    (await queryAll<{ day_id: string }>('SELECT day_id FROM onedrive_daily_state WHERE target = ?', [targetKey(target)])).map((row) => row.day_id)
  const listDailyStates = async (target: NotebookTarget) => {
    const rows = await queryAll<{ value: string }>('SELECT value FROM onedrive_daily_state WHERE target = ?', [targetKey(target)])
    return rows.map((row) => JSON.parse(row.value) as DailyState)
  }
  const writeDailyState = async (target: NotebookTarget, state: DailyState, guard?: TargetGuard) => {
    const rejected = await runAtomicDatabaseMutation((db) => {
      try {
        guard?.(db, target)
      } catch (error) {
        // A rebind rejects the sync write without indicating a storage failure.
        return { error }
      }
      writeDailyStateInDatabase(db, target, state)
      return null
    }, { shouldMarkChanged: (result) => result === null })
    if (rejected) throw rejected.error
  }
  const markKeepDevice = async (target: NotebookTarget, assertTargetInDatabase: TargetGuard, dayIds: string[]) => {
    const states = new Map((await listDailyStates(target)).map((state) => [state.dayId, state]))
    await runAtomicDatabaseMutation((db) => {
      assertTargetInDatabase(db, target)
      for (const dayId of dayIds) {
        writeDailyStateInDatabase(db, target, { ...states.get(dayId) ?? freshDailyState(dayId), keepDevice: true })
      }
    })
    await persistDailyCheckpoint()
  }
  const listDailyErrors = async (target: NotebookTarget) =>
    (await queryAll<{ error: string }>('SELECT error FROM onedrive_daily_state WHERE target = ? AND error IS NOT NULL', [targetKey(target)])).map((row) => row.error)
  const listDirtyDays = async (target: NotebookTarget): Promise<DayChange[]> => {
    const rows = await queryAll<{ day_id: string; revision: number; deleted: number }>(`
      SELECT c.day_id, c.revision, c.deleted FROM onedrive_day_changes c
      LEFT JOIN onedrive_daily_state s ON s.day_id = c.day_id AND s.target = ?
      WHERE c.revision != COALESCE(s.revision, 0) ORDER BY c.day_id DESC`, [targetKey(target)])
    return rows.map((row) => ({ dayId: row.day_id, revision: row.revision, deleted: Boolean(row.deleted) }))
  }
  // completedOnce stays true after the first complete download of this notebook,
  // while inventoryComplete drops to false during every later full check.
  const progressKey = (target: NotebookTarget) => `${target.provider}.progress:${targetKey(target)}`

  const getNotebookProgress = async (target: NotebookTarget): Promise<NotebookProgress> => {
    const stored = await getJsonSetting<NotebookProgress>(progressKey(target)) ?? { inventoryComplete: false, loaded: 0, total: 0, lastReconciledAt: null }
    return { ...stored, completedOnce: Boolean(stored.completedOnce || stored.inventoryComplete) }
  }
  const setNotebookProgress = async (target: NotebookTarget, progress: NotebookProgress) => {
    const value = { ...progress, completedOnce: progress.inventoryComplete || (await getNotebookProgress(target)).completedOnce }
    // Progress is a display hint rewritten per day during a full pull; saving the
    // whole database for each update would make large pulls much slower.
    await setJsonSetting(progressKey(target), value, { durable: false })
    options.onProgress?.(target)
  }

  const persistDailyCheckpoint = flushDatabaseSave

  // The event shares the checkpoint's transaction and save: a restart can
  // announce a finished upload again, but never has to repeat the upload.
  const commitDailyCheckpoint = async (target: NotebookTarget, assertTargetInDatabase: TargetGuard, state: DailyState, event?: DailyEvent) => {
    await runAtomicDatabaseMutation((db) => {
      assertTargetInDatabase(db, target)
      writeDailyStateInDatabase(db, target, state)
      if (event) queueDailyEventInDatabase(db, target, event)
    })
    await persistDailyCheckpoint()
    if (event) options.onEventQueued?.()
  }
  const readDailyOutbox = async (target: NotebookTarget): Promise<OutboxEntry[]> =>
    (await queryAll<{ item: string; value: string }>('SELECT item, value FROM onedrive_outbox WHERE context = ? ORDER BY rowid', [targetKey(target)]))
      .map(({ item, value }) => ({ item, value, event: JSON.parse(value) as DailyEvent }))
  // Keeps an entry that was replaced while its older version was being sent.
  // Saved with the next scheduled write: losing it only repeats a notice.
  const acknowledgeDailyEvent = async (target: NotebookTarget, { item, value }: OutboxEntry) => {
    await runAtomicDatabaseMutation((db) => {
      executeSql(db, 'DELETE FROM onedrive_outbox WHERE context = ? AND item = ? AND value = ?', [targetKey(target), item, value])
    })
  }
  const applyDailyDocument = async (target: NotebookTarget, assertTargetInDatabase: TargetGuard, id: string, content: string | null, sourceRevision: number, checkpoint: DailyState) => {
    return runAtomicDatabaseMutation((db) => {
      assertTargetInDatabase(db, target)
      const change = queryFirstRow<{ revision: number }>(db, 'SELECT revision FROM onedrive_day_changes WHERE day_id = ?', [id])
      if (pendingEditorDays().has(id) || (change?.revision ?? 0) !== sourceRevision) throw new Error(`${SYNC_PROVIDER_LABELS[target.provider]} ${id}: local edits are waiting to be reconciled.`)
      writeDayInDatabase(db, id, content)
      options.markOtherProvidersDirty?.(db, target.provider)
      const revision = queryFirstRow<{ revision: number }>(db, 'SELECT revision FROM onedrive_day_changes WHERE day_id = ?', [id])?.revision ?? 0
      writeDailyStateInDatabase(db, target, { ...checkpoint, localRevision: revision, error: null })
      return revision
    })
  }

  return {
    getDayChange, snapshotDayRevisions,
    getDailyState,
    listDailyStateIds,
    listDailyStates,
    writeDailyState,
    markKeepDevice,
    listDailyErrors,
    listDirtyDays,
    getNotebookProgress,
    setNotebookProgress,
    persistDailyCheckpoint,
    commitDailyCheckpoint,
    readDailyOutbox,
    acknowledgeDailyEvent,
    applyDailyDocument,
  }
}

export const {
  getDayChange, snapshotDayRevisions,
  getDailyState,
  listDailyStateIds,
  listDailyStates,
  writeDailyState,
  markKeepDevice,
  listDailyErrors,
  listDirtyDays,
  getNotebookProgress,
  setNotebookProgress,
  persistDailyCheckpoint,
  commitDailyCheckpoint,
  readDailyOutbox,
  acknowledgeDailyEvent,
  applyDailyDocument,
} = createDailySyncState(legacyDatabase, legacySettings, () => getPendingEditorDayIds(), {
  onProgress: (target) => {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new Event(`rivolo:${target.provider}-progress`))
    }
  },
  onEventQueued: () => emitDailyEventQueued(LEGACY_WORKSPACE_ID),
})
