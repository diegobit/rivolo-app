import { mergeNotebook, mergeUnits } from './notebookMerge'
import { textLines } from './sequenceDiff'
import { alignLineAttribution, readNotebookAttribution, writeNotebookAttribution, type NotebookAttribution } from './oneDriveBlame'

// The same merge as every other provider, keeping who wrote each line.
export const mergeOneDriveNotebooksWithAuthors = async (base: string, local: string, remote: string) => {
  const [baseAuthors, localAuthors, remoteAuthors] = await Promise.all([
    readNotebookAttribution(base), readNotebookAttribution(local), readNotebookAttribution(remote),
  ])
  const authors: NotebookAttribution = new Map([...remoteAuthors, ...localAuthors])
  const content = mergeNotebook(base, local, remote, (id, before, ours, theirs) => {
    // Both copies hold the same text. The cloud copy already says who wrote it;
    // without a shared baseline, the local copy would claim every line.
    if (ours === theirs && remoteAuthors.has(id)) { authors.set(id, remoteAuthors.get(id)!); return ours }
    if (!remoteAuthors.has(id)) remoteAuthors.set(id, alignLineAttribution(before, theirs, baseAuthors.get(id) ?? [], { author: null, date: null }))
    if (ours === theirs || theirs === before) { authors.set(id, localAuthors.get(id) ?? []); return ours }
    if (ours === before) { authors.set(id, remoteAuthors.get(id) ?? []); return theirs }
    const units = mergeUnits(textLines(before), textLines(ours), textLines(theirs))
    const sources = { base: baseAuthors.get(id), local: localAuthors.get(id), remote: remoteAuthors.get(id) }
    authors.set(id, units.map((unit) => sources[unit.side]?.[unit.index] ?? { author: null, date: null }))
    return units.map((unit) => unit.text).join('\n')
  })
  return writeNotebookAttribution(content, authors)
}
