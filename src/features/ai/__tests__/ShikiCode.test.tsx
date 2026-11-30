// @vitest-environment jsdom
import { act, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { getShikiHighlighter } from "../../../lib/shikiHighlighter"
import {
  __resetHighlightQueueForTests,
  exceedsHighlightCap,
  HIGHLIGHT_IDLE_TIMEOUT_MS,
  LONG_LINE_LENGTH,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINE_LENGTH,
  MAX_HIGHLIGHT_LINES,
  MAX_LONG_LINE_CHARS,
  pendingHighlightJobCount,
  SETTLE_MS,
  ShikiCode,
} from "../ShikiCode"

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

afterEach(() => {
  vi.restoreAllMocks()
  __resetHighlightQueueForTests()
})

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

  // SHIKI-F1: Shiki's grammar is ~quadratic in line length; `a`x10,000 on one
  // line froze the main thread for ~7 s even though it is under the char cap.
  it("a block with one 10,000-char line renders plain, fast, and never tokenizes", async () => {
    const hl = await readyHighlighter()
    const spy = vi.spyOn(hl, "codeToTokens")
    const code = "const s = 1\n" + "a".repeat(10_000) + "\nconst t = 2"
    const t0 = performance.now()
    const { container } = render(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    expect(performance.now() - t0).toBeLessThan(500)
    await act(async () => {
      await new Promise((r) => setTimeout(r, SETTLE_MS + 50))
    })
    expect(spy).not.toHaveBeenCalled()
    expect(container.querySelectorAll(".shiki-token").length).toBe(0)
    expect(container.querySelector("code.plain-fallback")!.textContent).toBe(code)
  })

  it("streaming into a long line switches to plain without tokenizing again", async () => {
    const hl = await readyHighlighter()
    let code = "const a = 1"
    const { container, rerender } = render(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    await waitFor(() => expect(container.querySelectorAll(".shiki-token").length).toBeGreaterThan(1))
    const spy = vi.spyOn(hl, "codeToTokens")
    code += "\n" + "x".repeat(MAX_HIGHLIGHT_LINE_LENGTH + 1)
    rerender(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    await act(async () => {
      await new Promise((r) => setTimeout(r, SETTLE_MS + 50))
    })
    expect(spy).not.toHaveBeenCalled()
    expect(container.querySelector("code.plain-fallback")!.textContent).toBe(code)
  })

  it("exceedsHighlightCap: per-line and aggregate long-line limits", () => {
    expect(exceedsHighlightCap("a".repeat(MAX_HIGHLIGHT_LINE_LENGTH))).toBe(false)
    expect(exceedsHighlightCap("a".repeat(MAX_HIGHLIGHT_LINE_LENGTH + 1))).toBe(true)
    expect(exceedsHighlightCap("x\n" + "a".repeat(MAX_HIGHLIGHT_LINE_LENGTH + 1) + "\ny")).toBe(true)
    const long = "b".repeat(LONG_LINE_LENGTH)
    const n = Math.floor(MAX_LONG_LINE_CHARS / LONG_LINE_LENGTH)
    expect(exceedsHighlightCap(Array(n).fill(long).join("\n"))).toBe(false)
    expect(exceedsHighlightCap(Array(n + 1).fill(long).join("\n"))).toBe(true)
    // Short lines don't count toward the long-line budget. (20 lines, not
    // 50: 50 x 499 chars now exceeds the 10,000-char whole-block cap, which
    // would mask what this asserts; 20 x 499 = 9,980 is still > MAX_LONG_LINE_CHARS.)
    expect(exceedsHighlightCap(Array(20).fill("c".repeat(LONG_LINE_LENGTH - 1)).join("\n"))).toBe(false)
    expect(exceedsHighlightCap("")).toBe(false)
  })

  it("normal blocks still highlight after the long-line guard", async () => {
    await readyHighlighter()
    const code = Array.from({ length: 50 }, (_, i) => `const v${i} = "${"z".repeat(100)}"`).join("\n")
    const { container } = render(<ShikiCode code={code} language="ts" fallback={plain(code)} />)
    await waitFor(() => expect(container.querySelectorAll(".shiki-token").length).toBeGreaterThan(50))
    expect(container.querySelector("code")!.textContent).toBe(code)
  })
})

/**
 * A realistic TypeScript block (~45 chars/line, mixed constructs) of `lines`
 * lines; `seed` makes blocks distinct.
 */
function realisticTs(lines: number, seed = 0): string {
  const tpl = [
    "// Fetches the user's settings and merges defaults.",
    "export interface Settings<T extends object = {}> {",
    "  theme: \"light\" | \"dark\"",
    "  fontSize?: number",
    "  extra: Record<string, T>",
    "}",
    "",
    "export async function load$(id: string): Promise<Settings> {",
    "  const res = await fetch(`/api/settings/${id}?v=$`)",
    "  if (!res.ok) throw new Error(`load failed: ${res.status}`)",
    "  const json = (await res.json()) as Partial<Settings>",
    "  return { theme: \"light\", extra: {}, ...json }",
    "}",
    "",
    "const cache$ = new Map<string, Settings>()",
    "for (let i = 0; i < 10; i++) cache$.set(String(i), defaults)",
    "/* block comment with a regex /a+b?/g inside */",
    "type Keys$ = keyof typeof cache$ | `k_${number}`",
    "export default class Store$ { private n = 0; inc() { return ++this.n } }",
  ]
  const out: string[] = []
  for (let i = 0; i < lines; i++) out.push(tpl[i % tpl.length].replaceAll("$", String(seed * 1000 + i)))
  return out.join("\n")
}

describe("ShikiCode highlight scheduling (PERF-MED-1)", () => {
  let idle: IdleRequestCallback[] = []
  let idleOptions: (IdleRequestOptions | undefined)[] = []

  function installIdleShim() {
    idle = []
    idleOptions = []
    window.requestIdleCallback = ((cb: IdleRequestCallback, opts?: IdleRequestOptions) => {
      idle.push(cb)
      idleOptions.push(opts)
      return idle.length
    }) as typeof window.requestIdleCallback
  }

  /** Run one pending idle slice (one task). */
  function runOneSlice() {
    const cb = idle.shift()
    if (!cb) return false
    act(() => cb({ didTimeout: false, timeRemaining: () => 0 }))
    return true
  }

  afterEach(() => {
    delete (window as { requestIdleCallback?: unknown }).requestIdleCallback
  })

  it("five finished 150-line blocks: plain first paint, at most one tokenization per idle slice", async () => {
    const hl = await readyHighlighter()
    installIdleShim()
    const spy = vi.spyOn(hl, "codeToTokens")
    const codes = Array.from({ length: 5 }, (_, i) => realisticTs(150, i))
    for (const c of codes) expect(exceedsHighlightCap(c)).toBe(false)
    const { container } = render(
      <>
        {codes.map((c, i) => (
          <ShikiCode key={i} code={c} language="ts" fallback={plain(c)} />
        ))}
      </>,
    )
    // First paint: plain text, nothing tokenized.
    expect(container.querySelectorAll(".shiki-token").length).toBe(0)
    expect(container.querySelectorAll("code.plain-fallback").length).toBe(5)
    await waitFor(() => expect(pendingHighlightJobCount()).toBe(5))
    expect(spy).not.toHaveBeenCalled()
    // Only one slice is ever outstanding, and it asks for a bounded wait.
    expect(idle.length).toBe(1)
    expect(idleOptions[0]).toEqual({ timeout: HIGHLIGHT_IDLE_TIMEOUT_MS })

    let slices = 0
    while (idle.length) {
      const before = spy.mock.calls.length
      runOneSlice()
      slices++
      expect(spy.mock.calls.length - before).toBeLessThanOrEqual(1)
      expect(idle.length).toBeLessThanOrEqual(1)
      // Colours arrive progressively: one more highlighted block per slice.
      expect(container.querySelectorAll("code.shiki-code").length).toBe(spy.mock.calls.length)
    }
    expect(slices).toBe(5)
    expect(spy).toHaveBeenCalledTimes(5)
    const blocks = container.querySelectorAll("code.shiki-code")
    expect(blocks.length).toBe(5)
    blocks.forEach((b, i) => expect(b.textContent).toBe(codes[i]))
  })

  it("a 201-line block and a 10,001-char block never reach the highlighter", async () => {
    const hl = await readyHighlighter()
    installIdleShim()
    const spy = vi.spyOn(hl, "codeToTokens")
    const manyLines = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, (_, i) => `let v${i} = ${i}`).join("\n")
    const manyChars = "const s = \"" + "a".repeat(MAX_HIGHLIGHT_CHARS - 12) + "\"\n"
    expect(manyLines.split("\n")).toHaveLength(201)
    expect(manyChars.length).toBe(MAX_HIGHLIGHT_CHARS + 1)
    const { container } = render(
      <>
        <ShikiCode code={manyLines} language="ts" fallback={plain(manyLines)} />
        <ShikiCode code={manyChars} language="ts" fallback={plain(manyChars)} />
      </>,
    )
    await act(async () => {
      await new Promise((r) => setTimeout(r, SETTLE_MS + 50))
    })
    while (runOneSlice()) { /* drain */ }
    expect(pendingHighlightJobCount()).toBe(0)
    expect(spy).not.toHaveBeenCalled()
    expect(container.querySelectorAll(".shiki-token").length).toBe(0)
    expect(container.querySelectorAll("code.plain-fallback").length).toBe(2)
  })

  it("200 lines / 10,000 chars is still within the caps", () => {
    expect(exceedsHighlightCap(Array(MAX_HIGHLIGHT_LINES).fill("x").join("\n"))).toBe(false)
    expect(exceedsHighlightCap(Array(MAX_HIGHLIGHT_LINES + 1).fill("x").join("\n"))).toBe(true)
    const base = Array(100).fill("y".repeat(99)).join("\n") // 9,999 chars
    expect(exceedsHighlightCap(base + "z")).toBe(false)
    expect(exceedsHighlightCap(base + "zz")).toBe(true)
  })

  it("unmounting cancels queued jobs", async () => {
    const hl = await readyHighlighter()
    installIdleShim()
    const spy = vi.spyOn(hl, "codeToTokens")
    const codes = [0, 1, 2].map((i) => realisticTs(20, i))
    const { unmount } = render(
      <>
        {codes.map((c, i) => (
          <ShikiCode key={i} code={c} language="ts" fallback={plain(c)} />
        ))}
      </>,
    )
    await waitFor(() => expect(pendingHighlightJobCount()).toBe(3))
    unmount()
    expect(pendingHighlightJobCount()).toBe(0)
    while (runOneSlice()) { /* drain */ }
    expect(spy).not.toHaveBeenCalled()
  })

  it("a code change replaces the queued job instead of adding one", async () => {
    const hl = await readyHighlighter()
    installIdleShim()
    const spy = vi.spyOn(hl, "codeToTokens")
    const a = "const a = 1"
    const b = "const a = 1\nconst b = 2"
    const { container, rerender } = render(<ShikiCode code={a} language="ts" fallback={plain(a)} />)
    await waitFor(() => expect(pendingHighlightJobCount()).toBe(1))
    rerender(<ShikiCode code={b} language="ts" fallback={plain(b)} />)
    // After the settle delay the job for `a` is gone and one for `b` waits.
    await act(async () => {
      await new Promise((r) => setTimeout(r, SETTLE_MS + 50))
    })
    expect(pendingHighlightJobCount()).toBe(1)
    while (runOneSlice()) { /* drain */ }
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toBe(b)
    expect(container.querySelector("code.shiki-code")!.textContent).toBe(b)
  })

  // Not a pass/fail perf gate (CI machines vary): records real Shiki cost
  // for blocks at and under the new caps, through the real highlighter.
  it("measures real tokenization cost of 150- and 200-line TS blocks", async () => {
    const hl = await readyHighlighter()
    const opts = {
      lang: "typescript",
      themes: { dark: "github-dark", light: "github-light" },
      defaultColor: false,
    } as const
    hl.codeToTokens("const warm = 1", opts)
    const results: Record<string, { chars: number; ms: number[] }> = {}
    for (const lines of [150, 200]) {
      const code = realisticTs(lines, 7)
      expect(exceedsHighlightCap(code)).toBe(false)
      const ms: number[] = []
      for (let run = 0; run < 3; run++) {
        const t0 = performance.now()
        const { tokens } = hl.codeToTokens(code + `\n// run ${run}`, opts)
        ms.push(Math.round(performance.now() - t0))
        expect(tokens.length).toBe(lines + 1)
      }
      results[`${lines} lines`] = { chars: code.length, ms }
    }
    console.log("[PERF-MED-1] shiki TS tokenization ms (3 runs):", JSON.stringify(results))
  })
})
