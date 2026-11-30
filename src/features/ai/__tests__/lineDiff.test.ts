import { describe, expect, it } from "vitest"
import { diffLines } from "../lineDiff"

describe("diffLines", () => {
  it("returns all-equal when inputs match", () => {
    const out = diffLines("a\nb\nc", "a\nb\nc")
    expect(out).toEqual([
      { kind: "equal", text: "a" },
      { kind: "equal", text: "b" },
      { kind: "equal", text: "c" },
    ])
  })

  it("marks additions at the end", () => {
    const out = diffLines("a\nb", "a\nb\nc")
    expect(out).toEqual([
      { kind: "equal", text: "a" },
      { kind: "equal", text: "b" },
      { kind: "add", text: "c" },
    ])
  })

  it("marks removals from the middle", () => {
    const out = diffLines("a\nb\nc", "a\nc")
    expect(out).toEqual([
      { kind: "equal", text: "a" },
      { kind: "remove", text: "b" },
      { kind: "equal", text: "c" },
    ])
  })

  it("ignores a trailing newline difference", () => {
    expect(diffLines("a\nb\n", "a\nb")).toEqual([
      { kind: "equal", text: "a" },
      { kind: "equal", text: "b" },
    ])
  })

  it("handles a full rewrite", () => {
    const out = diffLines("old", "new")
    expect(out).toEqual([
      { kind: "remove", text: "old" },
      { kind: "add", text: "new" },
    ])
  })
})

import { legacyDiffLines } from "./lineDiff.legacy"

describe("diffLines parity + perf", () => {
  function rng(seed: number) {
    let s = seed
    return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
  }

  // Trimming the common suffix may pick a different (equally minimal) LCS
  // alignment than the legacy full-table walk when lines repeat, so compare
  // structurally: both must reconstruct the inputs with the same LCS length.
  it("matches the legacy full-LCS result (same LCS, valid script) on a random corpus", () => {
    const r = rng(42)
    const alphabet = ["a", "b", "c", "d", ""]
    const gen = () =>
      Array.from({ length: Math.floor(r() * 12) }, () => alphabet[Math.floor(r() * alphabet.length)]).join("\n") +
      (r() < 0.3 ? "\n" : "")
    const norm = (x: string) => {
      const p = x.split("\n")
      if (p[p.length - 1] === "") p.pop()
      return p
    }
    for (let k = 0; k < 2000; k++) {
      const x = gen()
      const y = gen()
      const next = diffLines(x, y)
      const old = legacyDiffLines(x, y)
      expect(next.filter((d) => d.kind !== "add").map((d) => d.text)).toEqual(norm(x))
      expect(next.filter((d) => d.kind !== "remove").map((d) => d.text)).toEqual(norm(y))
      expect(next.filter((d) => d.kind === "equal")).toHaveLength(
        old.filter((d) => d.kind === "equal").length,
      )
    }
  })

  it("is identical to legacy output when lines are unique (no tie-breaking)", () => {
    const r = rng(7)
    for (let k = 0; k < 500; k++) {
      const pool = Array.from({ length: 14 }, (_, i) => `L${i}`)
      const pick = () => pool.filter(() => r() < 0.6).join("\n")
      const x = pick()
      const y = pick()
      expect(diffLines(x, y)).toEqual(legacyDiffLines(x, y))
    }
  })

  it("diffs a 5k-line single-line edit quickly", () => {
    const base = Array.from({ length: 5000 }, (_, i) => `line ${i}`)
    const edited = [...base]
    edited[2500] = "changed"
    const t0 = performance.now()
    const out = diffLines(base.join("\n"), edited.join("\n"))
    expect(performance.now() - t0).toBeLessThan(200)
    expect(out.filter((d) => d.kind !== "equal")).toEqual([
      { kind: "remove", text: "line 2500" },
      { kind: "add", text: "changed" },
    ])
  })

  it("falls back to remove-all/add-all for huge differing middles", () => {
    const a = Array.from({ length: 1500 }, (_, i) => `a${i}`).join("\n")
    const b = Array.from({ length: 1500 }, (_, i) => `b${i}`).join("\n")
    const out = diffLines(a, b)
    expect(out).toHaveLength(3000)
    expect(out.slice(0, 1500).every((d) => d.kind === "remove")).toBe(true)
  })
})
