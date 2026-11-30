export type MarkdownRiskCode =
  | "html-comment"
  | "footnote"
  | "reference-definition"
  | "link-title"
  | "mdx"
  | "raw-html"
  | "inline-html"
  | "math"
  | "directive"
  | "table-alignment"
  | "code-fence-metadata"
  | "multi-paragraph-quote"
  | "ambiguous-frontmatter"

export type MarkdownRisk = { code: MarkdownRiskCode; label: string }

const RISK_LABELS: Record<MarkdownRiskCode, string> = {
  "html-comment": "HTML comments",
  footnote: "footnotes",
  "reference-definition": "reference-style links",
  "link-title": "link or image titles",
  mdx: "MDX or JSX",
  "raw-html": "raw HTML blocks",
  "inline-html": "inline HTML",
  math: "display math",
  directive: "directives",
  "table-alignment": "table alignment",
  "code-fence-metadata": "code fence metadata",
  "multi-paragraph-quote": "multi-paragraph blockquotes",
  "ambiguous-frontmatter": "frontmatter that needs raw editing",
}

const RISK_ORDER = Object.keys(RISK_LABELS) as MarkdownRiskCode[]

type Line = { text: string; start: number; end: number }

const RAW_BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "script",
  "style",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "pre",
  "textarea",
  "ul",
])

const VOID_RAW_BLOCK_TAGS = new Set([
  "area",
  "base",
  "basefont",
  "br",
  "col",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

/**
 * Detect source constructs that BlockNote 0.50 cannot reliably preserve.
 * This is intentionally a conservative syntax scanner rather than a second
 * Markdown parser. Protected code regions are blanked without removing
 * newlines so the remaining line-oriented checks keep their shape.
 */
export function detectMarkdownRisks(body: string): MarkdownRisk[] {
  const source = body.replace(/\r\n?/g, "\n")
  const found = new Set<MarkdownRiskCode>()
  // UTF-16 code units, not code points: every offset below (`linesOf`,
  // regex indices, `String#indexOf`) is a UTF-16 offset, so indexing a
  // code-point array with them drifts by one per astral character (emoji)
  // and masks the wrong region. A typed array also avoids allocating one
  // string per character and the cost of joining them back.
  const chars = toCodeUnits(source)
  const lines = linesOf(source)

  maskFencedCode(source, lines, chars, found)
  maskIndentedCode(lines, chars)
  maskEscapes(chars)
  maskInlineCode(chars)
  const visible = fromCodeUnits(chars)
  detectAmbiguousFrontmatter(visible, found)

  // Raw HTML is masked only for the two HTML/MDX classifiers. Other named
  // constructs still deserve their own labels when they occur inside a raw
  // block, and all of them already operate on code/escape-protected text.
  // `chars` is not read again, so it is reused as the raw-HTML mask buffer.
  maskRawHtmlBlocks(visible, chars, found)
  const outsideRawHtml = fromCodeUnits(chars)

  if (/<!--/.test(visible)) found.add("html-comment")
  if (/\[\^[^\]\n]+\]/.test(visible)) found.add("footnote")
  if (/^ {0,3}\[(?!\^)[^\]\n]+\]:\s*\S+/m.test(visible)) {
    found.add("reference-definition")
  }
  if (hasInlineLinkTitle(visible)) found.add("link-title")
  if (hasMdx(outsideRawHtml)) found.add("mdx")
  if (hasInlineHtml(outsideRawHtml)) found.add("inline-html")
  if (hasDisplayMath(visible)) found.add("math")
  if (/^ {0,3}:{3,}(?:[^:]|$)/m.test(visible)) found.add("directive")
  if (hasAlignedTableDelimiter(visible)) found.add("table-alignment")
  if (hasMultiParagraphQuote(visible)) found.add("multi-paragraph-quote")

  return RISK_ORDER.filter((code) => found.has(code)).map((code) => ({
    code,
    label: RISK_LABELS[code],
  }))
}

function linesOf(text: string): Line[] {
  const lines: Line[] = []
  let start = 0
  for (let index = 0; index <= text.length; index += 1) {
    if (index !== text.length && text[index] !== "\n") continue
    lines.push({ text: text.slice(start, index), start, end: index })
    start = index + 1
  }
  return lines
}

type CodeUnits = Uint16Array

const NEWLINE = 0x0a
const SPACE = 0x20
const BACKSLASH = 0x5c
const LESS_THAN = 0x3c
const BACKTICK = 0x60
const TILDE = 0x7e

function toCodeUnits(text: string): CodeUnits {
  const units = new Uint16Array(text.length)
  for (let index = 0; index < text.length; index += 1) units[index] = text.charCodeAt(index)
  return units
}

// `ignoreBOM`: a leading U+FEFF is content here and must keep its slot, or
// every later offset shifts by one.
const utf16Decoder = new TextDecoder("utf-16le", { ignoreBOM: true })

function fromCodeUnits(units: CodeUnits): string {
  return utf16Decoder.decode(units)
}

function maskRange(chars: CodeUnits, start: number, end: number): void {
  for (let index = start; index < end; index += 1) {
    if (chars[index] !== NEWLINE) chars[index] = SPACE
  }
}

function detectAmbiguousFrontmatter(
  source: string,
  found: Set<MarkdownRiskCode>,
): void {
  // First line is exactly `---` …
  if (!source.startsWith("---") || (source.length > 3 && source[3] !== "\n")) return
  // … and no later line is exactly `---`.
  let from = 3
  for (;;) {
    const at = source.indexOf("\n---", from)
    if (at < 0) break
    const after = at + 4
    if (after === source.length || source[after] === "\n") return
    from = at + 1
  }
  found.add("ambiguous-frontmatter")
}

function maskFencedCode(
  source: string,
  lines: readonly Line[],
  chars: CodeUnits,
  found: Set<MarkdownRiskCode>,
): void {
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
    const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(
      withoutBlockquotePrefix(line.text),
    )
    if (!match) continue

    const marker = match[1]
    const info = match[2].trim()
    // A backtick fence info string cannot itself contain a backtick. Treat
    // such a line as an inline code span so the inline masker can handle it.
    if (marker[0] === "`" && info.includes("`")) continue

    const tokens = info ? info.split(/\s+/) : []
    const language = tokens[0]?.toLowerCase() ?? ""
    if (["math", "latex", "katex"].includes(language)) found.add("math")
    if (
      tokens.length > 1 ||
      (tokens.length === 1 && (/^[{[]/.test(tokens[0]) || tokens[0].includes("=")))
    ) {
      found.add("code-fence-metadata")
    }

    let lastLine = lines.length - 1
    for (let candidate = lineIndex + 1; candidate < lines.length; candidate += 1) {
      const closing = /^ {0,3}(`+|~+)\s*$/.exec(
        withoutBlockquotePrefix(lines[candidate].text),
      )
      if (
        closing &&
        closing[1][0] === marker[0] &&
        closing[1].length >= marker.length
      ) {
        lastLine = candidate
        break
      }
    }

    const end = lastLine + 1 < lines.length ? lines[lastLine + 1].start : source.length
    maskRange(chars, line.start, end)
    lineIndex = lastLine
  }
}

function withoutBlockquotePrefix(line: string): string {
  return line.replace(/^ {0,3}(?:>[ \t]?)+/, "")
}

function maskIndentedCode(lines: readonly Line[], chars: CodeUnits): void {
  // The list content indent in effect for the current line, carried forward
  // in one pass. Equivalent to scanning backwards from each line to the
  // nearest non-blank line that is either a list marker (its content
  // column) or unindented (no list), skipping indented non-marker lines —
  // but linear instead of quadratic across a long indented run.
  let listIndent: number | null = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const text = line.text
    const indentation = leadingIndentColumns(text)

    // List content is indented relative to its marker. Four absolute spaces
    // can therefore still be ordinary nested Markdown; only mask it as code
    // once it reaches four columns beyond the active list content indent.
    if (indentation >= 4 && !(listIndent !== null && indentation < listIndent + 4)) {
      maskRange(chars, line.start, line.end)
    }

    if (!text.trim()) continue
    const marker = LIST_MARKER.exec(text)
    if (marker) listIndent = textColumns(marker[0])
    else if (indentation === 0) listIndent = null
  }
}

const LIST_MARKER = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)/

function leadingIndentColumns(text: string): number {
  let columns = 0
  for (const character of text) {
    if (character === " ") columns += 1
    else if (character === "\t") columns += 4 - (columns % 4)
    else break
  }
  return columns
}

function textColumns(text: string): number {
  let columns = 0
  for (const character of text) {
    columns += character === "\t" ? 4 - (columns % 4) : 1
  }
  return columns
}

const ESCAPED_TAG_OPENER = /<([a-z][\w-]*)\b[^<>\n]*>/iy

type ClosingSearch = { from: number; found: { start: number; end: number } | null }

/**
 * First `</tag>` at or after `from` in `source` (case-insensitive). Results
 * are cached per tag name: a later search from a position no earlier than a
 * cached one, and no later than the cached hit, has the same answer. That
 * keeps a run of escaped openers without closers linear instead of
 * re-scanning the rest of the document for each.
 */
function findClosingTag(
  source: string,
  tagName: string,
  from: number,
  cache: Map<string, ClosingSearch>,
): { start: number; end: number } | null {
  const key = tagName.toLowerCase()
  const cached = cache.get(key)
  if (cached && from >= cached.from && (cached.found === null || cached.found.start >= from)) {
    return cached.found
  }
  const tag = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const pattern = new RegExp(`</${tag}\\s*>`, "gi")
  pattern.lastIndex = from
  const match = pattern.exec(source)
  const found = match ? { start: match.index, end: match.index + match[0].length } : null
  cache.set(key, { from, found })
  return found
}

function maskEscapes(chars: CodeUnits): void {
  const source = fromCodeUnits(chars)
  const closingCache = new Map<string, ClosingSearch>()
  for (let index = 0; index + 1 < chars.length; index += 1) {
    if (chars[index] !== BACKSLASH || chars[index + 1] === NEWLINE) continue

    // A line-leading `\[` is itself a display-math delimiter, not an
    // escaped ordinary bracket. Keep that opener visible for the math scan;
    // doubled backslashes and bracket text without delimiter whitespace still
    // follow the normal escape-masking path below.
    if (isDisplayMathBracketOpener(source, index)) continue

    if (chars[index + 1] === LESS_THAN) {
      // Sticky match at the offset instead of slicing the rest of the
      // document for every `\<`.
      ESCAPED_TAG_OPENER.lastIndex = index + 1
      const opener = ESCAPED_TAG_OPENER.exec(source)
      if (opener) {
        const openerEnd = index + 1 + opener[0].length
        maskRange(chars, index, openerEnd)

        if (!/\/\s*>$/.test(opener[0])) {
          const closing = findClosingTag(source, opener[1], openerEnd, closingCache)
          if (closing) maskRange(chars, closing.start, closing.end)
        }

        index = openerEnd - 1
        continue
      }
    }

    if (chars[index + 1] === BACKTICK || chars[index + 1] === TILDE) {
      const marker = chars[index + 1]
      let runLength = 1
      while (chars[index + 1 + runLength] === marker) runLength += 1
      if (runLength >= 3) {
        let end = index + 1 + runLength
        while (end < chars.length && chars[end] !== NEWLINE) end += 1
        maskRange(chars, index, end)
        index = end - 1
        continue
      }
    }
    chars[index] = SPACE
    chars[index + 1] = SPACE
    index += 1
  }
}

function isDisplayMathBracketOpener(source: string, index: number): boolean {
  if (source[index + 1] !== "[") return false
  // Only up to three spaces may precede the backslash on its line. Walk back
  // at most four characters rather than slicing the whole line prefix.
  let cursor = index - 1
  let spaces = 0
  while (cursor >= 0 && source[cursor] === " " && spaces < 4) {
    cursor -= 1
    spaces += 1
  }
  if (spaces > 3) return false
  if (cursor >= 0 && source[cursor] !== "\n") return false
  const after = source[index + 2]
  return after === undefined || after === "\n" || after === " " || after === "\t"
}

function maskInlineCode(chars: CodeUnits): void {
  // Collect maximal backtick runs once. An opener run closes at the next run
  // of exactly the same length; precomputing that "next same-length run"
  // makes an unmatched opener O(1) instead of a scan to end of document.
  const runStarts: number[] = []
  const runLengths: number[] = []
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] !== BACKTICK) continue
    let length = 1
    while (chars[index + length] === BACKTICK) length += 1
    runStarts.push(index)
    runLengths.push(length)
    index += length - 1
  }

  const nextSame = new Array<number>(runStarts.length)
  const lastSeen = new Map<number, number>()
  for (let run = runStarts.length - 1; run >= 0; run -= 1) {
    nextSame[run] = lastSeen.get(runLengths[run]) ?? -1
    lastSeen.set(runLengths[run], run)
  }

  for (let run = 0; run < runStarts.length; run += 1) {
    const closing = nextSame[run]
    if (closing < 0) continue
    // Runs strictly between opener and closer are swallowed by the span.
    maskRange(chars, runStarts[run], runStarts[closing] + runLengths[closing])
    run = closing
  }
}

function maskRawHtmlBlocks(
  current: string,
  chars: CodeUnits,
  found: Set<MarkdownRiskCode>,
): void {
  const lines = linesOf(current)

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]
    const special = /^ {0,3}(?:<\?|<![A-Z]|<!\[CDATA\[)/i.test(line.text)
    if (special) {
      found.add("raw-html")
      maskRange(chars, line.start, line.end)
      continue
    }

    const closingOnly = /^ {0,3}<\/([a-z][\w-]*)\s*>\s*$/i.exec(line.text)
    if (closingOnly && RAW_BLOCK_TAGS.has(closingOnly[1].toLowerCase())) {
      found.add("raw-html")
      maskRange(chars, line.start, line.end)
      continue
    }

    // CommonMark raw-block starts do not require the opening tag to finish on
    // the same line. Root-level indented code was already masked above, so
    // allowing retained indentation here also covers normal list content.
    const opener = /^[ \t]*<([a-z][\w-]*)(?=[\s/>]|$)/i.exec(line.text)
    const tag = opener?.[1].toLowerCase()
    if (!tag || !RAW_BLOCK_TAGS.has(tag)) continue

    found.add("raw-html")
    let lastLine = lineIndex
    const closePattern = new RegExp(`</${tag}\\s*>`, "i")
    if (
      !VOID_RAW_BLOCK_TAGS.has(tag) &&
      !closePattern.test(line.text) &&
      !/\/\s*>\s*$/.test(line.text)
    ) {
      for (let candidate = lineIndex + 1; candidate < lines.length; candidate += 1) {
        lastLine = candidate
        if (
          closePattern.test(lines[candidate].text) ||
          lines[candidate].text.trim() === ""
        ) {
          break
        }
      }
    }

    const end = lastLine + 1 < lines.length ? lines[lastLine + 1].start : chars.length
    maskRange(chars, line.start, end)
    lineIndex = lastLine
  }
}

function hasInlineLinkTitle(text: string): boolean {
  if (text.indexOf("](") < 0) return false
  const labelEnds = matchingCloses(text, 0x5b, 0x5d) // `[` `]`
  for (const [, labelEnd] of labelEnds) {
    // Every opener with a match is visited (in opener order doesn't matter:
    // the answer is "does any link have a title").
    if (text.charCodeAt(labelEnd + 1) !== 0x28) continue // `(`

    let depth = 0
    let quote: '"' | "'" | null = null
    let close = -1
    const start = labelEnd + 2

    for (let index = start; index < text.length; index += 1) {
      const char = text[index]
      if (quote) {
        if (char === quote && text[index - 1] !== "\\") quote = null
        continue
      }
      if (char === '"' || char === "'") {
        quote = char
      } else if (char === "(") {
        depth += 1
      } else if (char === ")") {
        if (depth === 0) {
          close = index
          break
        }
        depth -= 1
      }
    }

    if (close < 0) continue
    const inside = text.slice(start, close)
    if (/(?:^|\s)(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))\s*$/.test(inside)) {
      return true
    }
  }
  return false
}

/**
 * Pair every `open` with the first `close` at which the nesting depth counted
 * from that opener returns to zero — the same answer a forward depth scan
 * from each opener gives, computed for all openers in one pass with a stack.
 * Openers with no such close are absent from the map.
 */
function matchingCloses(text: string, open: number, close: number): Map<number, number> {
  const pairs = new Map<number, number>()
  const stack: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === open) stack.push(index)
    else if (code === close && stack.length > 0) pairs.set(stack.pop() as number, index)
  }
  return pairs
}

function hasMdx(text: string): boolean {
  // A tag start is sufficient: BlockNote can discard an incomplete or
  // multiline custom component before a same-line `>` ever appears.
  const jsxTag = /<\/?[A-Z][\w.-]*(?=[\s/>])/
  const jsxFragment = /<\/?>/
  const esm = /^(?:import\s+(?:[^\n]+\s+from\s+|["'])|export\s+(?:default\b|const\b|let\b|var\b|function\b|class\b|\{))/m
  return (
    jsxTag.test(text) ||
    jsxFragment.test(text) ||
    esm.test(text) ||
    hasBalancedMdxExpression(text)
  )
}

function hasBalancedMdxExpression(text: string): boolean {
  if (text.indexOf("{") < 0) return false
  const closes = matchingCloses(text, 0x7b, 0x7d) // `{` `}`
  if (closes.size === 0) return false

  // Bare placeholders and prose set notation round-trip through the pinned
  // BlockNote converter. Reserve raw mode for clear JavaScript/MDX signals:
  // `/*`, `=>`, `&&`, `||` or any of `+*/%?:=`. (`/*` and `=>` are already
  // implied by the single-character class, so a balanced `{…}` qualifies iff
  // its interior contains one of those characters or a `&&` / `||` pair.)
  // Trimming the interior never removes a signal character, so instead of
  // slicing each expression, precompute the next signal position.
  const nextSignal = new Int32Array(text.length + 1)
  let next = -1
  nextSignal[text.length] = -1
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const code = text.charCodeAt(index)
    if (isMdxSignalChar(code)) next = index + 1 // end (exclusive) of the signal
    else if ((code === 0x26 || code === 0x7c) && text.charCodeAt(index + 1) === code) next = index + 2
    nextSignal[index] = next
  }

  for (const [start, end] of closes) {
    // Original order is irrelevant: the result is "any balanced `{…}` whose
    // interior holds a signal".
    const signalEnd = nextSignal[start + 1]
    if (signalEnd >= 0 && signalEnd <= end) return true
  }
  return false
}

/** `+ * / % ? : =` */
function isMdxSignalChar(code: number): boolean {
  return (
    code === 0x2b || code === 0x2a || code === 0x2f || code === 0x25 ||
    code === 0x3f || code === 0x3a || code === 0x3d
  )
}

function hasInlineHtml(text: string): boolean {
  const tag = /<\/?([a-z][\w-]*)(?:\s[^<>\n]*?)?\s*\/?>/g
  // Canonical block HTML has already been masked. Any tag still visible is
  // inline HTML, including block-tag names used in the middle of prose.
  return tag.test(text)
}

function hasDisplayMath(text: string): boolean {
  return /(^|[^$])\$\$(?!\$)/.test(text) || /^ {0,3}\\\[(?:\s.*)?$/m.test(text)
}

function hasAlignedTableDelimiter(text: string): boolean {
  // A delimiter row needs both a `|` and a `---` run; skip the per-line
  // split entirely when the document has neither (the common case).
  if (text.indexOf("---") < 0 || text.indexOf("|") < 0) return false
  return text.split("\n").some((line) => {
    if (line.indexOf("|") < 0 || line.indexOf("---") < 0) return false
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "")
    const cells = trimmed.split("|").map((cell) => cell.trim())
    return (
      cells.length >= 2 &&
      cells.every((cell) => /^:?-{3,}:?$/.test(cell)) &&
      cells.some((cell) => cell.startsWith(":") || cell.endsWith(":"))
    )
  })
}

function hasMultiParagraphQuote(text: string): boolean {
  let insideQuote = false
  let sawContent = false
  let sawQuotedBlank = false

  for (const line of text.split("\n")) {
    const quote = /^ {0,3}>[ \t]?(.*)$/.exec(line)
    if (!quote) {
      insideQuote = false
      sawContent = false
      sawQuotedBlank = false
      continue
    }

    if (!insideQuote) insideQuote = true
    if (quote[1].trim() === "") {
      if (sawContent) sawQuotedBlank = true
    } else {
      if (sawContent && sawQuotedBlank) return true
      sawContent = true
    }
  }

  return false
}
