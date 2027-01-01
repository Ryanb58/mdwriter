// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../../../lib/store"
import { FindBar } from "../FindBar"
import { findTargetShouldScroll, useFindState } from "../findState"

function openFind() {
  fireEvent.keyDown(document, { key: "f", ctrlKey: true })
  return screen.getByRole("textbox", { name: "Find in note" }) as HTMLInputElement
}

function runDebounce() {
  act(() => vi.advanceTimersByTime(150))
}

describe("FindBar exact editor targets", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useFindState.setState({ open: false, lastTarget: null })
    useStore.setState({
      rootPath: "/vault",
      openDoc: null,
      docRev: 0,
      editorMode: "raw",
      preferredEditorMode: "raw",
      pendingScroll: null,
    })
  })

  afterEach(() => {
    cleanup()
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  it("builds raw source ranges while keeping focus in the Find input", () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/raw.md",
      "one TWO two",
      "disk",
    )
    useStore.setState({ editorMode: "raw" })
    render(<FindBar />)

    const input = openFind()
    fireEvent.change(input, { target: { value: "two" } })
    runDebounce()

    expect(screen.getByText("1/2")).toBeInTheDocument()
    expect(useStore.getState().pendingScroll).toEqual({
      kind: "find-raw",
      path: "/vault/raw.md",
      from: 4,
      to: 7,
      requestId: expect.any(Number),
    })
    expect(input).toHaveFocus()

    const firstRequest = useStore.getState().pendingScroll
    const firstRequestId =
      firstRequest?.kind === "find-raw"
        ? firstRequest.requestId
        : -1
    fireEvent.keyDown(input, { key: "Enter" })
    expect(useStore.getState().pendingScroll).toEqual({
      kind: "find-raw",
      path: "/vault/raw.md",
      from: 8,
      to: 11,
      requestId: expect.any(Number),
    })
    const secondRequest = useStore.getState().pendingScroll
    expect(secondRequest?.kind).toBe("find-raw")
    expect(
      secondRequest?.kind === "find-raw" ? secondRequest.requestId : -1,
    ).toBeGreaterThan(firstRequestId)
    expect(input).toHaveFocus()
  })

  it("starts reverse navigation on the last match using CodeMirror line offsets", () => {
    useStore.getState().openAnalyzedDocument("/vault/raw.md", "one\r\ntwo\r\ntwo", "disk")
    render(<FindBar />)
    const input = openFind()
    fireEvent.change(input, { target: { value: "two" } })
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
    runDebounce()
    expect(screen.getByText("2/2")).toBeInTheDocument()
    expect(useStore.getState().pendingScroll).toMatchObject({ from: 8, to: 11 })
    fireEvent.keyDown(input, { key: "ArrowUp" })
    expect(useStore.getState().pendingScroll).toMatchObject({ from: 4, to: 7 })
  })

  it("keeps the Find input focused when pointer navigation is clicked", () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/raw.md",
      "one two two",
      "disk",
    )
    useStore.setState({ editorMode: "raw" })
    render(<FindBar />)
    const input = openFind()
    fireEvent.change(input, { target: { value: "two" } })
    runDebounce()

    const next = screen.getByRole("button", { name: "Next match" })
    const pointerDown = new MouseEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
    })
    next.dispatchEvent(pointerDown)
    // Model the browser's default pointer focus only when the handler allows it.
    if (!pointerDown.defaultPrevented) next.focus()
    fireEvent.click(next)

    expect(pointerDown.defaultPrevented).toBe(true)
    expect(input).toHaveFocus()
    expect(useStore.getState().pendingScroll).toMatchObject({
      kind: "find-raw",
      from: 8,
      to: 11,
    })
  })

  it("does not let the initial debounce overwrite rapid manual navigation", () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/raw.md",
      "one two two",
      "disk",
    )
    useStore.setState({ editorMode: "raw" })
    render(<FindBar />)
    const input = openFind()

    fireEvent.change(input, { target: { value: "two" } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.keyDown(input, { key: "Enter" })

    expect(screen.getByText("2/2")).toBeInTheDocument()
    expect(useStore.getState().pendingScroll).toMatchObject({
      kind: "find-raw",
      from: 8,
      to: 11,
    })

    runDebounce()

    expect(screen.getByText("2/2")).toBeInTheDocument()
    expect(useStore.getState().pendingScroll).toMatchObject({
      kind: "find-raw",
      from: 8,
      to: 11,
    })
  })

  it("searches the Markdown body in block mode and includes frontmatter in raw mode", () => {
    const frontmatter = "---\ntitle: Match\n---\n\n"
    useStore.getState().openAnalyzedDocument(
      "/vault/block.md",
      `${frontmatter}See **Match**`,
      "disk",
    )
    useStore.setState({ editorMode: "block" })
    render(<FindBar />)

    const input = openFind()
    fireEvent.change(input, { target: { value: "match" } })
    runDebounce()
    expect(screen.getByText("1/1")).toBeInTheDocument()
    expect(useStore.getState().pendingScroll).toEqual({
      kind: "find-raw",
      path: "/vault/block.md",
      from: 6,
      to: 11,
      requestId: expect.any(Number),
    })
    act(() => useStore.getState().requestEditorMode("raw"))
    runDebounce()
    expect(screen.getByText("1/2")).toBeInTheDocument()
    expect(useStore.getState().pendingScroll).toMatchObject({
      kind: "find-raw",
      from: 11,
      to: 16,
    })
  })

  it("resets on note changes and clamps the active match after edits", () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "hit hit hit", "disk")
    useStore.setState({ editorMode: "raw" })
    render(<FindBar />)
    const input = openFind()
    fireEvent.change(input, { target: { value: "hit" } })
    runDebounce()
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(screen.getByText("3/3")).toBeInTheDocument()

    act(() => useStore.getState().editOpenDoc("hit"))
    expect(screen.getByText("1/1")).toBeInTheDocument()
    expect(useStore.getState().pendingScroll).toMatchObject({
      kind: "find-raw",
      path: "/vault/a.md",
      from: 0,
      to: 3,
    })

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/b.md", "hit hit", "disk")
      useStore.setState({ editorMode: "raw" })
    })
    expect(screen.getByText("1/2")).toBeInTheDocument()
    runDebounce()
    expect(useStore.getState().pendingScroll).toMatchObject({
      kind: "find-raw",
      path: "/vault/b.md",
      from: 0,
      to: 3,
    })
  })

  it("clears an active highlight for an empty query and on close", () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "find me", "disk")
    useStore.setState({ editorMode: "raw" })
    render(<FindBar />)
    const input = openFind()
    fireEvent.change(input, { target: { value: "find" } })
    runDebounce()
    expect(useStore.getState().pendingScroll?.kind).toBe("find-raw")

    fireEvent.change(input, { target: { value: "" } })
    expect(useStore.getState().pendingScroll).toBeNull()

    fireEvent.change(input, { target: { value: "find" } })
    runDebounce()
    fireEvent.click(screen.getByRole("button", { name: "Close find" }))
    expect(useStore.getState().pendingScroll).toBeNull()
    expect(screen.queryByRole("textbox", { name: "Find in note" })).toBeNull()
  })

  describe("scroll intent (4.C3)", () => {
    function requestIdOf(target: unknown): number | undefined {
      const t = target as { kind?: string; requestId?: number } | null
      return t?.kind === "find-raw" ? t.requestId : undefined
    }

    it("raw: navigation scrolls, an edit-driven refresh does not", () => {
      useStore.getState().openAnalyzedDocument("/vault/a.md", "hit hit hit", "disk")
      useStore.setState({ editorMode: "raw" })
      render(<FindBar />)
      const input = openFind()
      fireEvent.change(input, { target: { value: "hit" } })
      runDebounce()
      expect(findTargetShouldScroll(requestIdOf(useStore.getState().pendingScroll))).toBe(true)

      fireEvent.keyDown(input, { key: "Enter" })
      fireEvent.keyDown(input, { key: "Enter" })
      expect(findTargetShouldScroll()).toBe(true)

      // Typing in the editor shifts the active match: redraw, never scroll.
      act(() => useStore.getState().editOpenDoc("xx hit hit hit"))
      const refreshed = useStore.getState().pendingScroll
      expect(refreshed).toMatchObject({ kind: "find-raw", from: 11, to: 14 })
      expect(findTargetShouldScroll(requestIdOf(refreshed))).toBe(false)
      expect(findTargetShouldScroll()).toBe(false)

      fireEvent.keyDown(input, { key: "ArrowUp" })
      expect(findTargetShouldScroll(requestIdOf(useStore.getState().pendingScroll))).toBe(true)
      fireEvent.click(screen.getByRole("button", { name: "Next match" }))
      expect(findTargetShouldScroll(requestIdOf(useStore.getState().pendingScroll))).toBe(true)
    })

    it("block: an edit that shifts the match refreshes without scrolling", () => {
      useStore.getState().openAnalyzedDocument("/vault/block.md", "Match", "disk")
      useStore.setState({ editorMode: "block" })
      render(<FindBar />)
      const input = openFind()
      fireEvent.change(input, { target: { value: "match" } })
      runDebounce()
      const first = useStore.getState().pendingScroll
      expect(findTargetShouldScroll(requestIdOf(first))).toBe(true)

      act(() => useStore.getState().editOpenDoc("A Match"))
      const refreshed = useStore.getState().pendingScroll
      expect(refreshed).toMatchObject({ kind: "find-raw", from: 2, to: 7 })
      expect(findTargetShouldScroll(requestIdOf(refreshed))).toBe(false)

      fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
      expect(findTargetShouldScroll(requestIdOf(useStore.getState().pendingScroll))).toBe(true)
    })
  })

  it("publishes the open flag and keeps the query across close/reopen (1B6)", () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "find me", "disk")
    useStore.setState({ editorMode: "raw" })
    render(<FindBar />)
    expect(useFindState.getState().open).toBe(false)
    const input = openFind()
    expect(useFindState.getState().open).toBe(true)
    fireEvent.change(input, { target: { value: "find" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(useFindState.getState().open).toBe(false)

    // Edits while closed never publish a Find target.
    act(() => useStore.getState().editOpenDoc("find find find"))
    expect(useStore.getState().pendingScroll).toBeNull()

    const reopened = openFind()
    expect(reopened.value).toBe("find")
    runDebounce()
    expect(screen.getByText("1/3")).toBeInTheDocument()
  })
})
