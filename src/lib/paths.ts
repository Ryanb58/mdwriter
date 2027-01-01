export function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? ""
}

export function parent(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"))
  return idx <= 0 ? "" : p.slice(0, idx)
}

export function joinPath(a: string, b: string): string {
  const sep = a.includes("\\") ? "\\" : "/"
  return a.endsWith(sep) ? a + b : a + sep + b
}

export function isMarkdown(p: string): boolean {
  return /\.(md|markdown)$/i.test(p)
}

/** Includes the dot; a leading dot alone doesn't give a dotfile an extension. */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".")
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : ""
}

/** Rename inputs hide the Markdown suffix. A dot in the title (e.g.
 * "Release 2.1") isn't a request to turn a note into a non-Markdown file. */
export function markdownFileName(oldName: string, title: string): string {
  if (!isMarkdown(oldName) || isMarkdown(title)) return title
  return title + oldName.slice(oldName.lastIndexOf("."))
}

// Returns `path` relative to `root`. If `path` does not live under `root`
// (or equals it without a separator before the rest), returns `path`
// unchanged so callers can fall back to the absolute path.
export function relativeTo(root: string, path: string): string {
  const sep = root.includes("\\") ? "\\" : "/"
  const r = root.endsWith(sep) ? root.slice(0, -1) : root
  if (path === r) return ""
  const prefix = r + sep
  if (path.startsWith(prefix)) return path.slice(prefix.length)
  return path
}

/**
 * True when `path` is `root` itself or a descendant of it, separated by `/`
 * or `\`. A `root` that already ends in a separator (`/`, `C:\`) is used as
 * the prefix as-is.
 */
export function pathIsWithin(path: string, root: string): boolean {
  if (path === root) return true
  if (root.endsWith("/") || root.endsWith("\\")) return path.startsWith(root)
  return path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)
}

/**
 * Follow a rename of `from` to `to` for `path`: `to` when `path` is `from`,
 * `to` + the remainder when `path` lives under `from`, or `null` when `path`
 * is unrelated. Trailing separators on either root are honoured, so `/a/`
 * remaps `/a/x` to `/b/x` rather than missing it (or producing `/b//x`).
 *
 * The single implementation shared by the store, the save coordinator and
 * the open-document remapper — they must agree on which paths a rename moves.
 */
export function remapPath(path: string, from: string, to: string): string | null {
  if (path === from) return to
  for (const separator of ["/", "\\"]) {
    const prefix = from.endsWith(separator) ? from : `${from}${separator}`
    if (path.startsWith(prefix)) {
      const targetPrefix = to.endsWith(separator) ? to : `${to}${separator}`
      return `${targetPrefix}${path.slice(prefix.length)}`
    }
  }
  return null
}
