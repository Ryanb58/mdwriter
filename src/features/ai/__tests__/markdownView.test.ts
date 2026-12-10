import { describe, expect, it } from "vitest"
import { preprocessLinks, splitOutCode } from "../MarkdownView"

describe("preprocessLinks", () => {
  it("turns wikilinks into mdwriter: links", () => {
    expect(preprocessLinks("see [[Foo]] and [[Bar Baz]]")).toBe(
      "see [Foo](mdwriter:Foo) and [Bar Baz](mdwriter:Bar%20Baz)",
    )
  })

  it("uses the alias as the label and encodes only the target", () => {
    expect(preprocessLinks("[[Target|Alias]] and [[sub/Other.md|Read notes/foo.md, too]]")).toBe(
      "[Alias](mdwriter:Target) and [Read notes/foo.md, too](mdwriter:sub%2FOther)",
    )
  })

  it("links bare vault-relative markdown paths", () => {
    expect(preprocessLinks("open notes/foo.md please")).toBe(
      "open [notes/foo.md](mdwriter:notes%2Ffoo.md) please",
    )
  })

  it("leaves paths that are already markdown links alone", () => {
    const src = "see [notes/foo.md](other) here"
    expect(preprocessLinks(src)).toBe(src)
  })

  it("does not touch wikilinks inside fenced code blocks", () => {
    const src = "before\n```\n[[Skip|Alias]]\n```\nafter [[Take]]"
    const out = preprocessLinks(src)
    expect(out).toContain("[[Skip|Alias]]")
    expect(out).toContain("[Take](mdwriter:Take)")
  })

  it("does not touch wikilinks inside inline code", () => {
    const src = "use `[[Foo|Alias]]` to link but [[Bar]] is real"
    const out = preprocessLinks(src)
    expect(out).toContain("`[[Foo|Alias]]`")
    expect(out).toContain("[Bar](mdwriter:Bar)")
  })

  it("ignores empty wikilinks", () => {
    expect(preprocessLinks("[[]]")).toBe("[[]]")
  })

  it("leaves whitespace-only wikilinks untouched", () => {
    expect(preprocessLinks("text [[   ]] more")).toBe("text [[   ]] more")
  })

  it("links paths followed by trailing punctuation", () => {
    expect(preprocessLinks("see sub/path.md, it's fine")).toContain(
      "[sub/path.md](mdwriter:sub%2Fpath.md)",
    )
  })

  it("skips path-like tokens immediately after a `(` to avoid mangling `](url.md)`", () => {
    const src = "see [text](other/path.md) for details"
    expect(preprocessLinks(src)).toBe(src)
  })

  it("leaves URLs that contain .md alone", () => {
    const src = "see https://example.com/foo.md for context"
    // Bare-path regex requires a slash-containing segment that doesn't
    // include "://" — URLs naturally get skipped.
    expect(preprocessLinks(src)).toBe(src)
  })
})

/** Code regions as [start, end) slices, for readable assertions. */
function codeSlices(s: string): string[] {
  const out: string[] = []
  let start = 0
  for (const r of splitOutCode(s)) {
    if (r.code) out.push(s.slice(start, r.end))
    start = r.end
  }
  return out
}

describe("splitOutCode fences (5.3-b)", () => {
  it("treats ~~~ fences as code", () => {
    const src = "intro [[Take]]\n~~~py\n[[Skip]] notes/x.md\n~~~\nafter [[Also]]"
    expect(codeSlices(src)).toEqual(["~~~py\n[[Skip]] notes/x.md\n~~~\n"])
    const out = preprocessLinks(src)
    expect(out).toContain("[[Skip]] notes/x.md")
    expect(out).toContain("[Take](mdwriter:Take)")
    expect(out).toContain("[Also](mdwriter:Also)")
  })

  it("treats an unterminated trailing ``` fence (mid-stream) as code through the end", () => {
    const src = "text [[Take]]\n```ts\nconst a = \"[[Skip]]\"\nsee notes/y.md"
    expect(codeSlices(src)).toEqual(["```ts\nconst a = \"[[Skip]]\"\nsee notes/y.md"])
    const out = preprocessLinks(src)
    expect(out).toContain("[[Skip]]")
    expect(out).toContain("see notes/y.md")
    expect(out).not.toContain("mdwriter:Skip")
  })

  it("treats an unterminated ~~~ fence as code through the end", () => {
    const src = "a\n~~~\n[[Skip]]"
    expect(preprocessLinks(src)).toBe(src)
  })

  it("a ~~~ fence is not closed by ``` (and vice versa)", () => {
    const src = "~~~\n```\n[[Skip]]\n~~~\n[[Take]]"
    expect(codeSlices(src)).toEqual(["~~~\n```\n[[Skip]]\n~~~\n"])
    expect(preprocessLinks(src)).toContain("[Take](mdwriter:Take)")
  })

  it("finds a fence that follows inline code on an earlier line", () => {
    const src = "use `x` here\n~~~\n[[Skip]]\n~~~\n"
    expect(codeSlices(src)).toEqual(["`x`", "~~~\n[[Skip]]\n~~~\n"])
  })

  it("an unmatched backtick does not hide later wikilinks or fences", () => {
    const src = "a ` stray [[Take]]\n```\n[[Skip]]\n```\n"
    const out = preprocessLinks(src)
    expect(out).toContain("[Take](mdwriter:Take)")
    expect(out).toContain("```\n[[Skip]]\n```")
  })

  it("requires the closing fence to be at least as long as the opener", () => {
    const src = "````\n```\n[[Skip]]\n````\n[[Take]]"
    expect(codeSlices(src)).toEqual(["````\n```\n[[Skip]]\n````\n"])
  })
})

describe("splitOutCode stays linear (F-AI-2)", () => {
  // Runs on every streamed frame. Each unmatched backtick used to trigger a
  // fresh scan to the end of the string for the next fence / closing run.
  it("200KB of backtick-heavy text splits in well under a frame budget", () => {
    // 33k single backticks (the validator repro); plus an odd one at the end
    // that has no closer anywhere.
    const s = "a ` b\n".repeat(33_000) + "`"
    const t0 = performance.now()
    const regions = splitOutCode(s)
    const dt = performance.now() - t0
    expect(regions.at(-1)!.end).toBe(s.length)
    expect(dt).toBeLessThan(300)
  })

  it("unmatched runs of varied lengths before a fence stay fast and correct", () => {
    const s = "x `` y ``` z ` w\n".repeat(10_000) + "```\n[[in]]\n```\n[[out]]"
    const t0 = performance.now()
    const out = preprocessLinks(s)
    expect(performance.now() - t0).toBeLessThan(300)
    expect(out.endsWith("```\n[[in]]\n```\n[out](mdwriter:out)")).toBe(true)
  })
})
