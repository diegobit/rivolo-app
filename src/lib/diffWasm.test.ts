import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { createDiffFactory } from './diffWasm'
import { installDiff, matchingLines } from './sequenceDiff'
import { annotateLocalNotebook, readNotebookAuthors, writeNotebookAuthors } from './oneDriveBlame'
import { mergeOneDriveNotebooksWithAuthors } from './oneDriveMerge'
import { parseMarkdown } from './markdown'

async function start() {
  const { instance } = await WebAssembly.instantiate(readFileSync('src/lib/rivdiff.wasm'))
  const { memory, snake, scores } = instance.exports
  const kernel = {
    ...instance.exports,
    snake: vi.fn(snake as (...args: number[]) => number),
    scores: vi.fn(scores as (...args: number[]) => number),
  }
  const factory = createDiffFactory(kernel)
  installDiff(factory)
  return { ...kernel, factory, memory: memory as WebAssembly.Memory }
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => String(i))
const shifted = (n: number) => Array.from({ length: n - 1 }, (_, i) => [i + 1, i])

it('keeps the same duplicate on a tie at the acceleration threshold', async () => {
  const { snake } = await start()
  const a = lines(256).map((_, i) => String(i % 2))
  const b = [...a].reverse()
  expect(matchingLines(a.slice(1), b.slice(1))).toEqual(shifted(255))
  expect(snake).not.toHaveBeenCalled()
  expect(matchingLines(a, b)).toEqual(shifted(256))
  expect(snake).toHaveBeenCalled()
})

it('uses both Wasm score rows and picks the first split after exhausting Myers', async () => {
  const { scores } = await start()
  const a = lines(400)
  expect(matchingLines(a, [...a].reverse())).toEqual([[399, 0]])
  expect(scores.mock.calls.map(args => args[4])).toEqual([0, 1])
})

it('completes a rewrite in TypeScript if the kernel traps', async () => {
  const { snake, scores } = await start()
  snake.mockImplementationOnce(() => { throw new WebAssembly.RuntimeError() })
  const a = lines(400)
  expect(matchingLines(a, [...a].reverse())).toEqual([[399, 0]])
  expect(scores).not.toHaveBeenCalled()
})

it('falls back on refused growth and oversized inputs, then reuses grown memory', async () => {
  const { factory, memory, snake } = await start()
  expect(factory(new Int32Array(1_000_001), new Int32Array(1))).toBeNull()
  const a = lines(10_000)
  const b = [...a.slice(1), a[0]]
  const initial = memory.buffer.byteLength
  vi.spyOn(memory, 'grow').mockImplementationOnce(() => { throw new RangeError() })
  expect(matchingLines(a, b)).toEqual(shifted(a.length))
  expect(snake).not.toHaveBeenCalled()
  expect(matchingLines(a, b)).toEqual(shifted(a.length))
  expect(memory.buffer.byteLength).toBeGreaterThan(initial)
  expect(snake).toHaveBeenCalled()
  expect(matchingLines(b, a)).toEqual(shifted(a.length).map(([i, j]) => [j, i]))
  expect(memory.grow).toHaveBeenCalledTimes(2)
})

it('preserves independent edits, deletions and authors on merge and retry', async () => {
  const { snake } = await start()
  const day = '2026-09-30'
  const notebook = (a: string[]) => `<!-- day:${day} -->\n${day}\n---\n\n${a.join('\n')}`
  const a = lines(300)
  const base = await writeNotebookAuthors(notebook(a), new Map([[day, a.map(() => 'Original')]]))
  const edits = ['First', ...a.slice(1, -1), 'Last']
  const local = await annotateLocalNotebook(notebook(edits), base, 'Alice')
  const remote = await annotateLocalNotebook(notebook([...a.slice(0, 100), 'New', ...a.slice(102)]), base, 'Bob')
  snake.mockClear()
  const merged = await mergeOneDriveNotebooksWithAuthors(base, local, remote)
  expect(snake).toHaveBeenCalled()
  const retry = await mergeOneDriveNotebooksWithAuthors(base, local, merged)
  edits.splice(100, 2, 'New')
  for (const result of [merged, retry]) {
    expect(parseMarkdown(result).days[0].contentMd).toBe(edits.join('\n'))
    expect((await readNotebookAuthors(result)).get(day)).toEqual(
      edits.map(line => line === 'New' ? 'Bob' : /^\d+$/.test(line) ? 'Original' : 'Alice'))
  }
})
