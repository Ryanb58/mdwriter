/**
 * Pure helpers over the canonical document text. `text` is the full file
 * contents — frontmatter (if any) is a `[start, end)` byte slice; everything
 * after is the body. All mutations are string → string; no state.
 *
 * Invariants (the whole point of this module):
 *
 * 1. Body bytes are preserved verbatim when only frontmatter is mutated.
 *    `setBody` / `removeFrontmatterField` / `setFrontmatterField` never
 *    rewrite or trim the body region.
 *
 * 2. Frontmatter bytes are preserved verbatim when only the body changes.
 *    `setBody` splices text after the frontmatter region; the YAML bytes
 *    are untouched.
 *
 * 3. YAML lines that the simple parser can't model (multiline nested
 *    mappings, anchors, flow-style maps) survive `setFrontmatterField`
 *    on a *different* key. The mutation is line-targeted: we find the
 *    affected key's line in the original YAML text and splice only those
 *    bytes. Unrelated lines pass through untouched.
 */

export type ParsedDoc = {
  /** `[start, end)` of the entire frontmatter region (fences + separator)
   *  or `null` if absent. */
  frontmatterRange: { start: number; end: number } | null
  /** Parsed scalar/array values from the YAML region. Empty when no FM.
   *  Lines our simple parser can't model are silently skipped — see the
   *  splice-based mutators for how they're preserved on edit. */
  values: Record<string, unknown>
  /** The body slice — equal to `text.slice(frontmatterRange?.end ?? 0)`. */
  body: string
  /** YAML parse error (if any). Reserved for catastrophic failures; the
   *  lenient parser does not flip this for individual unparseable lines. */
  parseError: string | null
}

type FrontmatterBounds = {
  yamlStart: number
  yamlEnd: number
  bodyStart: number
}

function skipLineBreak(text: string, at: number): number {
  if (text[at] === "\n") return at + 1
  if (text.startsWith("\r\n", at)) return at + 2
  return at
}

/** Use the same exact fence boundaries for parsing, display and every splice. */
function frontmatterBounds(text: string): FrontmatterBounds | null {
  if (!text.startsWith("---")) return null
  const yamlStart = skipLineBreak(text, 3)
  if (yamlStart === 3) return null
  let cursor = yamlStart - 1
  while (true) {
    const close = text.indexOf("\n---", cursor)
    if (close < 0) return null
    const end = close + 4
    const after = skipLineBreak(text, end)
    if (after !== end || end === text.length) {
      return { yamlStart, yamlEnd: close + 1, bodyStart: skipLineBreak(text, after) }
    }
    cursor = end
  }
}

/** Match the document's first line ending when adding new lines. */
export function lineEnding(text: string): "\n" | "\r\n" {
  const lf = text.indexOf("\n")
  return lf > 0 && text[lf - 1] === "\r" ? "\r\n" : "\n"
}

/**
 * Index of the first body character — the end of the frontmatter region
 * (`parseDoc(text).frontmatterRange.end`), or `0` when there is no
 * frontmatter. A present envelope always ends at index ≥ 7, so `0` is
 * unambiguous. Never parses YAML; cheap enough for every keystroke.
 */
export function findFrontmatterEnd(text: string): number {
  return frontmatterBounds(text)?.bodyStart ?? 0
}

export function parseDoc(text: string): ParsedDoc {
  const bounds = frontmatterBounds(text)
  if (!bounds) return { frontmatterRange: null, values: {}, body: text, parseError: null }
  let values: Record<string, unknown> = {}
  let parseError: string | null = null
  try {
    values = parseSimpleYaml(text.slice(bounds.yamlStart, bounds.yamlEnd))
  } catch (e) {
    parseError = e instanceof Error ? e.message : String(e)
  }
  return {
    frontmatterRange: { start: 0, end: bounds.bodyStart },
    values,
    body: text.slice(bounds.bodyStart),
    parseError,
  }
}

/**
 * Count whitespace-separated words in `text` starting at `from`, without
 * allocating. Same answer as `text.slice(from).split(/\s+/).filter(Boolean).length`
 * — "whitespace" is exactly JavaScript's `\s` set.
 */
export function countWords(text: string, from = 0): number {
  let count = 0
  let inWord = false
  for (let index = from; index < text.length; index += 1) {
    if (isJsWhitespace(text.charCodeAt(index))) {
      inWord = false
    } else if (!inWord) {
      inWord = true
      count += 1
    }
  }
  return count
}

/** Membership in the regex `\s` class (ECMAScript WhiteSpace + LineTerminator). */
function isJsWhitespace(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d)
  if (code < 0xa0) return false
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

export function getBody(text: string): string {
  return text.slice(findFrontmatterEnd(text))
}

export function setBody(text: string, body: string): string {
  const end = findFrontmatterEnd(text)
  if (end === 0) return body
  let prefix = text.slice(0, end)
  if (body && !prefix.endsWith("\n")) prefix += lineEnding(text)
  if (/^\r?\n/.test(body) && !/\n\r?\n$/.test(prefix)) prefix += lineEnding(text)
  return prefix + body
}

export function getFrontmatterValues(text: string): Record<string, unknown> {
  return parseDoc(text).values
}

/** Reserve even keys with nested values that Properties can't display. */
export function frontmatterKeys(text: string): string[] {
  const bounds = frontmatterBounds(text)
  if (!bounds) return []
  const yaml = text.slice(bounds.yamlStart, bounds.yamlEnd)
  return Array.from(yaml.matchAll(/^([^\s#][^\s:]*):(?=\s|$)/gm), (m) => m[1])
}

export function setFrontmatterField(text: string, key: string, value: unknown): string {
  const r = parseDoc(text)
  // No-op when the new value structurally equals the existing one. Lets
  // callers patch on every keystroke without churning bytes.
  if (Object.hasOwn(r.values, key)) {
    if (deepEqual(r.values[key], value)) return text
  } else if (frontmatterKeys(text).includes(key)) return text

  if (!r.frontmatterRange) {
    // No FM yet — prepend a canonical block with just this key. The
    // original text becomes the body verbatim.
    const yaml = formatYamlKv(key, value)
    return `---\n${yaml}\n---\n\n`.replaceAll("\n", lineEnding(text)) + text
  }

  return spliceYamlKey(text, key, formatYamlKv(key, value))
}

/**
 * Rename a frontmatter key in place, preserving its value and its position
 * in the block. Refuses to clobber an existing key and is a no-op when the
 * key is absent or unchanged. Only the key token on the `key:` line is
 * rewritten; the value and any continuation lines pass through untouched.
 */
export function renameFrontmatterField(text: string, oldKey: string, newKey: string): string {
  const trimmed = newKey.trim()
  if (!trimmed || trimmed === oldKey) return text
  const r = parseDoc(text)
  const bounds = frontmatterBounds(text)
  if (!bounds || !Object.hasOwn(r.values, oldKey) || frontmatterKeys(text).includes(trimmed)) return text
  const yamlSrc = text.slice(bounds.yamlStart, bounds.yamlEnd)
  const lines = yamlSrc.split("\n")
  const idx = findKeyLine(lines, oldKey)
  if (idx === -1) return text
  // findKeyLine guarantees lines[idx] starts with `${oldKey}:`; swap only the
  // key token and keep the `: value` remainder verbatim.
  lines[idx] = trimmed + lines[idx].slice(oldKey.length)
  const newYamlSrc = lines.join("\n")
  return text.slice(0, bounds.yamlStart) + newYamlSrc + text.slice(bounds.yamlEnd)
}

export function removeFrontmatterField(text: string, key: string): string {
  const r = parseDoc(text)
  if (!r.frontmatterRange) return text
  if (!Object.hasOwn(r.values, key)) return text

  const next = spliceYamlKey(text, key, null)
  // If the splice left an empty YAML region (`---\n\s*---\n…`), drop the
  // whole frontmatter block so the file reads as "no frontmatter" again.
  // Comments / non-whitespace YAML are preserved (the match below requires
  // pure whitespace between fences).
  const bounds = frontmatterBounds(next)
  if (bounds && !next.slice(bounds.yamlStart, bounds.yamlEnd).trim()) return next.slice(bounds.bodyStart)
  return next
}

/**
 * Replace (or remove, when `replacement` is `null`) the YAML line(s)
 * belonging to `key` in `text`'s frontmatter region. The lines outside
 * `key`'s span — including any YAML our simple parser couldn't model —
 * are preserved byte-for-byte. The body region is never touched.
 *
 * "Lines belonging to `key`" means the `key: …` line plus any indented
 * continuation lines that immediately follow (bullet items, sub-mappings).
 * If `key` isn't present in the original YAML text, `replacement` is
 * appended just before the closing fence.
 */
function spliceYamlKey(text: string, key: string, replacement: string | null): string {
  const bounds = frontmatterBounds(text)
  if (!bounds) return text
  const yamlSrc = text.slice(bounds.yamlStart, bounds.yamlEnd)
  // Split into lines. yamlSrc always ends with "\n" so the last element is "".
  const lines = yamlSrc.split("\n")

  const keyIdx = findKeyLine(lines, key)

  // Keep the original line terminators on all untouched lines.
  const replacementLines = replacement === null
    ? []
    : (replacement + "\n").replaceAll("\n", lineEnding(text)).split("\n").slice(0, -1)
  let updated: string[]
  if (keyIdx === -1) {
    if (replacement === null) return text
    // Append before the trailing empty element so we keep yamlSrc's "\n" suffix.
    updated = [...lines.slice(0, -1), ...replacementLines, ""]
  } else {
    let endIdx = keyIdx + 1
    // Only the simple bullet list parsed below belongs to an editable key.
    // An indented comment after a scalar or list is not part of its value.
    while (endIdx < lines.length && /^\s+-\s/.test(lines[endIdx])) endIdx++
    updated = [...lines.slice(0, keyIdx), ...replacementLines, ...lines.slice(endIdx)]
  }

  const newYamlSrc = updated.join("\n")
  return text.slice(0, bounds.yamlStart) + newYamlSrc + text.slice(bounds.yamlEnd)
}

function findKeyLine(lines: string[], key: string): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // Match `key:` at start, optionally followed by space/value, OR a
    // bare `key:` line that introduces a block. Avoid false-positive
    // prefix matches (e.g. `key` matching `keyword:`).
    if (line.startsWith(`${key}:`) && (line.length === key.length + 1 || /\s/.test(line[key.length + 1]))) {
      return i
    }
  }
  return -1
}

function formatYamlKv(key: string, value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return `${key}: []`
    const items = value.map((v) => `  - ${yamlScalar(v)}`).join("\n")
    return `${key}:\n${items}`
  }
  if (value === null || value === undefined) return `${key}: null`
  return `${key}: ${yamlScalar(value)}`
}

// Plain scalars that a YAML reader resolves to something other than a string.
// Covers what `parseScalar` below treats as non-strings (null/~/true/false,
// signed ints and decimals) plus what common YAML readers do (YAML 1.2 core
// schema: case variants, exponents, hex/octal/binary, .inf/.nan; YAML 1.1:
// yes/no/on/off and timestamps). Over-quoting is harmless — a double-quoted
// scalar always reads back as exactly the same string — so this errs wide.
const NON_STRING_PLAIN_RE = new RegExp(
  [
    "^(?:null|Null|NULL|~)$",
    "^(?:true|True|TRUE|false|False|FALSE)$",
    "^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)$",
    "^[-+]?(?:\\d[\\d_]*)?\\.?\\d*(?:[eE][-+]?\\d+)?$", // 1, -1, 1.5, .5, 1., 1e3, 1_000
    "^[-+]?0(?:x[0-9a-fA-F_]+|o[0-7_]+|b[01_]+)$",
    "^[-+]?\\.(?:inf|Inf|INF)$",
    "^\\.(?:nan|NaN|NAN)$",
    "^\\d{4}-\\d{1,2}-\\d{1,2}", // ISO dates / timestamps
  ].join("|"),
)

// DEL (U+007F), the C1 controls, U+2028/U+2029 and the U+FFFE/U+FFFF
// non-characters: JSON.stringify leaves them raw, and YAML readers reject
// them (PyYAML refuses the whole document) or read them as line breaks.
const YAML_UNSAFE_UNICODE_RE = /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/
const YAML_UNSAFE_UNICODE_GLOBAL_RE = /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g

/**
 * A finite number as plain decimal digits — never exponent notation, which
 * `parseScalar` would read back as a string (4.C2: `1e-7`, `1e+21`). Expands
 * JS's shortest round-trip representation, so `parseFloat`/`parseInt` of the
 * result is exactly `n`. `-0` formats as `0`.
 */
export function formatYamlNumber(n: number): string {
  const s = String(n)
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s)
  if (!m) return s
  const [, sign, int, frac = "", expText] = m
  const digits = int + frac
  const point = int.length + Number(expText)
  let out: string
  if (point <= 0) out = `0.${"0".repeat(-point)}${digits}`
  else if (point >= digits.length) out = digits + "0".repeat(point - digits.length)
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`
  return sign + out
}

/**
 * Serialize a scalar for a `key: value` line. Strings are written plain only
 * when they would read back as the very same string; anything ambiguous —
 * a value that looks like a number, boolean, null or date, or that contains
 * YAML syntax — is written as a double-quoted (JSON) scalar, which both
 * `parseScalar` here and any YAML 1.1/1.2 reader decode to the identical
 * string. This is what keeps a Properties string field from flipping type
 * while the user types `1`, `true` or `null` into it.
 *
 * The empty string stays a bare `key:` (the long-standing "empty field"
 * shape that `parseSimpleYaml` reads back as "").
 */
export function yamlScalar(v: unknown): string {
  if (typeof v === "string") {
    if (v === "") return ""
    if (
      // Leading/trailing whitespace would be trimmed.
      /^\s|\s$/.test(v) ||
      // `: ` / `#` / `-` (kept from the original rule: covers `key: x`,
      // comments and `- item`), any line break, and control characters.
      /[:#\-\n\r\t]|[\u0000-\u001f\u007f]/.test(v) ||
      // A leading YAML indicator would start a quoted/flow/anchor/tag/block
      // scalar instead of a plain string.
      /^[\]["'{}&*!|>%@`?,]/.test(v) ||
      // Unicode line/paragraph separators and NEL (U+0085) plus the other C1
      // controls: line breaks or non-printables to YAML readers (4.C2).
      YAML_UNSAFE_UNICODE_RE.test(v) ||
      NON_STRING_PLAIN_RE.test(v)
    ) {
      // JSON.stringify leaves U+007F–U+009F, U+2028/U+2029 and U+FFFE/U+FFFF raw; escape
      // them as `\uXXXX`, which both YAML and `parseScalar`'s JSON.parse
      // decode back to the identical character.
      return JSON.stringify(v).replace(
        YAML_UNSAFE_UNICODE_GLOBAL_RE,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
      )
    }
    return v
  }
  if (typeof v === "number") return Number.isFinite(v) ? formatYamlNumber(v) : "null"
  if (typeof v === "boolean") return String(v)
  if (v === null || v === undefined) return "null"
  return JSON.stringify(v)
}

/**
 * Why `key` can't be used as a frontmatter property name, or `null` when it
 * can. Keys must survive both our line-oriented parser (`^(\S+):`) and a real
 * YAML reader as plain scalars: no whitespace, no `:`, and no leading YAML
 * indicator. `existing` (minus `current`, the key being renamed) catches
 * duplicates, which YAML would otherwise silently collapse.
 */
export function validatePropertyKey(
  key: string,
  existing: Iterable<string> = [],
  current?: string,
): string | null {
  if (key === "") return "Name can't be empty."
  if (/\s/.test(key)) return "Name can't contain spaces."
  if (key.includes(":")) return "Name can't contain a colon."
  if (/^[-#?\][{}&*!|>'"%@`,]/.test(key)) return `Name can't start with "${key[0]}".`
  if (/[\u0000-\u001f\u007f]/.test(key)) return "Name can't contain control characters."
  if (key !== current) {
    for (const k of existing) if (k === key) return `"${key}" already exists.`
  }
  return null
}

// Tiny YAML subset: scalars (string/number/bool/null) + one-level bullet
// arrays + `# comment` lines + blank lines. Lenient: lines that don't
// look like `key: value` (e.g. inline-JSON nested values, anchors,
// indented continuation of a multiline mapping) are skipped rather
// than throwing. The values map is best-effort; the splice mutators
// above preserve the raw bytes of any line we can't model so the
// on-disk YAML survives mutations of other keys.
function hasContinuation(lines: string[], index: number): boolean {
  while (index < lines.length && /^\s*(?:#.*)?$/.test(lines[index])) index++
  return index < lines.length && /^(?:\s+\S|-(?:\s|$))/.test(lines[index])
}

function parseSimpleYaml(yaml: string): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null)
  const seen = new Set<string>()
  const lines = yaml.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith("#")) { i++; continue }
    const kv = line.match(/^([^\s:]+):(?:\s+(.*))?$/)
    if (!kv) { i++; continue }
    const [, key, valueRaw = ""] = kv
    // A splice targets the first occurrence. Never show a later value
    // while silently editing or removing an earlier one.
    if (seen.has(key)) { delete out[key]; i++; continue }
    seen.add(key)
    const value = valueRaw.trim()
    // A text box holding only "|" or ">" would replace the entire
    // indented block when edited. Leave multiline scalars to raw mode.
    if (/^[|>][1-9+-]*(?:\s+#.*)?$/.test(value)) { i++; continue }
    if (value === "") {
      // Model only complete, flat lists. A list followed by a continuation
      // or containing mappings must not pass through the scalar list editor.
      let j = i + 1
      const items: unknown[] = []
      let simple = true
      while (j < lines.length && /^\s+-\s/.test(lines[j])) {
        const item = lines[j].replace(/^\s+-\s/, "").trim()
        if (!item.startsWith('"') && /:(?:\s|$)|^[{[|>]/.test(item)) simple = false
        items.push(parseScalar(item))
        j++
      }
      if (simple && !hasContinuation(lines, j)) {
        out[key] = items.length ? items : ""
      }
      i = j
      continue
    }
    if (!hasContinuation(lines, i + 1)) out[key] = value === "[]" ? [] : parseScalar(value)
    i++
  }
  return out
}

function parseScalar(s: string): unknown {
  s = s.trim()
  if (s === "null" || s === "~") return null
  if (s === "true") return true
  if (s === "false") return false
  if (/^-?\d+$/.test(s)) return parseInt(s, 10)
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s)
  if (s.startsWith('"')) return parseDoubleQuoted(s)
  return s
}

/**
 * A double-quoted scalar, optionally followed by a `# comment`. Text that is
 * not a complete quoted scalar at all — a lone `"`, an unterminated quote, a
 * quote followed by more value text — is kept as the raw string rather than
 * thrown: a value the user is mid-way through typing must not flag the whole
 * frontmatter as unparseable. A *complete* quoted scalar with an invalid
 * escape (`"bad\q"`) is still a genuine structural error and still throws.
 */
function parseDoubleQuoted(s: string): unknown {
  const quoted = /^"(?:[^"\\]|\\.)*"/.exec(s)
  if (!quoted) return s
  const rest = s.slice(quoted[0].length)
  if (rest !== "" && !/^\s+#/.test(rest)) return s
  return JSON.parse(quoted[0])
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  return false
}
