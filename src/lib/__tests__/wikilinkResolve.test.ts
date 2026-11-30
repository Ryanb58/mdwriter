import { describe, it, expect } from "vitest"
import {
  parseWikilink,
  resolveLinkTarget,
  isInternalHref,
  stripMdExt,
} from "../wikilinkResolve"
import type { VaultNote } from "../vaultNotes"

const notes: VaultNote[] = [
  { name: "Three laws of motion", path: "/v/physics/Three laws of motion.md", rel: "physics/Three laws of motion.md" },
  { name: "Inertia", path: "/v/physics/Inertia.md", rel: "physics/Inertia.md" },
  { name: "Index", path: "/v/Index.md", rel: "Index.md" },
  { name: "Inertia", path: "/v/biographies/Inertia.md", rel: "biographies/Inertia.md" },
]

describe("parseWikilink", () => {
  it("returns target only when no pipe", () => {
    expect(parseWikilink("Three laws of motion")).toEqual({ target: "Three laws of motion", alias: null })
  })
  it("strips .md from target", () => {
    expect(parseWikilink("Inertia.md")).toEqual({ target: "Inertia", alias: null })
  })
  it("splits alias on first pipe", () => {
    expect(parseWikilink("Three laws of motion|3 laws")).toEqual({
      target: "Three laws of motion",
      alias: "3 laws",
    })
  })
  it("trims whitespace", () => {
    expect(parseWikilink("  Inertia  |  pretty  ")).toEqual({
      target: "Inertia",
      alias: "pretty",
    })
  })
})

describe("resolveLinkTarget", () => {
  it("matches by filename stem", () => {
    const n = resolveLinkTarget("Three laws of motion", notes)
    expect(n?.path).toBe("/v/physics/Three laws of motion.md")
  })
  it("matches with .md extension", () => {
    const n = resolveLinkTarget("Three laws of motion.md", notes)
    expect(n?.path).toBe("/v/physics/Three laws of motion.md")
  })
  it("is case-insensitive", () => {
    const n = resolveLinkTarget("three laws of motion", notes)
    expect(n?.path).toBe("/v/physics/Three laws of motion.md")
  })
  it("resolves URL-encoded markdown-link targets", () => {
    const n = resolveLinkTarget("Three%20laws%20of%20motion", notes)
    expect(n?.path).toBe("/v/physics/Three laws of motion.md")
  })
  it("matches by rel path", () => {
    const n = resolveLinkTarget("biographies/Inertia", notes)
    expect(n?.path).toBe("/v/biographies/Inertia.md")
  })
  it("matches by path suffix when ambiguous", () => {
    const n = resolveLinkTarget("biographies/Inertia.md", notes)
    expect(n?.path).toBe("/v/biographies/Inertia.md")
  })
  it("returns first by tree order when stem is ambiguous", () => {
    // Both physics/Inertia and biographies/Inertia exist; bare "Inertia"
    // should match the first in input order (physics/Inertia).
    const n = resolveLinkTarget("Inertia", notes)
    expect(n?.path).toBe("/v/physics/Inertia.md")
  })
  it("returns null when no match", () => {
    expect(resolveLinkTarget("Nonexistent note", notes)).toBeNull()
  })
  it("strips a leading slash before matching", () => {
    const n = resolveLinkTarget("/Index.md", notes)
    expect(n?.path).toBe("/v/Index.md")
  })
  it("strips a leading ./ before matching", () => {
    const n = resolveLinkTarget("./biographies/Inertia", notes)
    expect(n?.path).toBe("/v/biographies/Inertia.md")
  })
  it("collapses repeated ./ prefixes", () => {
    const n = resolveLinkTarget(".//./Index", notes)
    expect(n?.path).toBe("/v/Index.md")
  })
})

// The pre-index linear implementation, kept verbatim as an oracle so the
// WeakMap index (1B8) is proven to return exactly the same note.
function linearResolve(rawTarget: string, list: VaultNote[]): VaultNote | null {
  let decoded: string
  try { decoded = decodeURIComponent(rawTarget) } catch { decoded = rawTarget }
  let out = decoded.trim().replace(/\\/g, "/")
  while (out.startsWith("./") || out.startsWith("/")) {
    out = out.startsWith("./") ? out.slice(2) : out.slice(1)
  }
  const target = stripMdExt(out)
  if (!target) return null
  const lc = target.toLowerCase()
  for (const n of list) if (stripMdExt(n.rel).toLowerCase() === lc) return n
  if (lc.includes("/")) {
    for (const n of list) {
      const rel = stripMdExt(n.rel).toLowerCase()
      if (rel === lc || rel.endsWith("/" + lc)) return n
    }
  }
  for (const n of list) if (n.name.toLowerCase() === lc) return n
  return null
}

describe("resolveLinkTarget index (1B8)", () => {
  const tricky: VaultNote[] = [
    { name: "Note", path: "/v/a/b/Note.md", rel: "a/b/Note.md" },
    { name: "note", path: "/v/x/b/note.markdown", rel: "x/b/note.markdown" },
    { name: "NOTE", path: "/v/NOTE.MD", rel: "NOTE.MD" },
    { name: "b", path: "/v/b.md", rel: "b.md" },
    { name: "Note", path: "/v/deep/a/b/Note.md", rel: "deep/a/b/Note.md" },
    { name: "Ab", path: "/v/x/ab/c.md", rel: "x/ab/c.md" },
    { name: "Plan.md", path: "/v/Plan.md.md", rel: "Plan.md.md" },
    { name: "Café", path: "/v/fr/Café.md", rel: "fr/Café.md" },
  ]

  it("matches the linear oracle for duplicates, case, extensions and suffixes", () => {
    const targets = [
      "Note", "note", "NOTE", "note.md", "Note.MD", "NOTE.markdown",
      "b/Note", "B/NOTE.md", "a/b/note", "deep/a/b/Note", "x/b/note",
      "b", "b.md", "ab/c", "b/c", "c", "Plan", "Plan.md", "Plan.md.md",
      "café", "fr/CAFÉ", "Caf%C3%A9", "/a/b/Note", "./x/b/note", "missing",
      "a\\b\\Note", "", "  ", "%E0%A4%A",
    ]
    for (const t of targets) {
      expect(resolveLinkTarget(t, tricky), t).toBe(linearResolve(t, tricky))
    }
    for (const t of ["Inertia", "physics/inertia", "biographies/Inertia.md", "index", "/Index.md"]) {
      expect(resolveLinkTarget(t, notes), t).toBe(linearResolve(t, notes))
    }
  })

  it("prefers the first exact rel over an earlier stem or suffix match", () => {
    const list: VaultNote[] = [
      { name: "b", path: "/v/a/b.md", rel: "a/b.md" },
      { name: "x", path: "/v/b.md", rel: "b.md" },
    ]
    // Exact rel "b" beats the earlier note whose stem is "b".
    expect(resolveLinkTarget("b", list)?.path).toBe("/v/b.md")
  })

  it("returns the first note in tree order among duplicate names", () => {
    expect(resolveLinkTarget("note", tricky)?.path).toBe("/v/NOTE.MD")
    expect(resolveLinkTarget("b/note", tricky)?.path).toBe("/v/a/b/Note.md")
  })

  it("builds a separate index per note array, so a new list is never stale", () => {
    const first: VaultNote[] = [{ name: "Old", path: "/v/Old.md", rel: "Old.md" }]
    expect(resolveLinkTarget("Old", first)?.path).toBe("/v/Old.md")
    const second: VaultNote[] = [{ name: "New", path: "/v/New.md", rel: "New.md" }]
    expect(resolveLinkTarget("Old", second)).toBeNull()
    expect(resolveLinkTarget("New", second)?.path).toBe("/v/New.md")
    expect(resolveLinkTarget("Old", first)?.path).toBe("/v/Old.md")
  })
})

describe("isInternalHref", () => {
  it("treats relative paths as internal", () => {
    expect(isInternalHref("Three%20laws%20of%20motion.md")).toBe(true)
    expect(isInternalHref("./notes/foo")).toBe(true)
  })
  it("rejects anchors", () => {
    expect(isInternalHref("#section")).toBe(false)
  })
  it("rejects http(s) and other schemes", () => {
    expect(isInternalHref("https://example.com")).toBe(false)
    expect(isInternalHref("mailto:a@b.com")).toBe(false)
    expect(isInternalHref("file:///foo")).toBe(false)
  })
})

describe("stripMdExt", () => {
  it("removes .md", () => {
    expect(stripMdExt("foo.md")).toBe("foo")
  })
  it("removes .markdown", () => {
    expect(stripMdExt("foo.markdown")).toBe("foo")
  })
  it("leaves other extensions alone", () => {
    expect(stripMdExt("foo.txt")).toBe("foo.txt")
  })
})
