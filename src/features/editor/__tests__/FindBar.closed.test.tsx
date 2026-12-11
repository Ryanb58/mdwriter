// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const spies = vi.hoisted(() => ({ findRanges: vi.fn() }))

vi.mock("../findInText", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../findInText")>()
  spies.findRanges.mockImplementation(actual.findRanges)
  return { ...actual, findRanges: spies.findRanges }
})

import { useStore } from "../../../lib/store"
import { FindBar } from "../FindBar"
import { useFindState } from "../findState"

describe("FindBar while closed (1B6)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useFindState.setState({ open: false, lastTarget: null })
    useStore.setState({ rootPath: "/vault", openDoc: null, docRev: 0, pendingScroll: null })
  })

  afterEach(() => {
    cleanup()
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  it.each(["raw", "block"] as const)("stops computing matches after closing Find in %s mode", (mode) => {
    useStore.getState().openAnalyzedDocument("/vault/note.md", "one two", "disk")
    useStore.setState({ editorMode: mode })
    render(<FindBar />)

    fireEvent.keyDown(document, { key: "f", ctrlKey: true })
    const input = screen.getByRole("textbox", { name: "Find in note" })
    fireEvent.change(input, { target: { value: "two" } })
    act(() => vi.advanceTimersByTime(150))
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByRole("textbox", { name: "Find in note" })).toBeNull()

    spies.findRanges.mockClear()
    for (let i = 0; i < 20; i += 1) {
      act(() => useStore.getState().editOpenDoc(`one two ${"x".repeat(i)}`))
    }
    expect(spies.findRanges).not.toHaveBeenCalled()

    // The Cmd/Ctrl+F listener stayed mounted.
    fireEvent.keyDown(document, { key: "f", ctrlKey: true })
    expect(screen.getByRole("textbox", { name: "Find in note" })).toBeInTheDocument()
    expect(spies.findRanges).toHaveBeenCalled()
  })
})
