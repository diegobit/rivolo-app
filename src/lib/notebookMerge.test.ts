import { describe, expect, it } from 'vitest'
import { mergeNotebooks, mergeNotebookLines } from './notebookMerge'
import { parseMarkdown } from './markdown'

describe('Notebook additions across blank lines', () => {
  it('keeps both users’ new paragraphs together, remote first', () => {
    expect(mergeNotebookLines('Existing', 'Existing\n\nAlice 1\n\nAlice 2', 'Existing\n\nBob 1\n\nBob 2'))
      .toBe('Existing\n\nBob 1\n\nBob 2\n\nAlice 1\n\nAlice 2')
  })
  it('uses the last push for edits to the same existing paragraph and keeps both additions', () => {
    expect(mergeNotebookLines('Existing', 'Alice edit\n\nAlice new', 'Bob edit\n\nBob new'))
      .toBe('Alice edit\n\nBob new\n\nAlice new')
  })
  it('preserves independent edits and insertions in different places', () => {
    expect(mergeNotebookLines('A\n\nB\n\nC', 'A edited\n\nB\n\nL\n\nC', 'A\n\nR\n\nB\n\nC edited'))
      .toBe('A edited\n\nR\n\nB\n\nL\n\nC edited')
  })
  it('does not duplicate additions on retry, while preserving intentional repeated paragraphs', () => {
    expect(mergeNotebookLines('A', 'A\n\nL\n\nL', 'A\n\nR\n\nL\n\nL'))
      .toBe('A\n\nR\n\nL\n\nL')
  })
  it('keeps fenced code with internal blank lines intact', () => {
    const code = '```js\nconst a = 1\n\nconst b = 2\n```'
    expect(mergeNotebookLines(code, `${code}\n\nL`, `${code}\n\nR`)).toBe(`${code}\n\nR\n\nL`)
  })
  it('applies deletion of an unchanged blank line and lets the last conflicting text edit win', () => {
    expect(mergeNotebookLines('A\n\nB', 'A\n\nB', 'A')).toBe('A')
    expect(mergeNotebookLines('A\n\nB', 'A\n\nB edited', 'A')).toBe('A\nB edited')
  })
})

const day = (id: string, text: string) => `<!-- day:${id} -->\n${id}\n---\n\n${text}`
describe('Whole notebook merge', () => {
  it('merges new days and additions to the same new day without duplicate markers', () => {
    const base = day('2026-09-28', 'Old')
    const local = `${base}\n\n${day('2026-09-30', 'Alice')}`
    const remote = `${base}\n\n${day('2026-09-29', 'Bob yesterday')}\n\n${day('2026-09-30', 'Bob')}`
    const result = parseMarkdown(mergeNotebooks(base, local, remote))
    expect(result.warnings).toEqual([])
    expect(result.days.map((entry) => [entry.dayId, entry.contentMd])).toEqual([
      ['2026-09-30', 'Bob\nAlice'], ['2026-09-29', 'Bob yesterday'], ['2026-09-28', 'Old'],
    ])
  })
  it('applies a remote day deletion while retaining a different local addition', () => {
    const base = `${day('2026-09-28', 'Old')}\n\n${day('2026-09-29', 'Keep')}`
    const local = `${base}\n\n${day('2026-09-30', 'New')}`
    const result = parseMarkdown(mergeNotebooks(base, local, day('2026-09-29', 'Keep')))
    expect(result.days.map((entry) => entry.dayId)).toEqual(['2026-09-30', '2026-09-29'])
  })
  it('rejects malformed remote content instead of silently discarding it', () => {
    const base = day('2026-09-30', 'Old')
    expect(() => mergeNotebooks(base, base, 'broken')).toThrow('day markers')
    expect(() => mergeNotebooks(base, base, `${base}\n\n${base}`)).toThrow('day markers')
  })
})

describe('Line merge', () => {
  it('combines edits on different lines of the same paragraph', () => {
    expect(mergeNotebookLines('First\nSecond\nThird', 'First edited\nSecond\nThird', 'First\nSecond edited\nThird'))
      .toBe('First edited\nSecond edited\nThird')
  })
  it('keeps added lines from both writers without requiring blank lines', () => {
    expect(mergeNotebookLines('First', 'First\nAlice', 'First\nBob')).toBe('First\nBob\nAlice')
  })
  it('uses the last push only for the overlapping line', () => {
    expect(mergeNotebookLines('A\nB\nC', 'A\nAlice B\nC', 'Bob A\nBob B\nC'))
      .toBe('Bob A\nAlice B\nC')
  })
  it('preserves whitespace and merges separate edits within a code fence', () => {
    expect(mergeNotebookLines('```\n  a\n  b\n```', '```\n  a1\n  b\n```', '```\n  a\n  b1\n```'))
      .toBe('```\n  a1\n  b1\n```')
  })
  it('handles small edits in a 20000-line day without quadratic allocation', () => {
    const base = Array.from({ length: 20000 }, (_, i) => `Line ${i}`)
    const local = [...base]; local[10000] = 'Alice'
    const remote = [...base]; remote[10001] = 'Bob'
    const merged = mergeNotebookLines(base.join('\n'), local.join('\n'), remote.join('\n'))
    expect(merged.split('\n').slice(10000, 10002)).toEqual(['Alice', 'Bob'])
  })
  it('merges an extensive rewrite entirely by line without a size limit', () => {
    const base = Array.from({ length: 2100 }, (_, i) => `Old ${i}`).join('\n')
    const local = base.replaceAll('Old', 'Alice')
    const remote = base.replaceAll('Old', 'Bob')
    expect(mergeNotebookLines(base, local, remote)).toBe(local)
  })

  it('preserves independent line edits even beyond the former matrix limit', () => {
    const base = Array.from({ length: 2100 }, (_, i) => `Old ${i}`)
    const local = base.map((line, i) => i === 1049 ? line : `Alice ${i}`)
    const remote = base.map((line, i) => i === 1050 ? line : `Bob ${i}`)
    const merged = mergeNotebookLines(base.join('\n'), local.join('\n'), remote.join('\n')).split('\n')
    expect(merged).toHaveLength(2100)
    expect(merged[1049]).toBe('Bob 1049')
    expect(merged[1050]).toBe('Alice 1050')
    expect(merged[0]).toBe('Alice 0')
  })
})

// Someone adds a line next to one they or the other writer edited.
describe('Additions beside an edited line', () => {
  it.each([
    ['before a conflicting edit', 'First', 'First local', 'RemoteXYZ\nFirst remote', 'RemoteXYZ\nFirst local'],
    ['before the same edit', 'First', 'First local', 'RemoteXYZ\nFirst local', 'RemoteXYZ\nFirst local'],
    ['before the same complete rewrite', 'First', 'Done', 'RemoteXYZ\nDone', 'RemoteXYZ\nDone'],
    ['locally, before a conflicting edit', 'First', 'LocalXYZ\nFirst local', 'First remote', 'LocalXYZ\nFirst local'],
    ['locally, before the same complete rewrite', 'First', 'LocalXYZ\nDone', 'Done', 'LocalXYZ\nDone'],
    ['before, by both writers', 'First', 'LocalXYZ\nFirst local', 'RemoteXYZ\nFirst remote', 'RemoteXYZ\nLocalXYZ\nFirst local'],
    ['after a conflicting edit', 'First', 'First local', 'First remote\nRemoteXYZ', 'First local\nRemoteXYZ'],
    ['after the same edit', 'First', 'First local', 'First local\nRemoteXYZ', 'First local\nRemoteXYZ'],
    ['on both sides of a conflicting edit', 'First', 'First local', 'Above\nFirst remote\nBelow', 'Above\nFirst local\nBelow'],
    ['before, without a local edit of that line', 'First\nSecond', 'First\nSecond local', 'RemoteXYZ\nFirst remote\nSecond remote', 'RemoteXYZ\nFirst remote\nSecond local'],
    ['between two edited lines', 'First\nSecond', 'First local\nSecond', 'First remote\nRemoteXYZ\nSecond remote', 'First local\nRemoteXYZ\nSecond remote'],
    ['as a paragraph above edited paragraphs', 'First\n\nSecond', 'First local\n\nSecond', 'RemoteXYZ\n\nFirst remote\n\nSecond remote', 'RemoteXYZ\n\nFirst local\n\nSecond remote'],
    ['while the next line is deleted', 'First\nSecond', 'First local\nSecond', 'RemoteXYZ\nFirst remote', 'RemoteXYZ\nFirst local'],
    ['like a task that was then ticked', '[ ] Buy milk', '[ ] Buy milk today', '[ ] Buy milk chocolate\n[x] Buy milk', '[ ] Buy milk chocolate\n[ ] Buy milk today'],
    ['like a task that was then ticked and recapitalized', '[ ] Buy milk', '[ ] Buy milk today', '[ ] Buy milk chocolate\n[x] buy milk.', '[ ] Buy milk chocolate\n[ ] Buy milk today'],
    ['like a ticked task, while the next one is deleted', '[ ] Buy milk\n[ ] Buy tea', '[ ] Buy milk today\n[ ] Buy tea', '[ ] Buy milk chocolate\n[x] Buy milk', '[ ] Buy milk chocolate\n[ ] Buy milk today'],
    ['above similar lines, while the last is deleted', 'Buy milk\nBuy eggs\nBuy tea', 'Buy milk today\nBuy eggs\nBuy tea', 'Buy bread\nBuy milk now\nBuy eggs now', 'Buy bread\nBuy milk today\nBuy eggs now'],
    ['above an edited task', 'Top\n[ ] buy tea', 'Top\n[x] buy tea', 'Top\n[ ] call Bob\n[ ] buy green tea', 'Top\n[ ] call Bob\n[x] buy tea'],
  ])('keeps a line added %s', (_, base, local, remote, merged) => {
    expect(mergeNotebookLines(base, local, remote)).toBe(merged)
    // The response to the upload was lost, so the same edit merges again.
    expect(mergeNotebookLines(base, local, merged)).toBe(merged)
  })
  it.each([
    ['one mentions the line above it', '1. Call Bob\n2. Call Alice', '1. Call Bob today\n2. Call Alice', '1. Email Bob\n2. Call Bob and Alice tomorrow', '1. Call Bob today\n2. Call Bob and Alice tomorrow'],
    ['one mentions the line below it', '1. Call Bob\n2. Call Alice', '1. Call Bob\n2. Call Alice today', '1. Call Alice and Bob tomorrow\n2. Email Alice', '1. Call Alice and Bob tomorrow\n2. Call Alice today'],
    ['they are separate paragraphs', 'Call Bob\n\nCall Alice', 'Call Bob today\n\nCall Alice', 'Email Bob\n\nCall Bob and Alice tomorrow', 'Call Bob today\n\nCall Bob and Alice tomorrow'],
    ['another edit nearby moved a line', 'Call Bob\nCall Alice\nFirst\nSecond', 'Call Bob today\nCall Alice\nFirst local\nSecond', 'Email Bob\nCall Bob and Alice tomorrow\nRemoteXYZ\nFirst remote', 'Call Bob today\nCall Bob and Alice tomorrow\nRemoteXYZ\nFirst local'],
  ])('keeps edits of neighbouring lines in place when %s', (_, base, local, remote, merged) => {
    expect(mergeNotebookLines(base, local, remote)).toBe(merged)
    expect(mergeNotebookLines(base, local, merged)).toBe(merged)
  })
  it('follows a list item that traded places with its neighbour', () => {
    const merged = '1. Call Alice\n1. Call Bob today'
    expect(mergeNotebookLines('1. Call Bob\n2. Call Alice', '1. Call Bob today\n2. Call Alice', '1. Call Alice\n2. Call Bob')).toBe(merged)
  })
  it('merges an edited line with a very long rule in bounded time', () => {
    const rule = `a${'-'.repeat(30_000)}b`
    const started = performance.now()
    expect(mergeNotebookLines(rule, `${rule} local`, `New\n${rule} remote`)).toBe(`New\n${rule} local`)
    expect(performance.now() - started).toBeLessThan(1_000)
  })
  it('recognizes a ticked line by its letters beyond the basic plane', () => {
    expect(mergeNotebookLines('[ ] 𝐀𝐁 😀!', '[ ] 𝐀𝐁 today', '[ ] 𝐀𝐁 𝐂\n[x] 𝐀𝐁')).toBe('[ ] 𝐀𝐁 𝐂\n[ ] 𝐀𝐁 today')
  })
  it('deletes the line that was removed, not the edited one beside it', () => {
    expect(mergeNotebookLines('First\nSecond', 'First\nSecond local', 'Second remote')).toBe('Second local')
    expect(mergeNotebookLines('First\nSecond', 'Second local', 'First\nSecond remote')).toBe('Second local')
  })
  it('finds the added line above thousands of edited ones in bounded time', () => {
    const words = 'the note says that we go on with this plan and then see what is left of it'
    const base = Array.from({ length: 5000 }, (_, i) => `Entry ${i} ${words}`)
    const local = base.map((line, i) => i === 2500 ? `${line} local` : line)
    const remote = ['RemoteXYZ', ...base.map((line) => `${line} remote`)]
    const started = performance.now()
    const merged = mergeNotebookLines(base.join('\n'), local.join('\n'), remote.join('\n')).split('\n')
    expect(performance.now() - started).toBeLessThan(5_000)
    expect(merged).toEqual(remote.map((line, i) => i === 2501 ? local[2500] : line))
  })
})
