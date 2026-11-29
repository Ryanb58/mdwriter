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
 */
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

  const tokens = useMemo(() => {
    if (!ready || ready.lang !== langId) return null
    try {
      return ready.hl.codeToTokens(code, {
        lang: ready.lang,
        themes: { dark: SHIKI_DARK_THEME, light: SHIKI_LIGHT_THEME },
        defaultColor: false,
      }).tokens
    } catch {
      return null
    }
  }, [ready, langId, code])

  if (!tokens) return <>{fallback}</>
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
    </code>
  )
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
