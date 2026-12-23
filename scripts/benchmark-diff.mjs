// Run from the repo root with Node 24+. Timings include interning and copying.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createDiffFactory } from '../src/lib/diffWasm.ts'
import { matchingLines as original } from '../src/lib/sequenceDiff.ts'
import { installDiff, matchingLines as accelerated } from '../src/lib/sequenceDiff.ts?wasm'

const bytes = readFileSync(new URL('../src/lib/rivdiff.wasm', import.meta.url))
const { instance } = await WebAssembly.instantiate(bytes)
installDiff(createDiffFactory(instance.exports))
console.log(process.version, bytes.length, 'Wasm bytes')

let seed = 42
const random = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n
const lines = (n, k) => Array.from({ length: n }, () => String(random(k)))
for (let i = 0; i < 200; i++) {
  const k = [3, 50, 600][i % 3]
  const a = lines(257 + random(380), k)
  const b = i % 2 ? lines(260 + random(350), k) : a.map(x => random(5) ? x : 'z')
  assert.deepEqual(accelerated(a, b), original(a, b))
}

// Pin the corpus so new commits don't change the workload.
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const revisions = []
let hash
for (const line of git('log', '6a5d018', '--no-merges', '-500', '--numstat', '--pretty=format:@%H',
  '--', '*.ts', '*.svelte', '*.md').split('\n')) {
  if (line.startsWith('@')) hash = line.slice(1)
  const [added, removed, path] = line.split('\t')
  if (+added > 200 && +removed > 200 && !path.includes('=>')) {
    revisions.push([git('show', hash + '^:' + path).split('\n'), git('show', hash + ':' + path).split('\n')])
  }
}
assert.equal(revisions.length, 5, 'Benchmark requires full Git history')
const a = Array.from({ length: 10_000 }, (_, i) => 'line ' + i)
for (const [name, pairs] of [
  ['Large Git revisions', revisions],
  ['One edit', [[a, a.with(350, 'changed')]]],
  ['Every 97th', [[a, a.map((x, i) => i % 97 === 5 ? x + ' edit' : x)]]],
  ['Every other', [[a, a.map((x, i) => i % 2 ? x : x + ' edit')]]],
  ['Reversed', [[a, a.toReversed()]]],
]) {
  const run = fn => pairs.map(([x, y]) => fn(x, y))
  const reference = run(original)
  assert.deepEqual(run(accelerated), reference)
  const variants = { TypeScript: original, Wasm: accelerated }
  const samples = { TypeScript: [], Wasm: [] }
  const order = Object.keys(variants)
  for (let i = 0; i < 12; i++) {
    for (const key of order.reverse()) {
      const start = performance.now()
      const result = run(variants[key])
      samples[key].push(performance.now() - start)
      assert.deepEqual(result, reference)
    }
  }
  const median = values => {
    const sorted = values.toSorted((x, y) => x - y)
    return ((sorted[5] + sorted[6]) / 2).toFixed(2)
  }
  console.log(name, pairs.length, 'pairs, median ms', order.map(k => [k, median(samples[k])]))
}
