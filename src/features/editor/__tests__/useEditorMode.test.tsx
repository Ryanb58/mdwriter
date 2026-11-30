// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../../../lib/store"
import { isModeToggleShortcut, useEditorMode } from "../useEditorMode"

describe("useEditorMode", () => {
  beforeEach(() => {
    useStore.setState({
      openDoc: null,
      editorMode: "block",
      preferredEditorMode: "block",
      blockModeOverrides: {},
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ""
  })

  it("routes direct mode requests through the compatibility guard", () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/risky.md",
      "A footnote[^one].",
      "disk",
    )
    const { result } = renderHook(() => useEditorMode())

    let outcome: "changed" | "blocked" | undefined
    act(() => {
      outcome = result.current.requestMode("block")
    })

    expect(outcome).toBe("blocked")
    expect(useStore.getState().editorMode).toBe("raw")
    expect(useStore.getState().preferredEditorMode).toBe("block")
  })

  it("lets an allowed direct request update the mode", () => {
    useStore.getState().openAnalyzedDocument("/vault/safe.md", "# Safe", "disk")
    const { result } = renderHook(() => useEditorMode())

    act(() => {
      result.current.requestMode("raw")
    })

    expect(useStore.getState().editorMode).toBe("raw")
  })

  it("guards the Cmd/Ctrl+E shortcut instead of bypassing it", () => {
    setPlatform("MacIntel")
    useStore.getState().openAnalyzedDocument(
      "/vault/risky.md",
      "A footnote[^one].",
      "disk",
    )
    renderHook(() => useEditorMode())

    const event = new KeyboardEvent("keydown", {
      key: "e",
      metaKey: true,
      cancelable: true,
    })
    act(() => document.dispatchEvent(event))

    expect(event.defaultPrevented).toBe(true)
    expect(useStore.getState().editorMode).toBe("raw")
    expect(useStore.getState().preferredEditorMode).toBe("block")
  })

  describe("shortcut gating (4.S1)", () => {
    function press(init: KeyboardEventInit) {
      const event = new KeyboardEvent("keydown", { key: "e", cancelable: true, ...init })
      act(() => document.dispatchEvent(event))
      return event
    }

    beforeEach(() => {
      useStore.getState().openAnalyzedDocument("/vault/safe.md", "# Safe", "disk")
    })

    it("toggles on ⌘E on macOS but leaves Ctrl+E (end of line) alone", () => {
      setPlatform("MacIntel")
      renderHook(() => useEditorMode())

      const ctrl = press({ ctrlKey: true })
      expect(ctrl.defaultPrevented).toBe(false)
      expect(useStore.getState().editorMode).toBe("block")

      const meta = press({ metaKey: true })
      expect(meta.defaultPrevented).toBe(true)
      expect(useStore.getState().editorMode).toBe("raw")
    })

    it("toggles on Ctrl+E on Windows/Linux and ignores the Meta key", () => {
      setPlatform("Win32")
      renderHook(() => useEditorMode())

      expect(press({ metaKey: true }).defaultPrevented).toBe(false)
      expect(useStore.getState().editorMode).toBe("block")

      expect(press({ ctrlKey: true }).defaultPrevented).toBe(true)
      expect(useStore.getState().editorMode).toBe("raw")
    })

    it("rejects Shift and Alt variants", () => {
      setPlatform("MacIntel")
      renderHook(() => useEditorMode())

      press({ metaKey: true, shiftKey: true })
      press({ metaKey: true, altKey: true })
      press({ metaKey: true, ctrlKey: true })
      expect(useStore.getState().editorMode).toBe("block")
    })

    it("ignores an event another handler already claimed", () => {
      setPlatform("Linux x86_64")
      renderHook(() => useEditorMode())
      const claim = (e: Event) => e.preventDefault()
      document.addEventListener("keydown", claim, { capture: true })
      try {
        press({ ctrlKey: true })
      } finally {
        document.removeEventListener("keydown", claim, { capture: true })
      }
      expect(useStore.getState().editorMode).toBe("block")
    })

    it("does nothing while a modal dialog is open", () => {
      setPlatform("MacIntel")
      renderHook(() => useEditorMode())
      const modal = document.createElement("div")
      modal.setAttribute("role", "dialog")
      modal.setAttribute("aria-modal", "true")
      document.body.appendChild(modal)

      const event = press({ metaKey: true })
      expect(event.defaultPrevented).toBe(false)
      expect(useStore.getState().editorMode).toBe("block")

      modal.remove()
      press({ metaKey: true })
      expect(useStore.getState().editorMode).toBe("raw")
    })

    it("exposes the pure predicate for both platforms", () => {
      const base = { key: "E", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false }
      expect(isModeToggleShortcut({ ...base, metaKey: true }, true)).toBe(true)
      expect(isModeToggleShortcut({ ...base, ctrlKey: true }, true)).toBe(false)
      expect(isModeToggleShortcut({ ...base, ctrlKey: true }, false)).toBe(true)
      expect(isModeToggleShortcut({ ...base, key: "f", ctrlKey: true }, false)).toBe(false)
    })
  })
})

function setPlatform(platform: string) {
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform)
}
