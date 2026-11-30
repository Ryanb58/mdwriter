// @vitest-environment jsdom
import { act, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { getShikiHighlighter } from "../../../lib/shikiHighlighter"
import { MAX_HIGHLIGHT_LINES, SETTLE_MS, ShikiCode } from "../ShikiCode"

/**
 * R1-N4: Shiki tokenizes a whole block at a time, so re-tokenizing on every
 * streamed chunk is quadratic. Big blocks stay plain; smaller ones only
 * re-tokenize once the code stops changing.
 */
const plain = (code: string) => <code className="plain-fallback">{code}</code>

async function readyHighlighter() {
  const hl = await getShikiHighlighter()
  await hl.ensureLanguage("typescript")
  return hl
}

afterEach(() => vi.restoreAllMocks())

describe("ShikiCode (R1-N4)", () => {
  it("a small closed block is highlighted with dual-theme tokens", async () => {
    await readyHighlighter()
    const code = "const answer: number = 42"
    const { container } = render(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    await waitFor(() => expect(container.querySelectorAll(".shiki-token").length).toBeGreaterThan(1))
    expect(container.querySelector("code")!.textContent).toBe(code)
    const kw = Array.from(container.querySelectorAll<HTMLElement>(".shiki-token")).find((el) => el.textContent === "const")
    expect(kw?.style.getPropertyValue("--shiki-dark")).toMatch(/^#/)
    expect(kw?.style.getPropertyValue("--shiki-light")).toMatch(/^#/)
  })

  it("a large block renders plain, quickly, without tokenizing", async () => {
    const hl = await readyHighlighter()
    const spy = vi.spyOn(hl, "codeToTokens")
    const code = Array.from({ length: 2000 }, (_, i) => `const v${i}: number = ${i} // <b>x</b>`).join("\n")
    const t0 = performance.now()
    const { container } = render(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, SETTLE_MS + 50))
    })
    expect(performance.now() - t0).toBeLessThan(500 + SETTLE_MS)
    expect(spy).not.toHaveBeenCalled()
    expect(container.querySelectorAll(".shiki-token").length).toBe(0)
    expect(container.querySelector("code.plain-fallback")!.textContent).toBe(code)
    // Text nodes only — the markup-looking content is not parsed as HTML.
    expect(container.querySelector("b")).toBeNull()
  })

  it("just over the line cap stays plain", async () => {
    const hl = await readyHighlighter()
    const spy = vi.spyOn(hl, "codeToTokens")
    const code = "let x = 1\n".repeat(MAX_HIGHLIGHT_LINES)
    const { container } = render(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, SETTLE_MS + 50))
    })
    expect(spy).not.toHaveBeenCalled()
    expect(container.querySelectorAll(".shiki-token").length).toBe(0)
  })

  it("a streaming block is not re-tokenized per chunk, and highlights once when it settles", async () => {
    const hl = await readyHighlighter()
    let code = "const a = 1"
    const { container, rerender } = render(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    await waitFor(() => expect(container.querySelectorAll(".shiki-token").length).toBeGreaterThan(1))
    const spy = vi.spyOn(hl, "codeToTokens")
    for (let i = 0; i < 50; i++) {
      code += `\nconst b${i} = ${i}`
      rerender(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    }
    expect(spy).not.toHaveBeenCalled()
    // Highlighted prefix stays, the streamed tail shows as plain text.
    expect(container.querySelectorAll(".shiki-token").length).toBeGreaterThan(1)
    expect(container.querySelector("code")!.textContent).toBe(code)
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1), { timeout: SETTLE_MS * 4 })
    await waitFor(() =>
      expect(
        Array.from(container.querySelectorAll(".shiki-token")).some((el) => el.textContent === "b49"),
      ).toBe(true),
    )
    expect(container.querySelector("code")!.textContent).toBe(code)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it("a non-append change falls back to plain text until it settles", async () => {
    await readyHighlighter()
    const { container, rerender } = render(<ShikiCode code="const a = 1" language="ts" fallback={plain("const a = 1")} />)
    await waitFor(() => expect(container.querySelectorAll(".shiki-token").length).toBeGreaterThan(1))
    rerender(<ShikiCode code="let z = 2" language="ts" fallback={plain("let z = 2")} />)
    expect(container.querySelector("code")!.textContent).toBe("let z = 2")
    await waitFor(() => expect(container.querySelectorAll(".shiki-token").length).toBeGreaterThan(1))
    expect(container.querySelector("code")!.textContent).toBe("let z = 2")
  })
})
