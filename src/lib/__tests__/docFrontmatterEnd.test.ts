import { describe, expect, it } from "vitest"
import {
  countWords,
  findFrontmatterEnd,
  getBody,
  getFrontmatterValues,
  parseDoc,
  setBody,
  setFrontmatterField,
} from "../doc"

// Independent regex oracle for whole-line fences, including empty YAML
// and at most one separator line. Each line break may be LF or CRLF.
const FM_RE = /^---\r?\n(?:[\s\S]*?\n)??---(?:\r?\n(?:\r?\n)?|$)/
function refBodyStart(text: string): number | null {
  return text.match(FM_RE)?.[0].length ?? null
}
function refGetBody(text: string): string {
  const start = refBodyStart(text)
  return start === null ? text : text.slice(start)
}
function refSetBody(text: string, body: string): string {
  const start = refBodyStart(text)
  if (start === null || !body) return start === null ? body : text.slice(0, start)
  const prefix = text.slice(0, start)
  const eol = text.startsWith("---\r") ? "\r\n" : "\n"
  const breaks = prefix.endsWith("\n\n") || prefix.endsWith("\n\r\n") ? 2 : prefix.endsWith("\n") ? 1 : 0
  return prefix + eol.repeat(Math.max(0, (body.startsWith("\n") ? 2 : 1) - breaks)) + body
}

const CASES: Array<[string, string]> = [
  ["no frontmatter", "# Title\n\nBody"],
  ["empty", ""],
  ["standard", "---\ntitle: x\n---\n\nBody\n"],
  ["no blank line after fence", "---\ntitle: x\n---\nBody"],
  ["fence at EOF", "---\ntitle: x\n---"],
  ["fence then single newline at EOF", "---\ntitle: x\n---\n"],
  ["CRLF after closing fence", "---\ntitle: x\n---\r\n\r\nBody"],
  ["CRLF closing fence then LF", "---\ntitle: x\n---\r\n\nBody"],
  ["CRLF opener", "---\r\ntitle: x\r\n---\r\n\r\nBody"],
  ["lone CR after fence", "---\ntitle: x\n---\rBody"],
  ["unterminated frontmatter", "---\ntitle: x\nstill yaml\n"],
  ["opener only", "---\n"],
  ["opener without newline", "---"],
  ["empty yaml block", "---\n---\n\nBody"],
  ["blank yaml line", "---\n\n---\n\nBody"],
  ["closing fence followed by text", "---\na: 1\n----x\nBody"],
  ["two closers, shortest wins", "---\na: 1\n---\n\nmid\n---\n\nBody"],
  ["BOM before opener", "﻿---\na: 1\n---\n\nBody"],
  ["leading space", " ---\na: 1\n---\n\nBody"],
  ["multi-blank body", "---\na: 1\n---\n\n\n\nBody\n\n"],
  ["thematic break body", "---\na: 1\n---\n\n---\nnot fm\n"],
]

describe("findFrontmatterEnd parity with whole-line fence grammar", () => {
  it.each(CASES)("%s", (_name, text) => {
    const ref = refBodyStart(text)
    expect(findFrontmatterEnd(text)).toBe(ref ?? 0)
    expect(getBody(text)).toBe(refGetBody(text))
    for (const body of ["", "new body", "\n\nleading blanks", "---\nlooks like fm\n---\n"]) {
      expect(setBody(text, body)).toBe(refSetBody(text, body))
    }
    expect(parseDoc(text).frontmatterRange?.end ?? null).toBe(ref)
    expect(parseDoc(text).body).toBe(refGetBody(text))
  })

  it("matches on random fence-heavy inputs", () => {
    const atoms = ["---", "\n", "\r\n", "\r", "a: 1", "-", " ", "x", "﻿", "----"]
    let seed = 7
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    for (let n = 0; n < 20000; n += 1) {
      let text = next() < 0.7 ? "---\n" : ""
      const len = Math.floor(next() * 12)
      for (let i = 0; i < len; i += 1) text += atoms[Math.floor(next() * atoms.length)]
      expect(getBody(text)).toBe(refGetBody(text))
      expect(setBody(text, "B")).toBe(refSetBody(text, "B"))
    }
  })
})

describe("frontmatter scalar leniency (4.S9)", () => {
  it("a lone double quote does not throw or flag a parse error", () => {
    const parsed = parseDoc('---\ntitle: "\n---\n\nBody')
    expect(parsed.parseError).toBeNull()
    expect(parsed.values.title).toBe('"')
  })

  it("an unterminated quoted value does not throw", () => {
    const parsed = parseDoc('---\ntitle: "half\n---\n\nBody')
    expect(parsed.parseError).toBeNull()
    expect(parsed.values.title).toBe('"half')
  })

  it('reads `"a" # comment` as the quoted value', () => {
    const parsed = parseDoc('---\ntitle: "a" # comment\n---\n\nBody')
    expect(parsed.parseError).toBeNull()
    expect(parsed.values.title).toBe("a")
  })

  it("keeps quote-then-more-text values as raw strings", () => {
    const parsed = parseDoc('---\ntitle: "a"b"\n---\n')
    expect(parsed.parseError).toBeNull()
    expect(parsed.values.title).toBe('"a"b"')
  })

  it("still reports a complete quoted scalar with an invalid escape", () => {
    expect(parseDoc('---\ntitle: "bad\\q"\n---\n').parseError).toMatch(/escape/i)
  })

  it.each(['"', "'", '"quoted"', "'x"])("round-trips a property value of %s", (value) => {
    const text = setFrontmatterField("---\ntitle: x\n---\n\nBody", "title", value)
    expect(parseDoc(text).parseError).toBeNull()
    expect(getFrontmatterValues(text).title).toBe(value)
    expect(getBody(text)).toBe("Body")
  })
})

describe("countWords parity with split-based counting", () => {
  const ref = (s: string) => s.split(/\s+/).filter(Boolean).length

  it.each([
    "",
    "   ",
    "one",
    " one  two\tthree\nfour ",
    "a b c　d﻿e f g",
    "emoji 😀 and\r\nCRLF",
    "zero​width is not whitespace",
    "\u0085next-line is not \\s",
  ])("%j", (text) => {
    expect(countWords(text)).toBe(ref(text))
  })

  it("counts from an offset without slicing", () => {
    const text = "---\ntitle: a b c\n---\n\nthe body words"
    const end = findFrontmatterEnd(text)
    expect(countWords(text, end)).toBe(ref(getBody(text)))
    expect(countWords(text, end)).toBe(3)
  })

  it("matches on every BMP code point used as a separator", () => {
    for (let code = 0; code < 0x10000; code += 1) {
      const ch = String.fromCharCode(code)
      const text = `a${ch}b`
      if (countWords(text) !== ref(text)) {
        throw new Error(`mismatch at U+${code.toString(16)}`)
      }
    }
  })
})
