import { describe, it, expect } from "vitest"
import { extractFirstH1, headingCommitRelevant, slugify } from "../useAutoRename"

describe("extractFirstH1", () => {
  it("returns the first heading text", () => {
    expect(extractFirstH1("# Hello world\n\nbody")).toBe("Hello world")
  })

  it("ignores a '#' inside frontmatter", () => {
    expect(extractFirstH1("---\ntitle: # not a heading\n---\n# Real\n")).toBe("Real")
  })

  it("returns null for an empty heading marker", () => {
    expect(extractFirstH1("# ")).toBeNull()
  })

  it("returns null when there is no heading", () => {
    expect(extractFirstH1("just some text")).toBeNull()
  })
})

describe("slugify", () => {
  it("lowercases and hyphenates", () => {
    expect(slugify("My Cool Note")).toBe("my-cool-note")
  })

  it("keeps date hyphens intact", () => {
    expect(slugify("2026-06-06")).toBe("2026-06-06")
  })

  it("strips punctuation and collapses separators", () => {
    expect(slugify("Hello, World!!  Again")).toBe("hello-world-again")
  })

  it("strips accents", () => {
    expect(slugify("Café déjà vu")).toBe("cafe-deja-vu")
  })
})

describe("headingCommitRelevant (1B9 short-circuit)", () => {
  it("is false when auto-rename is off, even for an untitled note", () => {
    expect(headingCommitRelevant("/v/untitled.md", false)).toBe(false)
  })

  it("is false for a note that is not untitled*", () => {
    expect(headingCommitRelevant("/v/Plans.md", true)).toBe(false)
    expect(headingCommitRelevant("/v/untitled-notes.md", true)).toBe(false)
  })

  it("is false without a path", () => {
    expect(headingCommitRelevant(null, true)).toBe(false)
  })

  it("is true for untitled notes while auto-rename is on", () => {
    expect(headingCommitRelevant("/v/untitled.md", true)).toBe(true)
    expect(headingCommitRelevant("/v/sub/Untitled 3.markdown", true)).toBe(true)
  })
})
