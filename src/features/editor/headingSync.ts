import { findFrontmatterEnd } from "../../lib/doc"

/**
 * Pure helpers for keeping a note's filename in step with its first `# H1`.
 * The H1 is the only naming source: no H1 means no target, and the filename
 * is left alone.
 */

const H1_LINE_RE = /^ {0,3}#[ \t]+(.+?)[ \t]*$/
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/

/** Strip inline markdown so `# **Q4** [[Plan|plan]]` names the file from its text. */
function stripInlineMarkdown(text: string): string {
  return text
    .replace(/[ \t]+#+[ \t]*$/, "") // closing ATX hashes
    .replace(/!?\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/!?\[\[([^\]]*)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|\*|`)/g, "")
    .trim()
}

/**
 * Locate the first H1 in the body (frontmatter skipped, fenced code ignored).
 * `start`/`end` are offsets into `text`, covering the heading line.
 */
export function findFirstH1(text: string): { title: string; start: number; end: number } | null {
  let offset = findFrontmatterEnd(text)
  let fence: string | null = null
  // This runs on every edit. Stop at the heading rather than allocating
  // an array of all lines in the document.
  while (offset < text.length) {
    const lineStart = offset
    const lf = text.indexOf("\n", offset)
    const end = lf < 0 ? text.length : lf
    const line = text.slice(offset, text[end - 1] === "\r" ? end - 1 : end)
    offset = end + 1
    const f = line.match(FENCE_RE)
    if (f) {
      if (fence === null) {
        if (f[1][0] !== "`" || !f[2].includes("`")) fence = f[1]
      } else if (f[1].startsWith(fence) && !f[2].trim()) {
        fence = null
      }
      continue
    }
    if (fence !== null) continue
    const m = line.match(H1_LINE_RE)
    if (m) {
      const title = stripInlineMarkdown(m[1])
      if (title) return { title, start: lineStart, end: lineStart + line.length }
    }
  }
  return null
}

export function extractFirstH1(text: string): string | null {
  return findFirstH1(text)?.title ?? null
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip combining accents
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\p{M}\s_-]+/gu, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, "") // don't end on half a surrogate pair
}

export type H1SyncTarget = { fileName: string; stem: string; h1: string }

/**
 * The filename the note's H1 asks for, or null when there is no usable H1 or
 * the file is already named for it. Keeps the current extension, and treats
 * names that differ only by case as in sync (a rename between them is a no-op
 * on case-insensitive filesystems and would fail as "exists").
 */
export function deriveH1SyncTarget(text: string, currentFileName: string): H1SyncTarget | null {
  const h1 = extractFirstH1(text)
  if (!h1) return null
  const stem = slugify(h1)
  if (!stem) return null
  const dot = currentFileName.lastIndexOf(".")
  const curStem = dot > 0 ? currentFileName.slice(0, dot) : currentFileName
  const ext = dot > 0 ? currentFileName.slice(dot) : ".md"
  if (curStem.toLowerCase() === stem) return null
  return { fileName: stem + ext, stem, h1 }
}

/**
 * Raw-mode "title is done": the first H1 is followed by another line and the
 * cursor has moved past the heading line (not on it, not above it).
 */
export function rawHeadingCommitted(text: string, cursor: number): boolean {
  const h1 = findFirstH1(text)
  if (!h1) return false
  if (h1.end >= text.length) return false // heading is the last thing in the file
  return cursor > h1.end
}
