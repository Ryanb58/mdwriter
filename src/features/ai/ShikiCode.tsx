import { Fragment, useEffect, useState, type CSSProperties, type ReactNode } from "react"
import {
  exceedsTokenizeBudget,
  getShikiHighlighter,
  resolveShikiLanguage,
  SHIKI_DARK_THEME,
  SHIKI_LIGHT_THEME,
  SHIKI_LONG_LINE_LENGTH,
  SHIKI_MAX_LINE_LENGTH,
  SHIKI_MAX_LONG_LINE_CHARS,
  type AppHighlighter,
  type ThemedToken,
} from "../../lib/shikiHighlighter"

/**
 * Syntax-highlight an assistant code block with the same lazily-loaded Shiki
 * instance the block editor uses (no second highlighter stack).
 *
 * - Only fenced blocks with an explicit, known language are highlighted —
 *   no auto-detection.
 * - The plain `fallback` renders first (and for unknown languages, until the
 *   grammar arrives, and for blocks over the caps), so a paint never blocks
 *   on a chunk load or on tokenizing.
 * - Tokens carry both theme colours as CSS variables (`--shiki-dark`,
 *   `--shiki-light`); App.css picks one per app theme.
 * - Output is React elements, never innerHTML.
 * - Shiki is far slower than highlight.js (~0.5 s for a 400-line TS block),
 *   so whole-block caps are tight: blocks over `MAX_HIGHLIGHT_LINES` /
 *   `MAX_HIGHLIGHT_CHARS` stay plain. Within the caps, tokenizing goes through
 *   a module-level FIFO that runs ONE block per idle slice
 *   (`requestIdleCallback`, else `setTimeout(0)`), so opening a chat with many
 *   finished blocks paints plain text at once and colours arrive one block at
 *   a time instead of freezing the UI for the sum of them.
 * - Tokenizing is whole-block, so it must not run per streamed chunk (that's
 *   quadratic in the block size). A block re-tokenizes only once the code has
 *   stopped changing for `SETTLE_MS` (e.g. the fence closed or the turn
 *   ended). Meanwhile the previous tokens render and the newly streamed tail
 *   is appended as plain text.
 * - Shiki's tokenizer is roughly quadratic in line length (one unbroken
 *   10,000-char line took ~7 s), so a block with any line over
 *   `MAX_HIGHLIGHT_LINE_LENGTH`, or more than `MAX_LONG_LINE_CHARS` in lines of
 *   `LONG_LINE_LENGTH`+ chars, stays plain too.
 */
export const MAX_HIGHLIGHT_LINES = 200
export const MAX_HIGHLIGHT_CHARS = 10_000
export const MAX_HIGHLIGHT_LINE_LENGTH = SHIKI_MAX_LINE_LENGTH
export const LONG_LINE_LENGTH = SHIKI_LONG_LINE_LENGTH
export const MAX_LONG_LINE_CHARS = SHIKI_MAX_LONG_LINE_CHARS
export const SETTLE_MS = 250
/** Upper bound on how long a queued block waits for an idle slice. */
export const HIGHLIGHT_IDLE_TIMEOUT_MS = 300

// ---------------------------------------------------------------------------
// Highlight queue: one tokenization per idle slice, FIFO.

interface HighlightJob {
  run: () => void
  cancelled: boolean
}

const highlightQueue: HighlightJob[] = []
let sliceScheduled = false

function scheduleSlice() {
  if (sliceScheduled || highlightQueue.length === 0) return
  sliceScheduled = true
  const ric = typeof window !== "undefined" ? window.requestIdleCallback : undefined
  if (typeof ric === "function") ric.call(window, runSlice, { timeout: HIGHLIGHT_IDLE_TIMEOUT_MS })
  else setTimeout(runSlice, 0)
}

function runSlice() {
  sliceScheduled = false
  // Drop cancelled jobs (unmounted / code changed), run exactly one live one.
  let job = highlightQueue.shift()
  while (job && job.cancelled) job = highlightQueue.shift()
  if (job) {
    try {
      job.run()
    } catch {
      /* a failed block stays plain; keep draining the queue */
    }
  }
  scheduleSlice()
}

/** Queue `run` for a later idle slice; returns a cancel function. */
function enqueueHighlight(run: () => void): () => void {
  const job: HighlightJob = { run, cancelled: false }
  highlightQueue.push(job)
  scheduleSlice()
  return () => {
    job.cancelled = true
    const i = highlightQueue.indexOf(job)
    if (i !== -1) highlightQueue.splice(i, 1)
  }
}

/** Test hook: jobs waiting for an idle slice. */
export function pendingHighlightJobCount(): number {
  return highlightQueue.length
}

/** Test hook: forget queued jobs and any scheduled slice. */
export function __resetHighlightQueueForTests() {
  highlightQueue.length = 0
  sliceScheduled = false
}

// ---------------------------------------------------------------------------

interface Highlighted {
  /** The code that was tokenized. */
  src: string
  lang: string
  tokens: ThemedToken[][]
  /** The tokens' text, to detect lossy round-trips (e.g. CRLF). */
  text: string
}

export function ShikiCode({
  code,
  language,
  fallback,
}: {
  code: string
  language: string | null
  fallback: ReactNode
}) {
  const langId = resolveShikiLanguage(language)
  const tooLarge = exceedsHighlightCap(code)
  // The code to tokenize next. Starts at the mount-time code so finished
  // messages highlight as soon as the grammar is ready.
  const [settled, setSettled] = useState(code)
  useEffect(() => {
    if (code === settled || tooLarge) return
    const t = setTimeout(() => setSettled(code), SETTLE_MS)
    return () => clearTimeout(t)
  }, [code, settled, tooLarge])

  const [ready, setReady] = useState<{ hl: AppHighlighter; lang: string } | null>(null)

  useEffect(() => {
    if (!langId) return
    let cancelled = false
    getShikiHighlighter()
      .then(async (hl) => {
        const lang = await hl.ensureLanguage(langId)
        if (!cancelled && lang) setReady({ hl, lang })
      })
      .catch(() => {
        /* fall back to plain text */
      })
    return () => {
      cancelled = true
    }
  }, [langId])

  const [highlighted, setHighlighted] = useState<Highlighted | null>(null)

  useEffect(() => {
    if (!ready || ready.lang !== langId || exceedsHighlightCap(settled)) return
    let live = true
    const cancel = enqueueHighlight(() => {
      if (!live) return
      let next: Highlighted | null = null
      try {
        const tokens = ready.hl.codeToTokens(settled, {
          lang: ready.lang,
          themes: { dark: SHIKI_DARK_THEME, light: SHIKI_LIGHT_THEME },
          defaultColor: false,
        }).tokens
        next = { src: settled, lang: ready.lang, tokens, text: tokensText(tokens) }
      } catch {
        next = null
      }
      setHighlighted(next)
    })
    return () => {
      live = false
      cancel()
    }
  }, [ready, langId, settled])

  // Streaming normally appends; show the highlighted prefix plus the plain
  // tail. Anything else (an edit mid-block, a CRLF-normalized token stream, a
  // language switch) falls back to plain text until the next settle.
  const tail =
    highlighted &&
    !tooLarge &&
    highlighted.lang === langId &&
    highlighted.text === highlighted.src &&
    code.startsWith(highlighted.src)
      ? code.slice(highlighted.src.length)
      : null
  if (!highlighted || tail === null) return <>{fallback}</>
  const { tokens } = highlighted
  return (
    <code className={`language-${language} shiki-code`}>
      {tokens.map((line, i) => (
        <Fragment key={i}>
          {line.map((t, j) => (
            <span key={j} className="shiki-token" style={tokenStyle(t)}>
              {t.content}
            </span>
          ))}
          {i < tokens.length - 1 ? "\n" : null}
        </Fragment>
      ))}
      {tail}
    </code>
  )
}

const CHAT_BUDGET = {
  maxChars: MAX_HIGHLIGHT_CHARS,
  maxLines: MAX_HIGHLIGHT_LINES,
  maxLineLength: MAX_HIGHLIGHT_LINE_LENGTH,
}

export function exceedsHighlightCap(code: string): boolean {
  return exceedsTokenizeBudget(code, CHAT_BUDGET)
}

function tokensText(tokens: ThemedToken[][]): string {
  return tokens.map((line) => line.map((t) => t.content).join("")).join("\n")
}

function tokenStyle(t: ThemedToken): CSSProperties | undefined {
  const s = t.htmlStyle
  if (!s) return undefined
  // Only the dual-theme custom properties (`--shiki-dark`, `--shiki-light`,
  // `--shiki-*-font-style`, …) — React passes `--*` keys through verbatim.
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(s)) {
    if (k.startsWith("--shiki-")) out[k] = v
  }
  return out as CSSProperties
}
