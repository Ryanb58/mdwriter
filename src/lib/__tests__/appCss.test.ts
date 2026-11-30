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

  it("H1 is matched via :not([data-level]), not the dead data-level=1 content rule (5.3-d)", () => {
    expect(compact).toContain(
      '.bn-block-content[data-content-type="heading"]:not([data-level]) { padding-top: 0.6rem;',
    )
    expect(compact).not.toContain('.bn-block-content[data-content-type="heading"][data-level="1"]')
    // Side menu height follows 2 * 0.6rem.
    expect(compact).toContain("height: calc(33.6px + 1.2rem)")
    expect(compact).toContain("height: calc(1cap + 1.2rem)")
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
