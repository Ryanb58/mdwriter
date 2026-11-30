// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../../../lib/store"

const h = vi.hoisted(() => ({ searchVault: vi.fn(), revealPath: vi.fn() }))
vi.mock("../../../lib/ipc", async (orig) => {
  const actual = await orig<typeof import("../../../lib/ipc")>()
  return { ...actual, ipc: { ...actual.ipc, searchVault: h.searchVault } }
})
vi.mock("../../tree/treeLoader", () => ({ revealPath: h.revealPath }))
Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })

import { SearchMode, __renderCounts } from "../SearchMode"

const flush = async (ms = 0) => {
  await act(async () => {
    vi.advanceTimersByTime(ms)
    for (let i = 0; i < 4; i++) await Promise.resolve()
  })
}
const hit = (path: string, line: number) => ({ path, line, colStart: 0, colEnd: 3, snippet: "abc def" })

describe("SearchMode", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    h.searchVault.mockReset()
    useStore.setState({ rootPath: "/vault", settings: { ...useStore.getState().settings, hideGitignored: false } })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("passes settings.hideGitignored to the backend", async () => {
    useStore.setState({ settings: { ...useStore.getState().settings, hideGitignored: true } })
    h.searchVault.mockResolvedValue({ hits: [], truncated: false, filesScanned: 0 })
    render(<SearchMode initialQuery="abc" onQueryChange={vi.fn()} close={vi.fn()} />)
    await flush(200)
    expect(h.searchVault).toHaveBeenCalledWith("/vault", "abc", { hideGitignored: true })
  })

  it("clearing the box invalidates an in-flight search so its late result is dropped", async () => {
    let resolve!: (v: unknown) => void
    h.searchVault.mockReturnValue(new Promise((r) => { resolve = r }))
    render(<SearchMode initialQuery="abc" onQueryChange={vi.fn()} close={vi.fn()} />)
    await flush(200) // request now in flight
    fireEvent.change(screen.getByPlaceholderText("Search the vault…"), { target: { value: "" } })
    await act(async () => {
      resolve({ hits: [hit("/vault/a.md", 1)], truncated: false, filesScanned: 1 })
      await Promise.resolve()
    })
    expect(screen.queryByText("1 match in 1 file")).toBeNull()
    expect(screen.getByText("Type at least 2 characters.")).toBeInTheDocument()
  })

  it("Enter is ignored while a new search is loading (stale list)", async () => {
    h.searchVault.mockResolvedValueOnce({ hits: [hit("/vault/a.md", 1)], truncated: false, filesScanned: 1 })
    const close = vi.fn()
    render(<SearchMode initialQuery="abc" onQueryChange={vi.fn()} close={close} />)
    await flush(200)
    const input = screen.getByPlaceholderText("Search the vault…")
    h.searchVault.mockReturnValue(new Promise(() => {}))
    fireEvent.change(input, { target: { value: "abcd" } }) // → loading, old hits still shown
    fireEvent.keyDown(input, { key: "Enter" })
    expect(close).not.toHaveBeenCalled()
    expect(useStore.getState().selectedPath).not.toBe("/vault/a.md")
  })

  it("arrow keys re-render only the groups that gain/lose the highlight, not all rows", async () => {
    const hits = Array.from({ length: 500 }, (_, i) => hit(`/vault/f${Math.floor(i / 5)}.md`, (i % 5) + 1)) // 100 files × 5
    h.searchVault.mockResolvedValue({ hits, truncated: false, filesScanned: 100 })
    render(<SearchMode initialQuery="abc" onQueryChange={vi.fn()} close={vi.fn()} />)
    await flush(200)
    expect(document.querySelectorAll("[data-hit-idx]").length).toBe(500)

    const input = screen.getByPlaceholderText("Search the vault…")
    __renderCounts.group = 0
    __renderCounts.row = 0
    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    // Unmemoized this would be 100 groups / 500 rows per keypress.
    expect(__renderCounts.group).toBeLessThanOrEqual(4)
    expect(__renderCounts.row).toBeLessThanOrEqual(6)
  })
})
