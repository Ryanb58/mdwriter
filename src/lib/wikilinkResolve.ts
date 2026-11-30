import type { VaultNote } from "./vaultNotes"

/**
 * A parsed wikilink target like `Three laws of motion`, `notes/foo.md`,
 * or `Three laws of motion|3 laws` (with alias). The `.md` extension and
 * any `|alias` are stripped from `target`; the alias is stashed separately
 * for display.
 */
export type ParsedWikilink = {
  target: string
  alias: string | null
}

/** Strip a trailing `.md` or `.markdown` (case-insensitive). */
export function stripMdExt(s: string): string {
  return s.replace(/\.(md|markdown)$/i, "")
}

/**
 * Parse the inside of `[[ ... ]]`. Splits on the first `|` for alias.
 * Leading/trailing whitespace inside the brackets is trimmed.
 */
export function parseWikilink(inner: string): ParsedWikilink {
  const pipe = inner.indexOf("|")
  if (pipe < 0) return { target: stripMdExt(inner.trim()), alias: null }
  return {
    target: stripMdExt(inner.slice(0, pipe).trim()),
    alias: inner.slice(pipe + 1).trim() || null,
  }
}

/**
 * Normalize a raw target string into a vault-relative form ready for
 * comparison against `VaultNote.rel`. Backslashes become slashes, and
 * any leading `/` or `./` is stripped — both are equivalent to a bare
 * relative target from the vault root. `../` segments are *not*
 * collapsed; markdown inside the vault shouldn't reach outside it.
 */
function normalizeRelTarget(s: string): string {
  let out = s.trim().replace(/\\/g, "/")
  // Collapse any `./` or leading `/` prefix; loops handle `././foo` etc.
  while (out.startsWith("./") || out.startsWith("/")) {
    out = out.startsWith("./") ? out.slice(2) : out.slice(1)
  }
  return out
}

/**
 * Resolve a wikilink target (e.g. `Three laws of motion`, `folder/note`,
 * `note.md`) against the vault's flat note list. Tries, in order:
 *   1. Exact relative path match (with or without `.md`).
 *   2. Path suffix match — `folder/note` resolves `…/folder/note.md`.
 *   3. Filename stem match — `Three laws of motion` resolves any note whose
 *      basename (without extension) matches.
 *
 * Targets are normalized first: backslashes → slashes, leading `/` and
 * `./` stripped so absolute-looking hrefs (`/Index.md`) and explicit
 * relative paths (`./notes/foo`) both resolve against vault rels.
 *
 * All comparisons are case-insensitive. Returns the first match in tree
 * order, or `null` if no match.
 *
 * Lookups go through a per-array index (built once, cached in a WeakMap
 * keyed by the `notes` array), so resolving every link in a document is
 * O(links) instead of O(links × notes). Note lists are treated as
 * immutable — every producer (`flattenNotes`, `fetchVaultNotes`) builds a
 * fresh array — so an array's index never goes stale.
 */
export function resolveLinkTarget(
  rawTarget: string,
  notes: VaultNote[],
): VaultNote | null {
  const target = stripMdExt(normalizeRelTarget(decodeTarget(rawTarget)))
  if (!target) return null
  const lc = target.toLowerCase()
  const index = linkIndexFor(notes)

  // Pass 1: exact rel match.
  const exact = index.byRel.get(lc)
  if (exact) return exact
  // Pass 2: path-suffix (e.g. "subdir/note" matches "a/b/subdir/note.md").
  if (lc.includes("/")) {
    const suffix = index.bySuffix.get(lc)
    if (suffix) return suffix
  }
  // Pass 3: filename stem match.
  return index.byName.get(lc) ?? null
}

type LinkIndex = {
  /** Lower-cased, extension-stripped `rel` → first note in tree order. */
  byRel: Map<string, VaultNote>
  /**
   * Every proper `/`-boundary suffix of the lower-cased, extension-stripped
   * `rel` (`a/b/c` → `b/c`, `c`) → first note in tree order. Equivalent to
   * the old linear `rel.endsWith("/" + target)` scan.
   */
  bySuffix: Map<string, VaultNote>
  /** Lower-cased `name` → first note in tree order. */
  byName: Map<string, VaultNote>
}

const linkIndexes = new WeakMap<readonly VaultNote[], LinkIndex>()

function linkIndexFor(notes: readonly VaultNote[]): LinkIndex {
  const cached = linkIndexes.get(notes)
  if (cached) return cached
  const byRel = new Map<string, VaultNote>()
  const bySuffix = new Map<string, VaultNote>()
  const byName = new Map<string, VaultNote>()
  for (const n of notes) {
    const rel = stripMdExt(n.rel).toLowerCase()
    if (!byRel.has(rel)) byRel.set(rel, n)
    for (let i = rel.indexOf("/"); i >= 0; i = rel.indexOf("/", i + 1)) {
      const suffix = rel.slice(i + 1)
      if (!bySuffix.has(suffix)) bySuffix.set(suffix, n)
    }
    const name = n.name.toLowerCase()
    if (!byName.has(name)) byName.set(name, n)
  }
  const index = { byRel, bySuffix, byName }
  linkIndexes.set(notes, index)
  return index
}

/**
 * A markdown link `[text](href)` is "internal" if it has no scheme and
 * doesn't look like a fragment or anchor. Roots like `/foo` are treated
 * as relative — we strip the leading slash and resolve from vault root.
 */
export function isInternalHref(href: string): boolean {
  if (!href) return false
  if (href.startsWith("#")) return false
  if (href.startsWith("mailto:") || href.startsWith("tel:")) return false
  // Any scheme like `http:`, `https:`, `file:`, `wikilink:` is external.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return false
  return true
}

/**
 * Decode an href that may be URL-encoded (`Three%20laws%20of%20motion.md`).
 * Falls back to the raw string if decode throws on malformed input.
 */
export function decodeTarget(href: string): string {
  try {
    return decodeURIComponent(href)
  } catch {
    return href
  }
}
