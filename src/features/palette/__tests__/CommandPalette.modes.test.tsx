// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })

const h = vi.hoisted(() => ({ sendPrompt: vi.fn(), openPanel: vi.fn(), notes: [] as unknown[] }))
vi.mock("../../ai/useAiSession", () => ({ sendPrompt: h.sendPrompt }))
vi.mock("../../../layout/layoutControl", () => ({ openPanel: h.openPanel }))
vi.mock("../../../lib/vaultNotes", async (orig) => {
  const actual = await orig<typeof import("../../../lib/vaultNotes")>()
  return { ...actual, useOnDemandVaultNotes: () => ({ notes: h.notes, status: "ready", error: null }) }
})
vi.mock("../../tree/treeLoader", () => ({ revealPath: vi.fn() }))

import { useStore } from "../../../lib/store"
import { CommandPalette } from "../CommandPalette"

const key = (init: KeyboardEventInit) =>
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })) })

describe("CommandPalette shortcuts", () => {
  beforeEach(() => {
    h.sendPrompt.mockClear()
    h.openPanel.mockClear()
    h.notes = []
    useStore.setState({ rootPath: "/vault", aiRunning: false, aiBusy: null, rightPaneTab: "properties" })
  })
  afterEach(cleanup)

  it("a different mode's shortcut switches modes; the same one toggles closed", () => {
    render(<CommandPalette />)
    key({ key: "p", metaKey: true })
    expect(screen.getByPlaceholderText(/Open recent/)).toBeInTheDocument()

    key({ key: "F", metaKey: true, shiftKey: true }) // uppercase key: case-insensitive
    expect(screen.getByPlaceholderText("Search the vault…")).toBeInTheDocument()

    key({ key: "k", metaKey: true })
    expect(screen.getByPlaceholderText(/Ask the agent/)).toBeInTheDocument()

    key({ key: "k", metaKey: true }) // same mode → close
    expect(screen.queryByPlaceholderText(/Ask the agent/)).toBeNull()
  })

  it("ignores Alt chords", () => {
    render(<CommandPalette />)
    key({ key: "p", metaKey: true, altKey: true })
    expect(screen.queryByPlaceholderText(/Open recent/)).toBeNull()
  })

  it("Escape in the @-popover closes only the popover and keeps the prompt", () => {
    h.notes = [{ name: "Alpha", path: "/vault/Alpha.md", rel: "Alpha.md" }]
    render(<CommandPalette />)
    key({ key: "k", metaKey: true })
    const ta = screen.getByPlaceholderText(/Ask the agent/) as HTMLTextAreaElement
    fireEvent.change(ta, { target: { value: "see @Al", selectionStart: 7 } })
    ta.setSelectionRange(7, 7)
    fireEvent.select(ta)
    expect(screen.getByText("Alpha")).toBeInTheDocument()

    fireEvent.keyDown(ta, { key: "Escape" })

    expect(screen.queryByText("Alpha")).toBeNull() // popover gone
    expect(screen.getByPlaceholderText(/Ask the agent/)).toHaveValue("see @Al") // palette + draft stay
    fireEvent.keyDown(ta, { key: "Escape" }) // second Escape (no popover) closes
    expect(screen.queryByPlaceholderText(/Ask the agent/)).toBeNull()
  })

  it("sending opens the right pane on the AI tab", () => {
    render(<CommandPalette />)
    key({ key: "k", metaKey: true })
    const ta = screen.getByPlaceholderText(/Ask the agent/)
    fireEvent.change(ta, { target: { value: "hello" } })
    fireEvent.keyDown(ta, { key: "Enter" })
    expect(h.openPanel).toHaveBeenCalledWith("right")
    expect(useStore.getState().rightPaneTab).toBe("ai")
    expect(h.sendPrompt).toHaveBeenCalledWith("hello")
  })

  it("while the agent is running, send is disabled with a hint and the prompt is kept", () => {
    useStore.setState({ aiRunning: true })
    render(<CommandPalette />)
    key({ key: "k", metaKey: true })
    const ta = screen.getByPlaceholderText(/Ask the agent/)
    fireEvent.change(ta, { target: { value: "hello" } })
    fireEvent.keyDown(ta, { key: "Enter" })
    expect(h.sendPrompt).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent(/still answering/)
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled()
    expect(ta).toHaveValue("hello")
  })

  it("textarea grows with content, capped at 180px", () => {
    render(<CommandPalette />)
    key({ key: "k", metaKey: true })
    const ta = screen.getByPlaceholderText(/Ask the agent/) as HTMLTextAreaElement
    Object.defineProperty(ta, "scrollHeight", { configurable: true, value: 500 })
    fireEvent.change(ta, { target: { value: "a\nb\nc" } })
    expect(ta.style.height).toBe("180px")
    expect(ta.style.overflowY).toBe("auto")
  })

  it("the ask card no longer clips its popover (no overflow-hidden)", () => {
    render(<CommandPalette />)
    key({ key: "k", metaKey: true })
    const card = screen.getByPlaceholderText(/Ask the agent/).closest(".rounded-xl")!
    expect(card.className).not.toContain("overflow-hidden")
  })

  it("file mode caps rendered rows at 100 and finds matches beyond them", () => {
    h.notes = Array.from({ length: 400 }, (_, i) => ({ name: `note${i}`, path: `/vault/note${i}.md`, rel: `note${i}.md` }))
    render(<CommandPalette />)
    key({ key: "p", metaKey: true })
    expect(document.querySelectorAll("[cmdk-item]").length).toBe(100)
    fireEvent.change(screen.getByPlaceholderText(/Open recent/), { target: { value: "note399" } })
    expect(document.querySelectorAll("[cmdk-item]").length).toBe(1)
  })
})
