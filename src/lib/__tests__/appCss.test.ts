import { describe, expect, it } from "vitest"

// Read the file directly: Vite's Tailwind plugin empties `App.css?raw`, and the
// project has no @types/node, so go through a loosely-typed dynamic import.
const { readFileSync } = (await import(/* @vite-ignore */ "node:fs" as string)) as {
  readFileSync(path: URL, enc: string): string
}
const css = readFileSync(new URL("../../App.css", import.meta.url), "utf8")
const compact = css.replace(/\s+/g, " ")

describe("App.css guards", () => {
  it("selection text uses the primary text color (5.1)", () => {
    expect(compact).toMatch(/::selection \{[^}]*color: var\(--color-text\)/)
    expect(compact).not.toMatch(/::selection \{[^}]*color: var\(--color-accent-fg\)/)
  })

  it("styles level-one headings in the editing preview", () => {
    expect(compact).toMatch(/\.prosemark-editor \.cm-heading-1 \{[^}]*padding-top: 0\.6rem/)
  })

  it("scrollbar hover avoids the universal selector (5.3-k-a)", () => {
    expect(compact).not.toContain("*:hover > ::-webkit-scrollbar-thumb")
    expect(compact).toContain(":hover::-webkit-scrollbar-thumb")
  })

  it("has a global :focus-visible ring in @layer base (5.4-d)", () => {
    const layer = compact.slice(compact.indexOf("@layer base"))
    expect(layer).toContain("button:focus-visible")
    expect(layer).toContain('[role="button"]:focus-visible')
    expect(layer).toContain("summary:focus-visible")
    expect(layer).toContain('[tabindex]:not([tabindex="-1"]):focus-visible')
    expect(layer).toContain("outline: 2px solid var(--color-accent); outline-offset: 1px;")
  })
})
