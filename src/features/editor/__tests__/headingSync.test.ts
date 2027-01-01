import { describe, it, expect } from "vitest"
import {
  extractFirstH1,
  deriveH1SyncTarget,
  rawHeadingCommitted,
} from "../headingSync"

describe("extractFirstH1", () => {
  it("ignores example headings inside a longer Markdown fence", () => {
    expect(extractFirstH1("````md\n```\n# Example\n```\n````\n  # Real")).toBe("Real")
  })
  it("skips fenced code blocks", () => {
    expect(extractFirstH1("```bash\n# comment\n```\n\nbody")).toBeNull()
    expect(extractFirstH1("~~~\n# c\n~~~\n# Real")).toBe("Real")
  })
  it("strips inline markdown", () => {
    expect(extractFirstH1("# **Q4** [[Plan|plan]] [x](http://a) `c` ##")).toBe("Q4 plan x c")
  })
  it("handles CRLF and frontmatter", () => {
    expect(extractFirstH1("---\r\na: b\r\n---\r\n# Title\r\n")).toBe("Title")
  })
  it("returns null for none", () => {
    expect(extractFirstH1("just text")).toBeNull()
    expect(extractFirstH1("#nospace")).toBeNull()
  })
})

describe("deriveH1SyncTarget", () => {
  it("keeps non-Latin words in the filename", () => {
    expect(deriveH1SyncTarget("# 東京 Notes", "untitled.md")?.fileName).toBe("東京-notes.md")
  })
  it("returns the slug with the current extension", () => {
    expect(deriveH1SyncTarget("# 2026-11-30\n", "untitled.markdown")?.fileName).toBe("2026-11-30.markdown")
  })
  it("is null with no H1 (name stays the name)", () => {
    expect(deriveH1SyncTarget("scratch\n", "notes.md")).toBeNull()
  })
  it("is null when already in sync, ignoring case", () => {
    expect(deriveH1SyncTarget("# My Note", "my-note.md")).toBeNull()
    expect(deriveH1SyncTarget("# My Note", "My-Note.md")).toBeNull()
  })
  it("is null when the H1 slugs to nothing", () => {
    expect(deriveH1SyncTarget("# ???", "a.md")).toBeNull()
  })
})

describe("rawHeadingCommitted", () => {
  const t = "# 2026-06\n\nbody"
  it("is false while the cursor is on the heading line", () => {
    expect(rawHeadingCommitted(t, 9)).toBe(false)
    expect(rawHeadingCommitted(t, 3)).toBe(false)
  })
  it("is true once the cursor is past it", () => {
    expect(rawHeadingCommitted(t, 10)).toBe(true)
  })
  it("is false when the heading is the last thing in the file", () => {
    expect(rawHeadingCommitted("# 2026-06", 9)).toBe(false)
  })
  it("is false with the cursor in frontmatter above", () => {
    expect(rawHeadingCommitted("---\na: b\n---\n# T\n\nx", 2)).toBe(false)
  })
})
