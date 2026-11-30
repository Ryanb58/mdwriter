// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../../../lib/store"
import * as toast from "../../../lib/toast"
import {
  BLOCKED_NUDGE_MS,
  MarkdownCompatibilityBanner,
  notifyBlockViewBlocked,
} from "../MarkdownCompatibilityBanner"

describe("MarkdownCompatibilityBanner", () => {
  beforeEach(() => {
    useStore.setState({
      openDoc: null,
      preferredEditorMode: "block",
      editorMode: "block",
      blockModeOverrides: {},
    })
  })

  it("stays hidden for a safe document", () => {
    useStore.getState().openAnalyzedDocument("/vault/safe.md", "# Safe", "disk")

    const { container } = render(<MarkdownCompatibilityBanner />)

    expect(container).toBeEmptyDOMElement()
  })

  it("names the constructs that need raw-source preservation", () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/risky.md",
      "A note[^one].\n\n<div>Raw HTML</div>",
      "disk",
    )

    render(<MarkdownCompatibilityBanner />)

    expect(screen.getByRole("status")).toHaveTextContent("footnotes")
    expect(screen.getByRole("status")).toHaveTextContent("raw HTML blocks")
  })

  it("makes the explicit banner action the override path and remains visible afterward", () => {
    useStore.setState({ preferredEditorMode: "raw" })
    useStore.getState().openAnalyzedDocument(
      "/vault/risky.md",
      "A note[^one].",
      "disk",
    )

    render(<MarkdownCompatibilityBanner />)
    fireEvent.click(screen.getByRole("button", { name: "Edit in block mode anyway" }))

    expect(useStore.getState().editorMode).toBe("block")
    expect(useStore.getState().preferredEditorMode).toBe("raw")
    expect(screen.getByRole("status")).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Edit in block mode anyway" }),
    ).not.toBeInTheDocument()
  })

  it("stops claiming raw mode protects the note once block mode is overridden (5.3-j)", () => {
    useStore.setState({ preferredEditorMode: "raw" })
    useStore.getState().openAnalyzedDocument("/vault/risky.md", "A note[^one].", "disk")

    render(<MarkdownCompatibilityBanner />)
    expect(screen.getByRole("status")).toHaveTextContent(/Raw mode protects/)
    fireEvent.click(screen.getByRole("button", { name: "Edit in block mode anyway" }))

    expect(useStore.getState().editorMode).toBe("block")
    expect(screen.getByRole("status")).not.toHaveTextContent(/Raw mode protects/)
    expect(screen.getByRole("status")).toHaveTextContent(/Editing in block mode/)
    expect(screen.getByRole("status")).toHaveTextContent("footnotes")
  })

  describe("blocked Block-view feedback (5.3-j)", () => {
    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    it("emphasizes the banner and focuses the override when a switch is blocked", () => {
      vi.useFakeTimers()
      const toastSpy = vi.spyOn(toast, "showToast")
      useStore.setState({ preferredEditorMode: "raw" })
      useStore.getState().openAnalyzedDocument("/vault/risky.md", "A note[^one].", "disk")
      render(<MarkdownCompatibilityBanner />)

      expect(useStore.getState().requestEditorMode("block")).toBe("blocked")
      act(() => notifyBlockViewBlocked())

      const banner = screen.getByRole("status")
      expect(banner).toHaveAttribute("data-nudged", "true")
      expect(banner).toHaveTextContent(/Block view is off for this note/)
      expect(screen.getByRole("button", { name: "Edit in block mode anyway" })).toHaveFocus()
      expect(toastSpy).not.toHaveBeenCalled()

      act(() => vi.advanceTimersByTime(BLOCKED_NUDGE_MS))
      expect(screen.getByRole("status")).not.toHaveAttribute("data-nudged")
    })

    it("falls back to a toast when no banner is mounted", () => {
      const toastSpy = vi.spyOn(toast, "showToast").mockReturnValue(0)
      notifyBlockViewBlocked()
      expect(toastSpy).toHaveBeenCalledWith(expect.stringMatching(/Block view is off/))
    })
  })
})
