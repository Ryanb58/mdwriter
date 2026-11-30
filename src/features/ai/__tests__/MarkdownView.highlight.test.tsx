// @vitest-environment jsdom
import { render, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("../../tree/treeLoader", () => ({ revealPath: vi.fn() }))

import { MarkdownView } from "../MarkdownView"
import { getShikiHighlighter } from "../../../lib/shikiHighlighter"

/**
 * 2.4: chat code blocks reuse the editor's lazy Shiki highlighter instead of
 * highlight.js. Explicit known languages get dual-theme token spans; there is
 * no auto-detection, so unlabeled / unknown fences stay plain.
 */
describe("MarkdownView code highlighting", () => {
  it("highlights a fenced block with a known language using dual-theme tokens", async () => {
    const { container } = render(
      <MarkdownView text={'```ts\nconst answer: number = 42\n```'} />,
    )
    // Plain fallback renders immediately (no blocking on the grammar chunk).
    expect(container.querySelector("pre code")?.textContent).toContain("const answer")

    await waitFor(
      () => expect(container.querySelectorAll("pre .shiki-token").length).toBeGreaterThan(1),
      { timeout: 5000 },
    )
    const code = container.querySelector("pre code")!
    expect(code.className).toContain("language-ts")
    expect(code.textContent).toBe("const answer: number = 42")
    const keyword = Array.from(container.querySelectorAll<HTMLElement>(".shiki-token")).find(
      (el) => el.textContent === "const",
    )
    expect(keyword?.style.getPropertyValue("--shiki-dark")).toMatch(/^#/)
    expect(keyword?.style.getPropertyValue("--shiki-light")).toMatch(/^#/)
    // No highlight.js classes anywhere.
    expect(container.querySelector("[class*='hljs']")).toBeNull()
  })

  it("does not auto-detect: unlabeled and unknown-language fences stay plain", async () => {
    const { container } = render(
      <MarkdownView
        text={'```\nconst x = 1\n```\n\n```brainfuck\n+[-->+<]>.\n```'}
      />,
    )
    // Give any (wrong) async highlighting a chance to land.
    const hl = await getShikiHighlighter()
    await hl.ensureLanguage("typescript")
    await new Promise((r) => setTimeout(r, 20))
    expect(container.querySelectorAll(".shiki-token").length).toBe(0)
    expect(container.textContent).toContain("const x = 1")
    expect(container.textContent).toContain("+[-->+<]>.")
  })

  it("keeps inline code unhighlighted", () => {
    const { container } = render(<MarkdownView text="use `const x` here" />)
    expect(container.querySelector(":not(pre) > code")?.textContent).toBe("const x")
    expect(container.querySelectorAll(".shiki-token").length).toBe(0)
  })
})
