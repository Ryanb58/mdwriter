export type DiffLine =
  | { kind: "equal"; text: string }
  | { kind: "add"; text: string }
  | { kind: "remove"; text: string }

/**
 * Classic Myers-style line diff via LCS, simplified. Output is a flat list of
 * line ops in source order — equal lines surface in context, add/remove are
 * the diff. Suitable for the small payloads that fit in a chat reply; not
 * optimised for files in the megabyte range.
 *
 * Both inputs are split on `\n`. A trailing empty line caused by a final
 * newline is normalised away so two semantically-equal documents diff empty.
 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before)
  const b = splitLines(after)

  // Trim the common prefix/suffix: typical edits touch a small region, so the
  // quadratic LCS only runs on the differing middle.
  let start = 0
  const minLen = Math.min(a.length, b.length)
  while (start < minLen && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }

  const out: DiffLine[] = []
  for (let k = 0; k < start; k++) out.push({ kind: "equal", text: a[k] })
  diffMiddle(a.slice(start, endA), b.slice(start, endB), out)
  for (let k = endA; k < a.length; k++) out.push({ kind: "equal", text: a[k] })
  return out
}

/** Above this many DP cells the LCS table is too costly; fall back to a
 * remove-all / add-all of the (already trimmed) middle. */
const MAX_LCS_CELLS = 1_000_000

function diffMiddle(a: string[], b: string[], out: DiffLine[]) {
  const n = a.length
  const m = b.length
  if (n * m > MAX_LCS_CELLS) {
    for (const t of a) out.push({ kind: "remove", text: t })
    for (const t of b) out.push({ kind: "add", text: t })
    return
  }

  // LCS DP table.
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "equal", text: a[i] })
      i++; j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: "remove", text: a[i] })
      i++
    } else {
      out.push({ kind: "add", text: b[j] })
      j++
    }
  }
  while (i < n) out.push({ kind: "remove", text: a[i++] })
  while (j < m) out.push({ kind: "add", text: b[j++] })
}

function splitLines(s: string): string[] {
  const parts = s.split("\n")
  // Drop the trailing "" produced by a terminal newline so files-with-newline
  // and files-without don't diff as a phantom add/remove.
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop()
  return parts
}
