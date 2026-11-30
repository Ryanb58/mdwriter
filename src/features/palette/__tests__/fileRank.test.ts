import { describe, expect, it } from "vitest"
import { MAX_FILE_RESULTS, rankFiles, toPaletteFile } from "../fileRank"

const mk = (rel: string, mtime = 0) =>
  toPaletteFile({ name: rel.replace(/^.*\//, "").replace(/\.md$/, ""), path: "/v/" + rel, rel, mtime })

describe("rankFiles", () => {
  it("precomputes folder once", () => {
    expect(mk("a/b/note.md").folder).toBe("a/b")
    expect(mk("note.md").folder).toBe("")
  })
  it("caps empty-query results at 100, keeping incoming order", () => {
    const files = Array.from({ length: 500 }, (_, i) => mk(`n${i}.md`))
    const out = rankFiles(files, "")
    expect(out).toHaveLength(MAX_FILE_RESULTS)
    expect(out[0].rel).toBe("n0.md")
  })
  it("ranks title prefix above path match and requires every token", () => {
    const files = [mk("projects/alpha-notes.md"), mk("alpha.md"), mk("zzz.md")]
    expect(rankFiles(files, "alpha")[0].rel).toBe("alpha.md")
    expect(rankFiles(files, "alpha zzz")).toHaveLength(0)
    expect(rankFiles(files, "prj")).toHaveLength(1) // subsequence on rel
  })
  it("a match beyond the first 100 files is still found", () => {
    const files = Array.from({ length: 500 }, (_, i) => mk(`n${i}.md`))
    files.push(mk("needle.md"))
    expect(rankFiles(files, "needle")[0].rel).toBe("needle.md")
  })
})
