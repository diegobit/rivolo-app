import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { showText } from './externalText'

// "|" marks the cursor, or both ends of a selection.
const open = (marked: string) => {
  const [before, inside, after] = marked.split('|')
  const anchor = before.length
  return EditorState.create({ doc: marked.replaceAll('|', ''), selection: EditorSelection.single(anchor, after === undefined ? anchor : anchor + inside.length) })
}
const marked = (state: EditorState) => {
  const { from, to, empty } = state.selection.main
  const text = state.doc.toString()
  return empty ? `${text.slice(0, from)}|${text.slice(from)}` : `${text.slice(0, from)}|${text.slice(from, to)}|${text.slice(to)}`
}

describe('text from elsewhere under the cursor', () => {
  it.each([
    ['lines added around its line', 'First local|', 'RemoteXYZ\nFirst local|\nLast'],
    ['lines added around its line, at the start of it', '|First local', 'RemoteXYZ\n|First local\nLast'],
    ['lines added around an empty line', 'Top\n|\nEnd', 'Top\nAbove\n|\nBelow\nEnd'],
    ['separate changes on both sides', 'A\nFirst lo|cal\nB', 'A one\nFirst lo|cal\nNew\nB two'],
    ['its line extended below an added line', 'First local|', 'RemoteXYZ\nFirst local| and more\nLast'],
    ['its line edited before the cursor', 'First local|\nEnd', 'RemoteXYZ\nFirst good local|\nEnd'],
    ['a selection across a new line', 'A\nFi|rst\nSec|ond', 'New\nA\nFi|rst\nMid\nSec|ond\nEnd'],
    ['its line removed', 'A\nFirst| local\nB', 'A\n|B'],
    ['an empty note filled', '|', '|RemoteXYZ\nFirst'],
    ['Windows line endings', 'First local|', 'RemoteXYZ\nFirst local|\nLast'],
  ])('keeps the cursor through %s', (name, before, after) => {
    const next = after.replaceAll('|', '')
    const state = open(before)
    const result = state.update(showText(state, name.startsWith('Windows') ? next.replaceAll('\n', '\r\n') : next)).state
    expect(result.doc.toString()).toBe(next)
    expect(marked(result)).toBe(after)
  })
})
