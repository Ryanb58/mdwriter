// @vitest-environment jsdom
import { createEvent, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../../../lib/store"
import { flushOpenDocSave, retryOpenDocSave } from "../../../lib/writeDoc"
import { useAutoSave } from "../useAutoSave"

vi.mock("../../../lib/writeDoc", () => ({
  flushOpenDocSave: vi.fn().mockResolvedValue(undefined),
  retryOpenDocSave: vi.fn().mockResolvedValue(undefined),
  scheduleOpenDocSave: vi.fn(),
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
}))

const path = "/vault/note.md"

function pressKey(options: KeyboardEventInit) {
  const event = createEvent.keyDown(document, options)
  fireEvent(document, event)
  return event
}

describe("useAutoSave save-now shortcut", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useStore.setState({ openDoc: null })
  })

  it.each([
    ["Cmd+S", { metaKey: true, key: "s" }],
    ["Ctrl+S", { ctrlKey: true, key: "S" }],
  ])("prevents default and saves the open document on %s", (_label, options) => {
    useStore.getState().openAnalyzedDocument(path, "# Note", "disk")
    renderHook(useAutoSave)

    expect(pressKey(options).defaultPrevented).toBe(true)
    expect(flushOpenDocSave).toHaveBeenCalledExactlyOnceWith(path)
  })

  it("ignores Cmd+S already handled by a focused element", () => {
    useStore.getState().openAnalyzedDocument(path, "# Note", "disk")
    renderHook(useAutoSave)
    render(<input onKeyDown={(e) => e.preventDefault()} />)

    expect(fireEvent.keyDown(screen.getByRole("textbox"), { metaKey: true, key: "s" })).toBe(false)
    expect(flushOpenDocSave).not.toHaveBeenCalled()
  })

  it("retries a failed save without requiring another edit first", () => {
    useStore.getState().openAnalyzedDocument(path, "draft", "disk")
    useStore.getState().patchOpenDoc({ saveStatus: "error", dirty: true })
    renderHook(useAutoSave)
    pressKey({ ctrlKey: true, key: "s" })
    expect(retryOpenDocSave).toHaveBeenCalledOnce()
  })

  it("ignores Cmd+S while a modal is open", () => {
    useStore.getState().openAnalyzedDocument(path, "# Note", "disk")
    renderHook(useAutoSave)
    render(<div role="dialog" aria-modal="true" />)

    expect(pressKey({ metaKey: true, key: "s" }).defaultPrevented).toBe(false)
    expect(flushOpenDocSave).not.toHaveBeenCalled()
  })

  it.each([
    ["Shift", { metaKey: true, shiftKey: true, key: "S" }],
    ["Alt", { ctrlKey: true, altKey: true, key: "s" }],
  ])("ignores the shortcut with %s held", (_label, options) => {
    useStore.getState().openAnalyzedDocument(path, "# Note", "disk")
    renderHook(useAutoSave)

    expect(pressKey(options).defaultPrevented).toBe(false)
    expect(flushOpenDocSave).not.toHaveBeenCalled()
  })

  it("does not save or prevent default without an open note", () => {
    renderHook(useAutoSave)

    expect(pressKey({ ctrlKey: true, key: "s" }).defaultPrevented).toBe(false)
    expect(flushOpenDocSave).not.toHaveBeenCalled()
  })
})
