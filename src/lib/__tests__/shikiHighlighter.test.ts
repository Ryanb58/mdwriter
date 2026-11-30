import { describe, it, expect, vi, beforeEach } from "vitest"

// Simulate a grammar chunk that fails to load (e.g. a missing asset after an
// update). The highlighter must degrade to plain text, not throw or loop.
vi.mock("@shikijs/langs-precompiled/lua", () => {
  throw new Error("chunk load failed")
})

import {
  getShikiHighlighter,
  resolveShikiLanguage,
  __resetShikiHighlighterForTests,
  SUPPORTED_CODE_LANGUAGES,
  SHIKI_MAX_LINE_LENGTH,
  SHIKI_MAX_TOTAL_CHARS,
  SHIKI_LONG_LINE_LENGTH,
  SHIKI_MAX_LONG_LINE_CHARS,
  exceedsTokenizeBudget,
} from "../shikiHighlighter"

describe("resolveShikiLanguage", () => {
  it("maps aliases to canonical grammar ids", () => {
    expect(resolveShikiLanguage("py")).toBe("python")
    expect(resolveShikiLanguage("TS")).toBe("typescript")
    expect(resolveShikiLanguage("zsh")).toBe("shellscript")
    expect(resolveShikiLanguage("c#")).toBe("csharp")
  })

  it("returns null for plain text, unknown, and empty languages", () => {
    expect(resolveShikiLanguage("text")).toBeNull()
    expect(resolveShikiLanguage("brainfuck")).toBeNull()
    expect(resolveShikiLanguage("")).toBeNull()
    expect(resolveShikiLanguage(null)).toBeNull()
  })

  it("has a grammar for every non-text language in the picker", () => {
    for (const id of Object.keys(SUPPORTED_CODE_LANGUAGES)) {
      if (id === "text") continue
      expect(resolveShikiLanguage(id), id).toBe(id)
    }
  })
})

describe("getShikiHighlighter", () => {
  beforeEach(() => {
    __resetShikiHighlighterForTests()
  })

  it("starts with no grammars and loads one on demand", async () => {
    const hl = await getShikiHighlighter()
    expect(hl.getLoadedLanguages()).not.toContain("python")
    expect(hl.readyLanguage("py")).toBeNull()

    expect(await hl.ensureLanguage("py")).toBe("python")
    expect(hl.getLoadedLanguages()).toContain("python")
    expect(hl.readyLanguage("python")).toBe("python")
    // Only what was asked for (plus its embedded deps) — not all ~47 grammars.
    expect(hl.getLoadedLanguages()).not.toContain("rust")

    const { tokens } = hl.codeToTokens('def f():\n    return "hi"\n', {
      lang: "python",
      theme: "github-dark",
    })
    const colors = new Set(tokens.flat().map((t) => t.color))
    expect(colors.size).toBeGreaterThan(1)
  })

  it("accepts language names in loadLanguage (BlockNote's lazy plugin contract)", async () => {
    const hl = await getShikiHighlighter()
    await hl.loadLanguage("rs" as never)
    expect(hl.getLoadedLanguages()).toContain("rust")
  })

  it("tokenises unknown languages as plain text instead of throwing", async () => {
    const hl = await getShikiHighlighter()
    expect(await hl.ensureLanguage("brainfuck")).toBeNull()
    const run = () =>
      hl.codeToTokens("+[--->++<]>+.", { lang: "brainfuck", theme: "github-dark" })
    expect(run).not.toThrow()
    expect(run().tokens.flat().map((t) => t.content).join("")).toBe("+[--->++<]>+.")
  })

  it("degrades to plain text when a grammar chunk fails to load", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const hl = await getShikiHighlighter()
      expect(await hl.ensureLanguage("lua")).toBeNull()
      // Reported as loaded so BlockNote stops calling loadLanguage forever…
      expect(hl.getLoadedLanguages()).toContain("lua")
      // …and tokenised as plain text.
      const { tokens } = hl.codeToTokens("local x = 1", { lang: "lua", theme: "github-dark" })
      expect(tokens.flat().map((t) => t.content).join("")).toBe("local x = 1")
      expect(hl.readyLanguage("lua")).toBeNull()
    } finally {
      warn.mockRestore()
    }
  })

  it("supports dual-theme tokens for the chat renderer", async () => {
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("json")
    const { tokens } = hl.codeToTokens('{"a": 1}', {
      lang: "json",
      themes: { dark: "github-dark", light: "github-light" },
      defaultColor: false,
    })
    const styled = tokens.flat().find((t) => t.content.includes("a"))
    expect(styled?.htmlStyle).toMatchObject({
      "--shiki-dark": expect.any(String),
      "--shiki-light": expect.any(String),
    })
  })

  // SHIKI-F1: BlockNote code blocks go through this wrapper too, so an
  // unbroken huge line must not reach the (quadratic) tokenizer.
  it("emits over-long lines as one plain token instead of tokenizing them", async () => {
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("typescript")
    const long = "a".repeat(10_000)
    const t0 = performance.now()
    const { tokens } = hl.codeToTokens(`const x = 1\n${long}\nconst y = 2`, {
      lang: "typescript",
      themes: { dark: "github-dark", light: "github-light" },
      defaultColor: false,
    })
    expect(performance.now() - t0).toBeLessThan(500)
    expect(tokens).toHaveLength(3)
    expect(tokens[1]).toHaveLength(1)
    expect(tokens[1][0].content).toBe(long)
    // Short lines around it are still coloured.
    expect(tokens[0].length).toBeGreaterThan(1)
    expect(tokens[2].length).toBeGreaterThan(1)
  })

  it("callers can't lift or disable the line-length cap", async () => {
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("typescript")
    const long = "a".repeat(SHIKI_MAX_LINE_LENGTH)
    for (const tokenizeMaxLineLength of [0, 1_000_000, undefined]) {
      const { tokens } = hl.codeToTokens(long, { lang: "typescript", theme: "github-dark", tokenizeMaxLineLength })
      expect(tokens[0]).toEqual([expect.objectContaining({ content: long })])
    }
  })
})

// PERF-MED-2: editor code blocks only had the per-line cap; 40 lines of
// 1,499 chars (each just under it) froze the main thread ~7 s.
describe("codeToTokens whole-block budget (PERF-MED-2)", () => {
  const dual = {
    lang: "typescript",
    themes: { dark: "github-dark", light: "github-light" },
    defaultColor: false,
  } as const

  beforeEach(() => {
    __resetShikiHighlighterForTests()
  })

  it("exceedsTokenizeBudget: total chars, tokenized long-line aggregate, optional line limits", () => {
    const budget = { maxChars: SHIKI_MAX_TOTAL_CHARS }
    expect(exceedsTokenizeBudget("", budget)).toBe(false)
    expect(exceedsTokenizeBudget("x".repeat(SHIKI_MAX_TOTAL_CHARS), budget)).toBe(false)
    expect(exceedsTokenizeBudget("x".repeat(SHIKI_MAX_TOTAL_CHARS + 1), budget)).toBe(true)
    const long = "b".repeat(SHIKI_LONG_LINE_LENGTH)
    const n = Math.floor(SHIKI_MAX_LONG_LINE_CHARS / SHIKI_LONG_LINE_LENGTH)
    expect(exceedsTokenizeBudget(Array(n).fill(long).join("\n"), budget)).toBe(false)
    expect(exceedsTokenizeBudget(Array(n + 1).fill(long).join("\n"), budget)).toBe(true)
    // Lines the per-line cap already emits plain don't count (they're cheap).
    expect(exceedsTokenizeBudget(Array(10).fill("c".repeat(SHIKI_MAX_LINE_LENGTH)).join("\n"), budget)).toBe(false)
    // Short lines never count toward the long-line budget.
    expect(exceedsTokenizeBudget(Array(100).fill("d".repeat(SHIKI_LONG_LINE_LENGTH - 1)).join("\n"), budget)).toBe(false)
    expect(exceedsTokenizeBudget("a\nb\nc", { maxChars: 100, maxLines: 2 })).toBe(true)
    expect(exceedsTokenizeBudget("aaaa", { maxChars: 100, maxLineLength: 3 })).toBe(true)
  })

  it("normal blocks are still highlighted", async () => {
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("typescript")
    const code = Array.from({ length: 100 }, (_, i) => `const v${i}: number = ${i} // note`).join("\n")
    const { tokens } = hl.codeToTokens(code, dual)
    expect(tokens).toHaveLength(100)
    expect(tokens.every((line) => line.length > 1)).toBe(true)
  })

  it("40 lines just under the per-line cap return plain tokens fast", async () => {
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("typescript")
    const lines = Array.from({ length: 40 }, (_, i) => (`const s${i} = "` + "a(b)[c]{d}".repeat(150)).slice(0, SHIKI_MAX_LINE_LENGTH - 1))
    for (const l of lines) expect(l.length).toBeLessThan(SHIKI_MAX_LINE_LENGTH)
    const code = lines.join("\n")
    const t0 = performance.now()
    const { tokens } = hl.codeToTokens(code, dual)
    expect(performance.now() - t0).toBeLessThan(50)
    expect(tokens).toHaveLength(40)
    tokens.forEach((line, i) => {
      expect(line).toHaveLength(1)
      expect(line[0].content).toBe(lines[i])
    })
  })

  it("a block over the total-size cap returns plain tokens fast", async () => {
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("typescript")
    const line = "const value = compute(alpha, beta) + 1 // trailing comment"
    const lines = Array.from({ length: Math.ceil(SHIKI_MAX_TOTAL_CHARS / line.length) + 5 }, () => line)
    const code = lines.join("\n")
    expect(code.length).toBeGreaterThan(SHIKI_MAX_TOTAL_CHARS)
    const t0 = performance.now()
    const { tokens } = hl.codeToTokens(code, { lang: "typescript", theme: "github-dark" })
    expect(performance.now() - t0).toBeLessThan(50)
    expect(tokens).toHaveLength(lines.length)
    expect(tokens.every((l, i) => l.length === 1 && l[0].content === lines[i])).toBe(true)
  })

  it("the plain fallback has the same shape as Shiki's own plain-text output", async () => {
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("typescript")
    const code = Array(13).fill("z".repeat(SHIKI_LONG_LINE_LENGTH)).join("\n")
    expect(hl.codeToTokens(code, dual)).toEqual(hl.codeToTokens(code, { ...dual, lang: "text" }))
  })
})
