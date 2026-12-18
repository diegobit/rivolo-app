import { getDay, listAllDays } from './dayRepository'
import { saveRollbackBackup, exportMarkdownFromDb } from './importExport'
import { getPendingEditorDayIds } from './pendingEditorSaves'
import { encodeNotebookDay, decodeNotebookDay, type DailyRemoteFile } from './notebookDays'
import { mergeNotebooks } from './notebookMerge'
import { annotateLocalNotebook } from './oneDriveBlame'
import { mergeOneDriveNotebooksWithAuthors } from './oneDriveMerge'
import { markSyncLocalDirty } from './syncDirty'
import { hashSyncContent } from './syncHash'
import { DailyPushError, SYNC_PROVIDER_LABELS, type SyncProviderId } from './syncState'
import { getDailyState, getDayChange, snapshotDayRevisions, listDirtyDays, listDailyStateIds, listDailyErrors, commitDailyCheckpoint,
  getNotebookProgress, setNotebookProgress, targetKey, applyDailyDocument, writeDailyState, markKeepDevice, freshDailyState, type DailyEvent, type DailyState, type NotebookTarget, type TargetGuard } from './dailySyncState'
import type { SyncPullOptions, SyncPushResult } from './sync'

const emptyBase = (id: string, title?: string) => encodeNotebookDay({ dayId: id, humanTitle: title ?? '', contentMd: '' })
// A successful write must return the exact revision of the submitted content.
// Providers that cannot confirm that guarantee must report a failed write;
// the engine keeps the pending upload and does not advance the checkpoint.
export type DailySyncDriver<File extends DailyRemoteFile> = {
  provider: SyncProviderId
  durablePending?: boolean
  // Store who wrote each line with the day. Without it, documents are exactly
  // the notebook's Markdown.
  attribution?: boolean
  // Requests a full listing of these days takes, when not one page per 1,000 files.
  listingRequests?(dayIds: string[]): number
  protectChangedDeletion?: boolean
  findByRef?(folder: string, dayId: string, ref: string, reservation?: boolean): Promise<File | null>
  uncertainDeletion?(error: unknown): { ref: string; revision: string } | undefined
  verifyDeletion?(ref: string, expected: string): Promise<'done' | 'retry' | 'review'>
  recoverLostUpload?(head: File, previous: string, hash: string, current: string): Promise<string | null>
  recoverRace?(head: File, uploaded: string, previous: string, submitted: string, current: string): Promise<string>
  assertTarget(target: NotebookTarget): Promise<void>
  assertTargetInDatabase: TargetGuard
  accountName(): Promise<string | null>
  updateSummary(dirty: boolean): Promise<unknown>
  inventory(folder: string): Promise<Map<string, File>>
  stat(folder: string, dayId: string): Promise<File | null>
  exists(ref: string): Promise<boolean>
  assertFolder(folder: string): Promise<void>
  download(file: File, dayId: string): Promise<string>
  prepareWrite(folder: string, dayId: string, current: File | null, createRef?: string): Promise<((content: string, beforeCommit: () => Promise<void>, rememberUpload?: (file: File, previous: string, content: string) => Promise<void>) => Promise<File & { content?: string }>) & { createRef?: string }>
  recoverPending?(file: File, previousRevision: string, content: string): Promise<string>
  remove(file: File, beforeCommit: () => Promise<void>): Promise<void>
  isConflict(error: unknown): boolean
}

export type DailySyncStorage = Pick<ReturnType<typeof import('./dailySyncState').createDailySyncState>,
  | 'getDailyState' | 'getDayChange' | 'snapshotDayRevisions' | 'listDirtyDays' | 'listDailyStateIds'
  | 'listDailyErrors' | 'commitDailyCheckpoint' | 'getNotebookProgress'
  | 'setNotebookProgress' | 'applyDailyDocument' | 'writeDailyState' | 'markKeepDevice'
> & {
  getDay: typeof getDay
  listAllDays: typeof listAllDays
  saveRollbackBackup: typeof saveRollbackBackup
  exportMarkdownFromDb: typeof exportMarkdownFromDb
  getPendingEditorDayIds: typeof getPendingEditorDayIds
}

const legacyDailySyncStorage = (provider: SyncProviderId): DailySyncStorage => ({
  getDay: (dayId) => getDay(dayId),
  listAllDays: () => listAllDays(),
  saveRollbackBackup: (markdown) => saveRollbackBackup(markdown),
  exportMarkdownFromDb: () => exportMarkdownFromDb(),
  getPendingEditorDayIds: () => getPendingEditorDayIds(),
  getDailyState, getDayChange, snapshotDayRevisions, listDirtyDays, listDailyStateIds, listDailyErrors, commitDailyCheckpoint,
  getNotebookProgress, setNotebookProgress, writeDailyState, markKeepDevice,
  applyDailyDocument: async (...args) => {
    const revision = await applyDailyDocument(...args)
    await markSyncLocalDirty([args[2]], { excludeProvider: provider })
    return revision
  },
})

export const createDailySync = <File extends DailyRemoteFile>(
  driver: DailySyncDriver<File>,
  storage: DailySyncStorage = legacyDailySyncStorage(driver.provider),
) => {
  const {
    getDay, listAllDays, saveRollbackBackup, exportMarkdownFromDb, getPendingEditorDayIds,
    getDailyState, getDayChange, snapshotDayRevisions, listDirtyDays, listDailyStateIds, listDailyErrors, commitDailyCheckpoint,
    getNotebookProgress, setNotebookProgress, applyDailyDocument, writeDailyState, markKeepDevice,
  } = storage
  const label = SYNC_PROVIDER_LABELS[driver.provider]
  const assertTarget = driver.assertTarget
  const deferredByTarget = new Map<string, Set<string>>()
  const deferredFor = (target: NotebookTarget) => {
    const key = targetKey(target)
    if (!deferredByTarget.has(key)) deferredByTarget.set(key, new Set())
    return deferredByTarget.get(key)!
  }
  const encodeLocal = async (day: NonNullable<Awaited<ReturnType<typeof getDay>>>, baseline: string | null) => {
    const text = encodeNotebookDay(day)
    return driver.attribution
      ? annotateLocalNotebook(text, baseline ?? emptyBase(day.dayId, day.humanTitle), await driver.accountName(), day.updatedAt)
      : text
  }
  const merge = driver.attribution ? mergeOneDriveNotebooksWithAuthors : mergeNotebooks
  const unresolvedChoice = (id: string) => new Error(`${label} ${id}: keeping this device's copy did not finish, and the cloud copy is different. Both copies are kept. Choose the cloud version or keep this device's days in ${label} settings.`)
  const assertDayUnchanged = async (target: NotebookTarget, id: string, revision: number) => {
    await assertTarget(target)
    if (getPendingEditorDayIds().has(id) || (await getDayChange(id)).revision !== revision) {
      throw new Error(`${label} ${id}: local edits are waiting to be reconciled.`)
    }
  }
  // One whole-notebook backup per sync pass, taken before the first day is
  // replaced. Restoring a backup replaces every note, so a backup holding a
  // single day would be unsafe to restore, and one per day would push the
  // earlier backups out of the retained list.
  type PassBackup = () => Promise<void>
  const createPassBackup = (): PassBackup => {
    let saved: Promise<void> | null = null
    return () => saved ??= (async () => { await saveRollbackBackup(await exportMarkdownFromDb()) })()
  }
  const applyDay = async (target: NotebookTarget, id: string, content: string | null, revision: number, state: DailyState, backup: PassBackup) => {
    const current = await getDay(id)
    if (current) await backup()
    await assertDayUnchanged(target, id, revision)
    return applyDailyDocument(target, driver.assertTargetInDatabase, id, content, revision, state)
  }
  const readRemote = async (item: File, id: string) => {
    const text = await driver.download(item, id)
    decodeNotebookDay(text, id)
    return text
  }
  const checkpoint = async (target: NotebookTarget, state: DailyState, event?: DailyEvent) => {
    await commitDailyCheckpoint(target, driver.assertTargetInDatabase, { ...state, error: null, pending: null, deleteUncertain: undefined, keepDevice: undefined }, event)
  }
  const recordFailure = async (target: NotebookTarget, id: string, error: unknown) => {
    await assertTarget(target)
    const state = await getDailyState(target, id) ?? freshDailyState(id)
    const deleteUncertain = driver.uncertainDeletion?.(error)
    await commitDailyCheckpoint(target, driver.assertTargetInDatabase, { ...state, error: error instanceof Error ? error.message : `${label} daily sync failed.`,
      ...(deleteUncertain ? { deleteUncertain } : {}) })
  }

  type PullGuard = { revisions?: Map<string, number>; drafts?: Set<string>; skipDirty?: boolean }
  const reconcileDay = async (
    target: NotebookTarget, id: string, mode: 'pull' | 'push', force: boolean,
    known: File | null | undefined, backup: PassBackup, pull?: PullGuard,
  ) => {
    const deferred = deferredFor(target)
    if (pull?.drafts?.has(id) || getPendingEditorDayIds().has(id)) { deferred.add(id); return { uploaded: false, applied: false } }
    deferred.delete(id)
    const stored = await getDailyState(target, id) ?? freshDailyState(id)
    // Reaching a point with nothing left to do means an earlier failure for
    // this day is resolved, even though no checkpoint is otherwise written.
    const settled = async () => {
      const { keepDevice, ...state } = stored
      if (stored.error) await commitDailyCheckpoint(target, driver.assertTargetInDatabase, { ...state, error: null })
      // Many days can settle at once. If this write is lost, the next pass
      // finds the copies equal and settles them again.
      else if (keepDevice) await writeDailyState(target, state, driver.assertTargetInDatabase)
      return { uploaded: false, applied: false }
    }
    const change = await getDayChange(id)
    // A force pull only replaces the revisions present when the pass began.
    // applyDailyDocument checks this same revision again inside the transaction.
    if (pull?.revisions && change.revision !== (pull.revisions.get(id) ?? 0)) {
      deferred.add(id)
      return { uploaded: false, applied: false }
    }
    if (pull?.skipDirty && (change.revision !== stored.localRevision || stored.pending || stored.keepDevice)) {
      return { uploaded: false, applied: false, skipped: true }
    }
    const local = await getDay(id)
    let uploaded = false
    let applied = false
    let appliedRevision = change.revision
    let observedMissing = false
    for (let attempt = 0; attempt < 3; attempt++) {
      await assertTarget(target)
      let remote = attempt === 0 && known !== undefined ? known : await driver.stat(target.folder, id)
      const createRef = stored.pending?.createRef
      if (createRef && remote?.ref !== createRef) {
        const reserved = await driver.findByRef?.(target.folder, id, createRef, true)
        if (reserved && remote) throw new Error(`${label} has more than one file for ${id}. Keep the merged copy and move the extra file out of the notebook.`)
        remote ??= reserved ?? null
      }
      if (!remote && stored.item && !stored.deleted) {
        remote = await driver.findByRef?.(target.folder, id, stored.item) ?? null
      }
      if (!remote) observedMissing = true
      if (stored.item && remote && remote.ref !== stored.item) {
        // A replacement at the same valid path is reconciled from its content.
        if (await driver.exists(stored.item)) throw new Error(`${label} ${id}: the original file moved. Check the notebook folder.`)
      }
      if (!remote && stored.item && !stored.deleted) {
        const old = await driver.exists(stored.item)
        if (old) throw new Error(`${label} ${id}: file moved or renamed. Restore its path before syncing.`)
      }
      const dirty = change.revision !== stored.localRevision
      const sameRevision = remote && remote.ref === stored.item && remote.revision === stored.eTag
      // An unfinished keep-device choice is safe to continue only where the
      // cloud holds nothing this device has not already seen.
      const unfinishedChoice = stored.keepDevice && !force
      if (unfinishedChoice && (change.deleted && dirty
        ? remote && !sameRevision && !stored.deleteUncertain
        : !remote && local && stored.item && !stored.deleted)) throw unresolvedChoice(id)
      // A tombstone or a different file at the same path does not authorize
      // deleting the replacement. Only a proven pending creation is ours.
      const unknownRemote = remote && (stored.deleted || remote.ref !== stored.item) &&
        (remote.ref !== stored.pending?.createRef || !change.deleted || !dirty ||
          await hashSyncContent(await readRemote(remote, id)) !== stored.pending.hash)
      if (change.deleted && dirty && !(force && mode === 'pull') && !unknownRemote) {
        if (!force && stored.deleteUncertain) {
          const uncertain = stored.deleteUncertain
          const ref = uncertain === true ? stored.item : uncertain.ref
          const revision = uncertain === true ? stored.eTag : uncertain.revision
          const verification = ref && revision && await driver.verifyDeletion?.(ref, revision)
          if (!verification || verification === 'review' || verification === 'retry' && !remote) {
            throw new Error(stored.error ?? `${label} could not verify the deletion of ${id}.`)
          }
          uploaded = verification === 'done'
        }
        if (!force && driver.protectChangedDeletion && remote && remote.revision !== stored.eTag) {
          const previous = stored.pending
          const cloud = previous ? await readRemote(remote, id) : null
          if (!previous || !cloud || await hashSyncContent(cloud) !== previous.hash) {
            throw new Error(`${label} ${id} changed after you last synced. Review the cloud copy before retrying the deletion.`)
          }
          const applied = previous.applied
          const verified = applied && driver.recoverRace
            ? await driver.recoverRace(remote, applied.uploaded, applied.previous, applied.submitted, cloud)
            : previous.remoteRevision && driver.recoverPending
              ? await driver.recoverPending(remote, previous.remoteRevision, cloud) : cloud
          if (await hashSyncContent(verified) !== previous.hash) {
            throw new Error(`${label} ${id} has a concurrent edit. Review the cloud copy before retrying the deletion.`)
          }
        }
        if (remote && !uploaded) {
          // Fetch and validate before deletion; a local explicit deletion wins
          // against an edit but never removes an unrelated or malformed document.
          await readRemote(remote, id)
          try { await driver.remove(remote, () => assertDayUnchanged(target, id, change.revision)) }
          catch (error) {
            if (!driver.isConflict(error)) throw error
            if (force) throw unresolvedChoice(id)
            continue
          }
          uploaded = true
        }
        // Also announced when the file is already gone: an earlier deletion may
        // have reached the cloud without its reply reaching this device.
        const removed = remote ? remote.ref : stored.deleted ? null : stored.item
        await checkpoint(target, { ...stored, item: remote ? remote.ref : stored.item, eTag: null, baseline: null, uploadedHash: null, localRevision: change.revision, deleted: true },
          removed ? { type: 'day-changed', dayId: id, item: removed, revision: crypto.randomUUID(), deleted: true } : undefined)
        return { uploaded, applied }
      }
      if (!remote) {
        if (force ? mode === 'pull' : stored.item && !dirty) {
          // Already recorded as deleted: nothing to apply or save again.
          if (!local && !dirty && stored.deleted && !stored.eTag && !stored.baseline) return settled()
          if (local) {
            // Both lookups answer "not found" when the notebook folder itself
            // was deleted or access was revoked. Confirm the folder is still
            // there before treating this as one deleted day.
            await driver.assertFolder(target.folder)
            appliedRevision = await applyDay(target, id, null, change.revision, { ...stored, baseline: null, eTag: null, deleted: true }, backup)
            applied = true
          }
          await checkpoint(target, { ...stored, eTag: null, baseline: null, localRevision: appliedRevision, deleted: true })
          return { uploaded, applied }
        }
        if (!local || mode === 'pull' && !dirty || stored.deleted && !dirty) return settled()
        // A local edit or an explicit keep-device choice recreates this day.
        if (force && stored.item) await driver.assertFolder(target.folder)
      }
      if (!local && !remote) return settled()
      if (sameRevision && !stored.pending && !dirty && stored.baseline && !(force && mode === 'pull')) return settled()
      const observedText = remote ? (sameRevision && stored.baseline && stored.uploadedHash === await hashSyncContent(stored.baseline)
        ? stored.baseline : await readRemote(remote, id)) : null
      // The remote file is this device's own upload whose reply or checkpoint
      // was lost: merge from the local document that upload was built from, so
      // lines it already contains are not added a second time.
      let recoveredUpload = stored.pending && observedText && stored.pending.hash === await hashSyncContent(observedText)
      let remoteText = observedText
      if (observedText && remote && stored.pending?.applied) {
        const { uploaded, previous, submitted } = stored.pending.applied
        remoteText = await driver.recoverRace?.(remote, uploaded, previous, submitted, observedText) ?? observedText
      } else if (recoveredUpload && remote && stored.pending?.remoteRevision && remote.revision !== stored.pending.remoteRevision) {
        remoteText = await driver.recoverPending?.(remote, stored.pending.remoteRevision, observedText!) ?? observedText
      } else if (observedText && remote && stored.pending?.remoteRevision &&
          remote.ref === (stored.pending.remoteRef ?? stored.item) && remote.revision !== stored.pending.remoteRevision) {
        const recovered = await driver.recoverLostUpload?.(remote, stored.pending.remoteRevision, stored.pending.hash, observedText)
        if (recovered != null) {
          recoveredUpload = true
          remoteText = recovered
        }
      }
      if (unfinishedChoice && local && remoteText && !recoveredUpload && !stored.pending?.applied &&
          !(sameRevision && remoteText === stored.baseline)) {
        const cloud = decodeNotebookDay(remoteText, id)
        if (cloud.contentMd !== local.contentMd || cloud.humanTitle !== local.humanTitle) throw unresolvedChoice(id)
      }
      const baseline = recoveredUpload ? stored.pending!.base : stored.baseline
      if (!force && !baseline && !observedMissing && local && remoteText) {
        const cloud = decodeNotebookDay(remoteText, id)
        // On a device that already downloaded the whole notebook, a day without
        // a baseline was created on both sides since: combine them from an empty
        // base. A first sync against unknown notes still needs an explicit choice.
        if ((cloud.contentMd !== local.contentMd || cloud.humanTitle !== local.humanTitle) && !(await getNotebookProgress(target)).completedOnce) {
          throw new Error(`${label} ${id}: this folder contains different notes without a shared baseline. Choose the cloud version or keep this device's days in ${label} settings.`)
        }
      }
      // A chosen copy without a shared baseline keeps the authors of the lines
      // it has in common with the cloud copy it replaces.
      const localText = local ? await encodeLocal(local, baseline ?? (force ? remoteText : null)) : null
      let merged = remoteText ?? localText!
      if (force) merged = mode === 'pull' ? remoteText! : localText ?? remoteText!
      else if (localText && remoteText) merged = await merge(baseline ?? emptyBase(id), localText, remoteText)
      else if (mode === 'pull' && remoteText) merged = remoteText
      decodeNotebookDay(merged, id)
      if (observedText !== merged && (mode === 'push' || dirty)) {
        const write = await driver.prepareWrite(target.folder, id, remote, stored.pending?.createRef)
        let hash = await hashSyncContent(merged)
        await assertTarget(target)
        const pendingState = {
          ...(await getDailyState(target, id) ?? stored),
          pending: { hash, base: localText ?? merged, ...(driver.recoverPending && remote ? { remoteRevision: remote.revision, remoteRef: remote.ref } : {}),
            ...(write.createRef ? { createRef: write.createRef } : {}),
            ...(stored.pending?.applied ? { applied: stored.pending.applied } : {}) },
        }
        if (driver.durablePending) await commitDailyCheckpoint(target, driver.assertTargetInDatabase, pendingState)
        else await writeDailyState(target, pendingState, driver.assertTargetInDatabase)
        let result: File & { content?: string }
        const rememberUpload = driver.recoverRace ? async (file: File, previous: string, submitted: string) => {
          await commitDailyCheckpoint(target, driver.assertTargetInDatabase, {
            ...pendingState,
            pending: { ...pendingState.pending, applied: { uploaded: file.revision, previous, submitted } },
          })
        } : undefined
        try { result = await write(merged, () => assertTarget(target), rememberUpload) }
        catch (error) {
          if (!driver.isConflict(error)) throw error
          // The choice covered the copy read above, not one saved since.
          if (force) throw unresolvedChoice(id)
          continue
        }
        if (result.content !== undefined && result.content !== merged) {
          merged = result.content
          decodeNotebookDay(merged, id)
          hash = await hashSyncContent(merged)
        }
        uploaded = true
        // Until additions reach the editor, the baseline remains its captured
        // local document. The uploaded hash makes the next pass fetch the remote.
        await checkpoint(target, { ...stored, item: result.ref, eTag: result.revision, baseline: localText ?? merged,
          uploadedHash: hash, localRevision: localText === merged ? change.revision : stored.localRevision, deleted: false },
        { type: 'day-changed', dayId: id, item: result.ref, revision: result.revision })
        try {
          await assertDayUnchanged(target, id, change.revision)
          // The upload checkpoint already includes this exact baseline,
          // local revision and outbox event. Only a merge needs another save.
          if (localText === merged) return { uploaded, applied }
          if (!local || decodeNotebookDay(merged, id).contentMd !== local.contentMd || decodeNotebookDay(merged, id).humanTitle !== local.humanTitle) {
            appliedRevision = await applyDay(target, id, merged, change.revision, { ...stored, item: result.ref, eTag: result.revision, baseline: merged, uploadedHash: hash, deleted: false, pending: null }, backup)
            applied = true
          }
          await checkpoint(target, { ...stored, item: result.ref, eTag: result.revision, baseline: merged, uploadedHash: hash,
            localRevision: appliedRevision, deleted: false })
        } catch (error) {
          deferred.add(id)
          await recordFailure(target, id, error)
        }
        return { uploaded, applied }
      }
      // Applying a download is guarded per day, so a draft in another day does
      // not stop catch-up or overwrite its editor.
      await assertDayUnchanged(target, id, change.revision)
      if (!local || decodeNotebookDay(merged, id).contentMd !== local.contentMd || decodeNotebookDay(merged, id).humanTitle !== local.humanTitle) {
        appliedRevision = await applyDay(target, id, merged, change.revision, { ...stored, item: remote ? remote.ref : stored.item, eTag: remote?.revision ?? stored.eTag, baseline: merged, uploadedHash: await hashSyncContent(merged), deleted: false, pending: null }, backup)
        applied = true
      }
      await checkpoint(target, { ...stored, item: remote ? remote.ref : stored.item, eTag: remote?.revision ?? stored.eTag,
        baseline: merged, uploadedHash: await hashSyncContent(merged), localRevision: appliedRevision, deleted: false },
      // This device's own upload, found in the cloud after its reply was lost.
      remote && stored.pending && (recoveredUpload || stored.pending.applied)
        ? { type: 'day-changed', dayId: id, item: remote.ref, revision: remote.revision } : undefined)
      return { uploaded, applied }
    }
    throw new Error(`${label} ${id}: other writers are still updating this day. Sync will retry.`)
  }

  const refreshDailySummary = async (target: NotebookTarget) => {
    await assertTarget(target)
    const dirty = await listDirtyDays(target)
    const errors = await listDailyErrors(target)
    await driver.updateSummary(dirty.length > 0)
    const counts = new Map<string, number>()
    for (const error of errors) counts.set(error, (counts.get(error) ?? 0) + 1)
    return Array.from(counts, ([message, count]) => count > 1 ? `${count} days: ${message}` : message).join(' ')
  }
  const pushDailyNotebook = async (target: NotebookTarget, force = false): Promise<SyncPushResult> => {
    const deferred = deferredFor(target)
    const dirty = await listDirtyDays(target)
    const ids = new Set([...dirty.map((day) => day.dayId), ...deferred])
    if (force) for (const day of await listAllDays()) if (day.contentMd || await getDailyState(target, day.dayId)) ids.add(day.dayId)
    // Recorded before the first upload, so an interrupted pass cannot leave
    // these days to be replaced by the cloud copies they were chosen over.
    if (force && ids.size) await markKeepDevice(target, driver.assertTargetInDatabase, [...ids])
    let uploaded = false, applied = false
    const backup = createPassBackup()
    for (const id of ids) {
      try {
        const result = await reconcileDay(target, id, 'push', force, undefined, backup)
        uploaded ||= result.uploaded
        applied ||= result.applied
      } catch (error) { await recordFailure(target, id, error) }
    }
    const attention = await refreshDailySummary(target)
    if (attention && !uploaded && !applied) throw new DailyPushError(attention)
    return uploaded || applied ? { status: 'pushed', ...(applied ? { localUpdated: true } : {}), ...(attention ? { attention } : {}) } : { status: 'clean' }
  }
  // Keep only a cost hint from the last successful listing, never file
  // metadata. Small batches stay on parallel direct lookups; the other APIs
  // page the entire notebook.
  let lastListing: { key: string; threshold: number } | undefined
  const listRemote = async (target: NotebookTarget) => {
    // If a listing fails, the next targeted retry goes back to direct reads.
    lastListing = undefined
    const files = await driver.inventory(target.folder)
    const requests = driver.listingRequests?.([...files.keys()]) ?? 1 + Math.max(1, Math.ceil(files.size / 1000))
    lastListing = { key: targetKey(target), threshold: Math.max(8, requests * 2) }
    return files
  }

  const pullDailyNotebook = async (target: NotebookTarget, options: SyncPullOptions = {}) => {
    const deferred = deferredFor(target)
    const ids = options.dayIds
    const drafts = options.force ? new Set(getPendingEditorDayIds()) : undefined
    const revisions = options.force ? await snapshotDayRevisions() : undefined
    const guard = { revisions, drafts, skipDirty: options.skipDirty }
    let inventory: Map<string, File | null | undefined>
    if (!ids) {
      inventory = await listRemote(target)
    } else {
      const requested = [...new Set([...ids, ...deferred])]
      if (options.skipDirty) {
        // Reconcile individually after checking for pending writes. A failed
        // lookup must not block other days during error recovery.
        inventory = new Map(requested.map(id => [id, undefined]))
      } else if (lastListing?.key === targetKey(target) && requested.length >= lastListing.threshold) {
        const files = await listRemote(target)
        // Keep the scope of the notification. A missing entry is undefined
        // so reconcileDay checks the path directly before inferring deletion.
        inventory = new Map(requested.map(id => [id, files.get(id)]))
      } else {
        inventory = new Map(await Promise.all(requested.map(async id => [id, await driver.stat(target.folder, id)] as const)))
      }
    }
    const stored = new Set(ids ? [] : await listDailyStateIds(target))
    // Missing entries are checked individually by ID inside reconcileDay. This
    // only runs once every page of the inventory has been acquired successfully.
    const work = new Set([...inventory.keys(), ...stored, ...deferred])
    const sorted = [...work].sort((a, b) => b.localeCompare(a))
    let applied = false, loaded = 0
    const failures: string[] = []
    if (!ids) await setNotebookProgress(target, { inventoryComplete: false, loaded: 0, total: sorted.length, lastReconciledAt: null })
    const backup = createPassBackup()
    if (options.force && !ids) await backup()
    for (const id of sorted) {
      try {
        const known = inventory.has(id) ? inventory.get(id) : null
        const result = await reconcileDay(target, id, 'pull', Boolean(options.force), known, backup, guard)
        applied ||= result.applied
        if (!result.skipped && !deferred.has(id) && !getPendingEditorDayIds().has(id)) loaded++
        if (!ids) await setNotebookProgress(target, { inventoryComplete: false, loaded, total: sorted.length, lastReconciledAt: null })
      } catch (error) {
        await recordFailure(target, id, error)
        failures.push(error instanceof Error ? error.message : `${label} download failed.`)
      }
    }
    if (revisions && !ids && !failures.length) {
      for (const local of await listAllDays()) {
        if (inventory.has(local.dayId) || stored.has(local.dayId)) continue
        const revision = revisions.get(local.dayId)
        if (revision === undefined || drafts?.has(local.dayId) || getPendingEditorDayIds().has(local.dayId) ||
            (await getDayChange(local.dayId)).revision !== revision) {
          deferred.add(local.dayId)
          continue
        }
        const appliedRevision = await applyDay(target, local.dayId, null, revision, { ...freshDailyState(local.dayId), deleted: true }, backup)
        await checkpoint(target, { ...freshDailyState(local.dayId), deleted: true, localRevision: appliedRevision })
        applied = true
      }
    }
    if (!ids) await setNotebookProgress(target, { inventoryComplete: !failures.length && !deferred.size && loaded === sorted.length, loaded, total: sorted.length, lastReconciledAt: Date.now() })
    const attention = await refreshDailySummary(target)
    if (attention && (!options.skipDirty || failures.length)) throw new Error(attention)
    return { status: applied ? 'pulled' as const : 'noop' as const, ...(deferred.size ? { deferredDayIds: [...deferred] } : {}) }
  }

  return { pullDailyNotebook, pushDailyNotebook }
}
