export type PaletteFile = {
  name: string
  /** Display name without the markdown extension. */
  title: string
  path: string
  rel: string
  /** Parent folder of `rel` ("" for top-level notes), computed once. */
  folder: string
  mtime?: number
  /** Lowercased haystacks, computed once per list rather than per keystroke. */
  lowerTitle: string
  lowerRel: string
}

export const MAX_FILE_RESULTS = 100

export function toPaletteFile(n: { name: string; path: string; rel: string; mtime?: number }): PaletteFile {
  const name = n.name + ".md"
  return {
    name,
    title: n.name,
    path: n.path,
    rel: n.rel,
    folder: n.rel.replace(/[\\/]?[^\\/]+$/, ""),
    mtime: n.mtime,
    lowerTitle: n.name.toLowerCase(),
    lowerRel: n.rel.toLowerCase(),
  }
}

function isSubsequence(needle: string, hay: string): boolean {
  let i = 0
  for (let j = 0; j < hay.length && i < needle.length; j++) {
    if (hay[j] === needle[i]) i++
  }
  return i === needle.length
}

function scoreToken(f: PaletteFile, tok: string): number {
  if (f.lowerTitle === tok) return 120
  if (f.lowerTitle.startsWith(tok)) return 100
  if (f.lowerTitle.includes(tok)) return 80
  if (f.lowerRel.includes(tok)) return 60
  if (isSubsequence(tok, f.lowerTitle)) return 30
  if (isSubsequence(tok, f.lowerRel)) return 20
  return 0
}

/**
 * Rank notes for the file palette and cap the result. With no query this is
 * the (pre-sorted, most-recent-first) list; with a query every whitespace
 * separated token must match. The cap is what keeps a 10k-note vault from
 * mounting 10k cmdk items.
 */
export function rankFiles(files: PaletteFile[], query: string, limit = MAX_FILE_RESULTS): PaletteFile[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return files.slice(0, limit)
  const scored: { f: PaletteFile; score: number }[] = []
  for (const f of files) {
    let total = 0
    let ok = true
    for (const t of tokens) {
      const s = scoreToken(f, t)
      if (s === 0) { ok = false; break }
      total += s
    }
    if (ok) scored.push({ f, score: total })
  }
  // Stable sort: ties keep the incoming (mtime desc) order.
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map((x) => x.f)
}
