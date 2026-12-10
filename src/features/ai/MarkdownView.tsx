import { memo, useState, useMemo, isValidElement, type ReactNode } from "react"
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { Check, Copy, ArrowsClockwise, Plus, Eye, FilePlus } from "@phosphor-icons/react"
import { useStore } from "../../lib/store"
import { fetchVaultNotes, flattenNotes } from "../../lib/vaultNotes"
import { decodeTarget, parseWikilink, resolveLinkTarget } from "../../lib/wikilinkResolve"
import { applyToOpenDoc, type ApplyOp } from "./applyToNote"
import { DiffModal } from "./DiffModal"
import { ShikiCode } from "./ShikiCode"
import { revealPath } from "../tree/treeLoader"

// Module-level so react-markdown never sees new plugin/transform/component
// identities between renders (inline arrays rebuild its unified processor).
const REMARK_PLUGINS = [remarkGfm]

function urlTransform(url: string): string {
  return url.startsWith("mdwriter:") ? url : defaultUrlTransform(url)
}

const COMPONENTS: Components = {
  a: ({ href, children, ...rest }) => {
    const url = href ?? ""
    if (url.startsWith("mdwriter:")) {
      const target = url.slice("mdwriter:".length)
      return (
        <button
          type="button"
          onClick={() => void openVaultFile(target)}
          className="wikilink text-accent hover:bg-accent-soft px-0.5 rounded"
          title={decodeTarget(target)}
        >
          {children}
        </button>
      )
    }
    return (
      <a href={url} target="_blank" rel="noreferrer" {...rest}>
        {children}
      </a>
    )
  },
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: ({ className, children, ...rest }) => (
    <code className={className} {...rest}>
      {children}
    </code>
  ),
}

/**
 * Render assistant text as markdown with GFM + syntax highlighting. Wikilinks
 * (`[[Name]]`) and bare vault-relative paths (`notes/foo.md`) become clickable
 * — they open the target file via the store.
 *
 * The renderer is intentionally permissive about the input being a partial
 * stream: react-markdown re-parses cheaply on each text change and degrades
 * gracefully on mid-token strings (an unclosed code fence renders as text).
 *
 * Memoized on `text`: finished messages never re-parse while a later one
 * streams.
 */
export const MarkdownView = memo(function MarkdownView({ text }: { text: string }) {
  const preprocessed = useMemo(() => preprocessLinks(text), [text])

  return (
    <div className="md-assistant text-text">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={COMPONENTS}
        urlTransform={urlTransform}
      >
        {preprocessed}
      </ReactMarkdown>
    </div>
  )
})

let latestVaultLink = 0

/** Open a wikilink or a vault-relative path. The sidebar can be partially loaded. */
async function openVaultFile(target: string) {
  const state = useStore.getState()
  const root = state.rootPath
  if (!root) return
  // Validate the decoded target before either resolving it or building a fallback path.
  const rel = normalizeTarget(decodeTarget(target))
  if (!rel) return
  const request = ++latestVaultLink
  let note = resolveLinkTarget(target, flattenNotes(state.tree, root))
  if (!note) {
    try {
      const notes = await fetchVaultNotes(root)
      note = resolveLinkTarget(target, notes)
    } catch {
      // Fall back to the expected vault-relative path when enumeration fails.
    }
    if (request !== latestVaultLink || useStore.getState().rootPath !== root) return
  }
  const full = note?.path ?? join(root, rel)
  useStore.getState().setSelected(full)
  void revealPath(full)
}

function normalizeTarget(s: string): string | null {
  const cleaned = s.trim().replace(/\\/g, "/").replace(/^(?:\/|\.\/)+/, "")
  if (!cleaned || cleaned.split("/").includes("..")) return null
  // Wikilink case: a bare name gets `.md` appended.
  if (!/\.[a-z0-9]+$/i.test(cleaned)) return `${cleaned}.md`
  return cleaned
}

function join(root: string, rel: string): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/"
  return root.replace(/[\\/]+$/, "") + sep + rel.replace(/\//g, sep)
}

/**
 * Turn `[[Name]]` and bare-looking markdown paths into proper links so
 * react-markdown handles them. Internal targets use a custom `mdwriter:`
 * scheme so the link renderer can dispatch to the store.
 *
 * Heuristics:
 *   - `[[Note]]` → `[Note](mdwriter:Note)`
 *   - Bare `path/to/note.md` (not inside a code span/block, not already a
 *     link) → `[path/to/note.md](mdwriter:path/to/note.md)`
 *
 * Path linking is deliberately conservative — we only touch tokens that look
 * like vault-relative markdown paths (contain a slash or end in `.md`).
 */
export function preprocessLinks(input: string): string {
  if (!input) return input

  // Match wikilinks and bare paths in a single pass so alias text is not
  // subsequently interpreted as another link.
  const links = /\[\[([^\]\n[]+)\]\]|(^|[\s,(])((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.(?:md|markdown))(?=$|[\s,.;:!?)])/g
  const out: string[] = []
  let cursor = 0

  for (const region of splitOutCode(input)) {
    if (region.code) {
      out.push(input.slice(cursor, region.end))
      cursor = region.end
      continue
    }
    const segment = input.slice(cursor, region.end)
    out.push(
      segment.replace(links, (full: string, inner: string | undefined, lead: string, path: string) => {
        if (inner !== undefined) {
          const { target, alias } = parseWikilink(inner)
          if (!target) return full
          const label = (alias ?? target).replace(/[\\*_~<&]/g, "\\$&")
          const encoded = encodeURIComponent(target).replace(/\(/g, "%28").replace(/\)/g, "%29")
          return `[${label}](mdwriter:${encoded})`
        }
        // Skip bare paths that are already inside a markdown link destination.
        if (lead === "(") return full
        return `${lead}[${path}](mdwriter:${encodeURIComponent(path)})`
      }),
    )
    cursor = region.end
  }

  return out.join("")
}

type Region = { end: number; code: boolean }

/**
 * Walk the string emitting alternating non-code and code regions so callers
 * can leave code spans/fences untouched. Fences (``` or ~~~, up to three
 * spaces of indent) win over inline backtick runs; an unterminated fence —
 * the normal state mid-stream — is code through the end of the string.
 */
export function splitOutCode(s: string): Region[] {
  const out: Region[] = []
  let i = 0
  // Both searches below can scan to the end of the string, so their results
  // are cached across iterations to keep the walk linear (a streamed reply
  // full of unmatched backticks would otherwise rescan per backtick).
  // - The next fence from `i` is unchanged until `i` passes its start (and
  //   "no fence after here" stays true for every later `i`).
  // - Per run length, the next closing run from `i` is unchanged until `i`
  //   passes it (and "no closing run" stays true for every later `i`).
  let fence: { start: number; end: number } | null = null
  let fenceValid = false
  const closeCache = new Map<number, number>()
  while (i < s.length) {
    if (!fenceValid || (fence && i > fence.start)) {
      fence = findNextFence(s, i)
      fenceValid = true
    }
    const tick = s.indexOf("`", i)
    const tickUsable = tick !== -1 && (!fence || tick < fence.start)
    if (fence && !tickUsable) {
      out.push({ end: fence.start, code: false })
      out.push({ end: fence.end, code: true })
      i = fence.end
      continue
    }
    if (!tickUsable) {
      out.push({ end: s.length, code: false })
      break
    }
    // Inline code — backtick run. It can't extend into a fence below it.
    const run = countRun(s, tick, "`")
    let closeIdx = closeCache.get(run)
    if (closeIdx === undefined || (closeIdx !== -1 && closeIdx < tick + run)) {
      closeIdx = findClosingRun(s, tick + run, "`", run)
      closeCache.set(run, closeIdx)
    }
    if (closeIdx === -1 || (fence && closeIdx >= fence.start)) {
      // Unmatched run: literal backticks; keep scanning after them.
      out.push({ end: tick + run, code: false })
      i = tick + run
      continue
    }
    out.push({ end: tick, code: false })
    out.push({ end: closeIdx + run, code: true })
    i = closeIdx + run
  }
  return out
}

/**
 * Find the first fenced code block whose opening line starts at or after
 * `from`. Returns its span (opening fence through the closing fence line, or
 * end of string when unterminated).
 */
function findNextFence(s: string, from: number): { start: number; end: number } | null {
  let lineStart: number
  if (from === 0 || s[from - 1] === "\n") lineStart = from
  else {
    const nl = s.indexOf("\n", from)
    if (nl === -1) return null
    lineStart = nl + 1
  }
  while (lineStart < s.length) {
    const nl = s.indexOf("\n", lineStart)
    const lineEnd = nl === -1 ? s.length : nl
    let p = lineStart
    while (p < lineEnd && p - lineStart < 3 && s[p] === " ") p++
    const ch = s[p]
    if (ch === "`" || ch === "~") {
      const run = countRun(s, p, ch)
      // Backtick fences can't carry backticks in their info string.
      const info = s.slice(p + run, lineEnd)
      if (run >= 3 && !(ch === "`" && info.includes("`"))) {
        return { start: p, end: findFenceClose(s, nl === -1 ? s.length : nl + 1, ch, run) }
      }
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  return null
}

/** End offset (after the closing line) of a fence opened with `run` × `ch`. */
function findFenceClose(s: string, from: number, ch: string, run: number): number {
  let lineStart = from
  while (lineStart < s.length) {
    const nl = s.indexOf("\n", lineStart)
    const lineEnd = nl === -1 ? s.length : nl
    let p = lineStart
    while (p < lineEnd && p - lineStart < 3 && s[p] === " ") p++
    if (s[p] === ch) {
      const closeRun = countRun(s, p, ch)
      if (closeRun >= run && s.slice(p + closeRun, lineEnd).trim() === "") {
        return nl === -1 ? s.length : nl + 1
      }
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  // Unterminated (e.g. still streaming) — code through the end.
  return s.length
}

function countRun(s: string, i: number, ch: string): number {
  let n = 0
  while (i + n < s.length && s[i + n] === ch) n++
  return n
}

function findClosingRun(s: string, from: number, ch: string, run: number): number {
  let i = from
  while (i < s.length) {
    if (s[i] === ch) {
      const r = countRun(s, i, ch)
      if (r === run) return i
      i += r
    } else {
      i++
    }
  }
  return -1
}

function CodeBlock({ children }: { children: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const { text, language } = useMemo(() => extractCodeText(children), [children])
  const isMarkdown = language === "markdown" || language === "md"

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="relative my-2 group">
      {/* With a language label, the top padding reserves a strip for the
          badge so it never sits on top of the first code line. */}
      <pre
        className={`bg-elevated border border-border rounded-md overflow-x-auto text-[12px] leading-relaxed p-3 pr-9 font-mono${language ? " pt-7" : ""}`}
      >
        <ShikiCode code={text} language={language} fallback={children} />
      </pre>
      {language && (
        <span data-testid="code-language" className="absolute top-1.5 left-3 text-[10px] uppercase tracking-[0.14em] text-text-subtle pointer-events-none select-none">
          {language}
        </span>
      )}
      <button
        type="button"
        onClick={onCopy}
        className="absolute top-1.5 right-1.5 p-1 rounded text-text-subtle hover:text-text hover:bg-surface opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
        title={copied ? "Copied" : "Copy code"}
        aria-label={copied ? "Copied" : "Copy code"}
      >
        {copied ? <Check size={11} weight="bold" /> : <Copy size={11} />}
      </button>
      {isMarkdown && <ApplyToolbar markdown={text} />}
    </div>
  )
}

/**
 * Bottom toolbar attached to assistant-authored markdown blocks. Lets the
 * user merge the suggestion into their active document. The buttons are
 * disabled when there's no open doc; "Replace selection" additionally
 * requires an active selection in the editor.
 */
function ApplyToolbar({ markdown }: { markdown: string }) {
  const hasDoc = useStore((s) => s.openDoc != null)
  const hasSelection = useStore((s) => !!s.editorSelection?.text)
  const [diff, setDiff] = useState<{ op: ApplyOp; label: string } | null>(null)
  const [flash, setFlash] = useState<string | null>(null)

  const run = (op: ApplyOp, label: string) => {
    const result = applyToOpenDoc(op)
    if (!result.ok) {
      setFlash(result.reason)
      setTimeout(() => setFlash(null), 2500)
      return
    }
    setFlash(`${label} ✓`)
    setTimeout(() => setFlash(null), 1500)
  }

  return (
    <>
      <div className="mt-1 flex items-center gap-1 text-[11px] text-text-subtle">
        <ApplyBtn
          icon={<ArrowsClockwise size={11} />}
          label="Replace selection"
          disabled={!hasDoc || !hasSelection}
          onClick={() => run({ kind: "replace-selection", markdown }, "Replaced selection")}
        />
        <ApplyBtn
          icon={<Plus size={11} weight="bold" />}
          label="Append"
          disabled={!hasDoc}
          onClick={() => run({ kind: "append", markdown }, "Appended")}
        />
        <ApplyBtn
          icon={<FilePlus size={11} />}
          label="Replace note"
          disabled={!hasDoc}
          onClick={() => run({ kind: "replace-all", markdown }, "Replaced note")}
        />
        <ApplyBtn
          icon={<Eye size={11} />}
          label="Diff"
          disabled={!hasDoc}
          onClick={() => setDiff({ op: { kind: "replace-all", markdown }, label: "Replace note" })}
        />
        {flash && <span className="ml-2 text-text-muted">{flash}</span>}
      </div>
      {diff && <DiffModal op={diff.op} label={diff.label} onClose={() => setDiff(null)} />}
    </>
  )
}

function ApplyBtn({
  icon, label, onClick, disabled,
}: {
  icon: React.ReactNode
  label: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      className="flex items-center gap-1 px-1.5 py-0.5 rounded text-text-subtle hover:text-text hover:bg-elevated disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
    >
      {icon}
      <span>{label}</span>
    </button>
  )
}

/**
 * Pull the raw code text and language hint out of a react-markdown `<pre>`
 * subtree. The subtree is always a single `<code>` whose className is
 * `language-<lang>` when GFM detects a fenced language.
 */
function extractCodeText(node: ReactNode): { text: string; language: string | null } {
  let text = ""
  let language: string | null = null

  const walk = (n: ReactNode): void => {
    if (n === null || n === undefined || typeof n === "boolean") return
    if (typeof n === "string" || typeof n === "number") {
      text += String(n)
      return
    }
    if (Array.isArray(n)) {
      n.forEach(walk)
      return
    }
    if (isValidElement(n)) {
      const el = n as React.ReactElement<{ className?: string; children?: ReactNode }>
      const cls = el.props.className ?? ""
      const m = /language-([\w-]+)/.exec(cls)
      if (m && !language) language = m[1]
      walk(el.props.children)
    }
  }
  walk(node)
  // Strip the trailing newline react-markdown keeps at the end of a fence.
  return { text: text.replace(/\n$/, ""), language }
}
