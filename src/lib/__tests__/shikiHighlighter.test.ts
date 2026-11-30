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
