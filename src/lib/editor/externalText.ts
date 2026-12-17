import { EditorSelection, type ChangeSpec, type EditorState, type TransactionSpec } from '@codemirror/state'
import { alignLines } from '../lineAlignment'

// Turns the editor's text into `next`, changing only what differs and keeping
// each cursor at its place in the line it is on, wherever that line goes.
export const showText = (state: EditorState, next: string): TransactionSpec => {
  const { doc } = state
  const after = state.toText(next)
  const text = after.toString()
  const shown = doc.toString()
  const edits: { from: number; to: number; insert: string }[] = []
  const replace = (from: number, to: number, start: number, end: number) => {
    while (from < to && start < end && shown[from] === text[start]) { from++; start++ }
    while (from < to && start < end && shown[to - 1] === text[end - 1]) { to--; end-- }
    if (from < to || start < end) edits.push({ from, to, insert: text.slice(start, end) })
  }

  const moved = new Map<number, number>()
  let from = 0
  let start = 0
  for (const [i, j] of alignLines(shown.split('\n'), text.split('\n'))) {
    const line = doc.line(i + 1)
    const nextLine = after.line(j + 1)
    replace(from, line.from, start, nextLine.from)
    replace(line.from, line.to, nextLine.from, nextLine.to)
    moved.set(i + 1, j + 1)
    from = line.to
    start = nextLine.to
  }
  replace(from, doc.length, start, text.length)

  const changes = state.changes(edits satisfies ChangeSpec)
  // A line added right at the cursor goes above or below its line, so the
  // position alone does not say on which side of it the cursor belongs.
  const move = (position: number) => {
    const target = moved.get(doc.lineAt(position).number)
    const mapped = changes.mapPos(position, -1)
    if (target === undefined) return mapped
    const line = after.line(target)
    return Math.min(line.to, Math.max(line.from, mapped))
  }
  return {
    changes,
    selection: EditorSelection.create(
      state.selection.ranges.map((range) => EditorSelection.range(move(range.anchor), move(range.head))),
      state.selection.mainIndex,
    ),
  }
}
