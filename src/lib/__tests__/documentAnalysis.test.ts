import { describe, expect, it } from "vitest"
import { analyzeDocument, fingerprintDocument } from "../documentAnalysis"

describe("analyzeDocument", () => {
  it("accepts valid frontmatter and Markdown containing a footnote", () => {
    const text = "---\ntemplate: <Panel>{value}</Panel>\n---\n\nA note[^source]."
    expect(analyzeDocument(text).parseError).toBeNull()
  })

  it("reports malformed frontmatter", () => {
    const text = '---\ntitle: "bad\\q"\n---\n\nBody'
    expect(analyzeDocument(text).parseError).toMatch(/escape/i)
  })

  it("does not treat preserved but unmodeled complex YAML as a parse error", () => {
    const text = [
      "---",
      "defaults: &defaults",
      "  nested:",
      "    enabled: true",
      "merged:",
      "  <<: *defaults",
      "description: |",
      "  Multiple lines stay byte-for-byte.",
      "---",
      "",
      "Body",
    ].join("\n")

    expect(analyzeDocument(text).parseError).toBeNull()
  })

  it("fingerprints the complete text deterministically", () => {
    const text = "---\ntitle: One\n---\n\nBody"
    const fingerprint = fingerprintDocument(text)

    expect(analyzeDocument(text).contentFingerprint).toBe(fingerprint)
    expect(fingerprintDocument(text.replace("One", "Two"))).not.toBe(fingerprint)
    expect(fingerprintDocument(text.replace("Body", "Different body"))).not.toBe(fingerprint)
  })
})
