import { getPendingDayDraftIds } from './db'

// Include drafts waiting for the editor's debounce, not just persisted notes.
// Each notebook has its own readers so editing the same date in another
// workspace cannot hold back this notebook's sync.
export const createPendingEditorSaves = (readPendingDrafts: () => string[]) => {
  const readers = new Set<() => string[]>()
  let revision = 0

  return {
    noteEditorChange: () => { revision += 1 },
    getEditorRevision: () => revision,
    getPendingEditorDayIds: () => new Set([...readers].flatMap((read) => read()).concat(readPendingDrafts())),
    registerPendingEditorSaves: (read: () => string[]) => {
      readers.add(read)
      return () => { readers.delete(read) }
    },
  }
}

export const {
  noteEditorChange,
  getEditorRevision,
  getPendingEditorDayIds,
  registerPendingEditorSaves,
} = createPendingEditorSaves(() => getPendingDayDraftIds())
