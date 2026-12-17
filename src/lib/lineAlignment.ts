import { matchingLines } from './sequenceDiff'

type Line = { text: string; blank: boolean; core: string; words: Map<string, number>; wordChars: number; cost: number }
type Range = { b0: number; b1: number; n0: number; n1: number }
type Pair = [base: number, next: number]

// Comparing every old line with every new one is worth it for ordinary edits.
// Past this many steps in one note, only a single added or removed block is
// looked for among the changed lines.
const COMPARISON_BUDGET = 4_000_000

// Likeness of two lines with the same text, and of two that differ only in
// their markers, case or closing punctuation. The most an edit can reach is 16,
// so a kept line outweighs one that merely begins the same.
const SAME_LINE = 40
const SAME_CORE = 32
// Edits read in place unless reading them as moved is this much clearer.
const CLEARLY_MOVED = 4

// Scans back by code point: a pattern anchored to the end would start over at
// every character of a long rule.
const trimEndMarks = (text: string) => {
  let end = text.length
  while (end > 0) {
    const start = end > 1 && text.codePointAt(end - 2)! > 0xffff ? end - 2 : end - 1
    if (/[\p{L}\p{N}]/u.test(text.slice(start, end))) break
    end = start
  }
  return text.slice(0, end)
}

const describeLine = (text: string): Line => {
  // List, quote and task markers are shared by unrelated lines.
  const core = trimEndMarks(text.trim().replace(/^[^\p{L}\p{N}]*(?:(?:x\]|\d+[.)])\s+)?/iu, '')).toLowerCase()
  const words = new Map<string, number>()
  let wordChars = 0
  let count = 0
  for (const [word] of core.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    words.set(word, (words.get(word) ?? 0) + 1)
    wordChars += word.length
    count++
  }
  return { text, blank: !text.trim(), core, words, wordChars, cost: 1 + count + core.length / 16 }
}

// How clearly one line is an edit of another, or 0. An edit keeps at least half
// of the shorter line, in its words or at its two ends.
const likeness = (a: Line, b: Line) => {
  if (a.text === b.text) return a.blank ? 0.001 : SAME_LINE
  const shorter = Math.min(a.core.length, b.core.length)
  if (!shorter) return 0
  if (a.core === b.core) return SAME_CORE
  let start = 0
  while (start < shorter && a.core[start] === b.core[start]) start++
  let end = 0
  while (end < shorter - start && a.core[a.core.length - 1 - end] === b.core[b.core.length - 1 - end]) end++
  const [few, many] = a.words.size <= b.words.size ? [a, b] : [b, a]
  let shared = 0
  for (const [word, count] of few.words) shared += word.length * Math.min(count, many.words.get(word) ?? 0)
  const ends = (start + end) / shorter
  const words = shared / Math.max(1, Math.min(a.wordChars, b.wordChars))
  // One clear match outweighs two faint ones.
  return Math.max(ends, words) < 0.5 ? 0 : (ends + words) ** 4
}

// When as many lines were changed as before, an edit that mentions a neighbouring
// line looks like that neighbour moved, with one line added and one deleted.
// Reads each such stretch in place instead, unless it contains a kept line or
// the lines fit their own places much worse.
const keepInPlace = (path: Pair[], score: (i: number, j: number) => number) => {
  const result: Pair[] = []
  for (let from = 0, to = 0; from < path.length; from = to) {
    const first = Math.min(...path[from])
    let last = first
    let moved = 0
    let kept = false
    for (; to < path.length && (to === from || Math.min(...path[to]) <= last); to++) {
      const [i, j] = path[to]
      last = Math.max(last, i, j)
      moved += score(i, j)
      kept ||= score(i, j) >= SAME_CORE
    }
    const inPlace: Pair[] = []
    let placed = 0
    for (let k = first; k <= last; k++) {
      if (score(k, k)) inPlace.push([k, k])
      placed += score(k, k)
    }
    result.push(...(!kept && placed * CLEARLY_MOVED >= moved ? inPlace : path.slice(from, to)))
  }
  return result
}

// Pairs each line of base with the line of next that keeps or edits it, in
// order. `expected` names the text a base line is already known to have become.
export const alignLines = (baseLines: string[], nextLines: string[], expected?: (base: number) => string | undefined): Pair[] => {
  const pairs: Pair[] = []
  let budget = COMPARISON_BUDGET

  const alignRun = ({ b0, b1, n0, n1 }: Range, blanks: Pair[]) => {
    const rows = b1 - b0
    const columns = n1 - n0
    if (!rows || !columns) return
    const base = baseLines.slice(b0, b1).map(describeLine)
    const next = nextLines.slice(n0, n1).map(describeLine)
    const score = (i: number, j: number) =>
      !next[j].blank && expected?.(b0 + i) === next[j].text ? 100 : likeness(base[i], next[j])
    const total = (lines: Line[]) => lines.reduce((sum, line) => sum + line.cost, 0)
    const cost = Math.min(rows * total(next), columns * total(base))
    if (cost <= budget) {
      budget -= cost
      const width = columns + 1
      const scores = new Float64Array(rows * columns)
      const best = new Float64Array((rows + 1) * width)
      for (let i = rows - 1; i >= 0; i--) {
        for (let j = columns - 1; j >= 0; j--) {
          const value = scores[i * columns + j] = score(i, j)
          best[i * width + j] = Math.max(best[(i + 1) * width + j], best[i * width + j + 1], value && value + best[(i + 1) * width + j + 1])
        }
      }
      const path: Pair[] = []
      for (let i = 0, j = 0; i < rows && j < columns;) {
        const value = scores[i * columns + j]
        if (value && best[i * width + j] === value + best[(i + 1) * width + j + 1]) path.push([i++, j++])
        else if (best[i * width + j] === best[i * width + j + 1]) j++
        else i++
      }
      const chosen = rows === columns ? keepInPlace(path, (i, j) => scores[i * columns + j]) : path
      for (const [i, j] of chosen) pairs.push([b0 + i, n0 + j])
      return
    }
    if (blanks.length) return alignBetween(blanks, { b0, b1, n0, n1 })
    // Lines before the added or removed block line up from the start of the run,
    // lines after it from the end.
    const length = Math.min(rows, columns)
    const fromStart = Array.from({ length }, (_, k) => score(k, k))
    const fromEnd = rows === columns ? fromStart : Array.from({ length }, (_, k) => score(rows - length + k, columns - length + k))
    let sum = fromEnd.reduce((all, value) => all + value, 0)
    let most = sum
    let split = 0
    for (let k = 0; k < length; k++) {
      sum += fromStart[k] - fromEnd[k]
      if (sum >= most) { most = sum; split = k + 1 }
    }
    for (let k = 0; k < length; k++) {
      if (k < split ? fromStart[k] : fromEnd[k]) pairs.push(k < split ? [b0 + k, n0 + k] : [b1 - length + k, n1 - length + k])
    }
  }

  const alignBetween = (anchors: Pair[], { b0, b1, n0, n1 }: Range, blanks: Pair[] = []) => {
    let used = 0
    for (const [b, n] of [...anchors, [b1, n1]]) {
      const from = used
      while (used < blanks.length && blanks[used][0] < b) used++
      alignRun({ b0, b1: b, n0, n1: n }, blanks.slice(from, used))
      if (b < b1) pairs.push([b, n])
      b0 = b + 1
      n0 = n + 1
    }
  }

  // A blank line between two changed lines matches any other blank line, so it
  // says nothing about which lines around it belong together.
  const anchors: Pair[] = []
  const blanks: Pair[] = []
  const matches = matchingLines(baseLines, nextLines)
  const follows = (from: number, to: number) => {
    const [b, n] = matches[from] ?? [-1, -1]
    const [b2, n2] = matches[to] ?? [baseLines.length, nextLines.length]
    return b2 === b + 1 && n2 === n + 1
  }
  for (let start = 0, end = 0; start < matches.length; start = end) {
    end = start + 1
    while (end < matches.length && follows(end - 1, end)) end++
    const block = matches.slice(start, end)
    const loose = !follows(start - 1, start) && !follows(end - 1, end) && block.every(([b]) => !baseLines[b].trim())
    for (const pair of block) (loose ? blanks : anchors).push(pair)
  }
  alignBetween(anchors, { b0: 0, b1: baseLines.length, n0: 0, n1: nextLines.length }, blanks)
  return pairs
}
