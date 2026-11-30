import { Fragment, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react"
import {
  getShikiHighlighter,
  resolveShikiLanguage,
  SHIKI_DARK_THEME,
  SHIKI_LIGHT_THEME,
  type AppHighlighter,
  type ThemedToken,
} from "../../lib/shikiHighlighter"

/**
 * Syntax-highlight an assistant code block with the same lazily-loaded Shiki
 * instance the block editor uses (no second highlighter stack).
 *
 * - Only fenced blocks with an explicit, known language are highlighted —
 *   no auto-detection.
 * - Until the grammar arrives (or for unknown languages) the plain
 *   `fallback` renders, so streaming text never blocks on a chunk load.
 * - Tokens carry both theme colours as CSS variables (`--shiki-dark`,
 *   `--shiki-light`); App.css picks one per app theme.
 * - Output is React elements, never innerHTML.
 * - Tokenizing is whole-block, so it must not run per streamed chunk (that's
 *   quadratic in the block size). Blocks over `MAX_HIGHLIGHT_LINES` /
 *   `MAX_HIGHLIGHT_CHARS` stay plain; smaller blocks re-tokenize only once
 *   the code has stopped changing for `SETTLE_MS` (e.g. the fence closed or
 *   the turn ended). Meanwhile the previous tokens render and the newly
 *   streamed tail is appended as plain text.
 * - Shiki's tokenizer is roughly quadratic in line length (one unbroken
 *   10,000-char line took ~7 s), so a block with any line over
 *   `MAX_HIGHLIGHT_LINE_LENGTH`, or more than `MAX_LONG_LINE_CHARS` in lines of
 *   `LONG_LINE_LENGTH`+ chars, stays plain too.
 */
export const MAX_HIGHLIGHT_LINES = 400
export const MAX_HIGHLIGHT_CHARS = 30_000
export const MAX_HIGHLIGHT_LINE_LENGTH = 1_500
export const LONG_LINE_LENGTH = 500
export const MAX_LONG_LINE_CHARS = 6_000
export const SETTLE_MS = 250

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
  // The code last tokenized. Starts at the mount-time code so finished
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

  const highlighted = useMemo(() => {
    if (!ready || ready.lang !== langId || exceedsHighlightCap(settled)) return null
    try {
      const tokens = ready.hl.codeToTokens(settled, {
        lang: ready.lang,
        themes: { dark: SHIKI_DARK_THEME, light: SHIKI_LIGHT_THEME },
        defaultColor: false,
      }).tokens
      return { tokens, text: tokensText(tokens) }
    } catch {
      return null
    }
  }, [ready, langId, settled])

  // Streaming normally appends; show the highlighted prefix plus the plain
  // tail. Anything else (an edit mid-block, a CRLF-normalized token stream)
  // falls back to plain text until the next settle.
  const tail = highlighted && !tooLarge && highlighted.text === settled && code.startsWith(settled)
    ? code.slice(settled.length)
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

export function exceedsHighlightCap(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true
  let lines = 0
  let longChars = 0
  // One indexOf pass over the newlines; no split, no per-line strings.
  for (let start = 0; ; ) {
    const nl = code.indexOf("\n", start)
    const end = nl === -1 ? code.length : nl
    const len = end - start
    if (++lines > MAX_HIGHLIGHT_LINES || len > MAX_HIGHLIGHT_LINE_LENGTH) return true
    if (len >= LONG_LINE_LENGTH && (longChars += len) > MAX_LONG_LINE_CHARS) return true
    if (nl === -1) return false
    start = nl + 1
  }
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
