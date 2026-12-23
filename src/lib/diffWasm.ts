import type { DiffFactory } from './sequenceDiff'

type KernelFunction = (...args: number[]) => number

type Kernel = {
  memory: WebAssembly.Memory
  __heap_base: WebAssembly.Global
  snake: KernelFunction
  scores: KernelFunction
}

// All calls in an alignment are synchronous. Reuse the instance's memory
// across alignments, but never retain views across a possible memory.grow.
export function createDiffFactory(exports: WebAssembly.Exports): DiffFactory {
  const wasm = exports as unknown as Kernel
  return (a, b) => {
    const longest = Math.max(a.length, b.length)
    if (longest > 1_000_000) return null
    const pa = Number(wasm.__heap_base.value)
    const pb = pa + a.byteLength
    const scratch = pb + b.byteLength
    // Two frontiers of 2 * limit + 3 words, or one score row.
    const words = 4 * Math.ceil(longest / 2) + 6
    const extra = scratch + words * 4 - wasm.memory.buffer.byteLength
    try {
      if (extra > 0) wasm.memory.grow(Math.ceil(extra / 65_536))
    } catch {
      return null
    }
    const buffer = wasm.memory.buffer
    new Int32Array(buffer, pa, a.length).set(a)
    new Int32Array(buffer, pb, b.length).set(b)
    const work = new Uint32Array(buffer, scratch, words)
    // A runtime trap must not abort a merge. Stop using this workspace
    // for the remaining subranges of the current alignment.
    let failed = false
    const call = (fn: KernelFunction, ...args: number[]) => {
      if (failed) return -1
      try {
        return fn(...args)
      } catch {
        failed = true
        return -1
      }
    }
    return {
      middle(a0, a1, b0, b1, limit) {
        const status = call(wasm.snake, pa + a0 * 4, a1 - a0, pb + b0 * 4, b1 - b0, limit, scratch, words)
        if (status < 0) return
        return status ? [a0 + work[0], b0 + work[1], work[2]] : null
      },
      scores(a0, a1, b0, b1, reverse) {
        const count = b1 - b0 + 1
        if (call(wasm.scores, pa + a0 * 4, a1 - a0, pb + b0 * 4, b1 - b0, +reverse, scratch, count)) return
        // Both score rows must survive reuse of the scratch space.
        return work.slice(0, count)
      },
    }
  }
}
