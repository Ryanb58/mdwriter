// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const applyToOpenDoc = vi.fn()
const previewApply = vi.fn()
vi.mock("../applyToNote", () => ({
  applyToOpenDoc: (...a: unknown[]) => applyToOpenDoc(...a),
  previewApply: (...a: unknown[]) => previewApply(...a),
}))

import { DiffModal } from "../DiffModal"
import { clearToasts, subscribeToasts, type Toast } from "../../../lib/toast"

const op = { kind: "replace" } as never

describe("DiffModal", () => {
  beforeEach(() => {
    applyToOpenDoc.mockReset()
    previewApply.mockReset()
    clearToasts()
  })

  it("is a labelled modal dialog", () => {
    previewApply.mockReturnValue({ before: "a", after: "b" })
    render(<DiffModal op={op} label="Replace selection" onClose={() => {}} />)
    const d = screen.getByRole("dialog")
    expect(d.getAttribute("aria-modal")).toBe("true")
    expect(document.getElementById(d.getAttribute("aria-labelledby")!)?.textContent).toBe("Replace selection")
  })

  it("disables Apply when there are no changes", () => {
    previewApply.mockReturnValue({ before: "a\nb", after: "a\nb" })
    render(<DiffModal op={op} label="x" onClose={() => {}} />)
    expect((screen.getByText("Apply").closest("button") as HTMLButtonElement).disabled).toBe(true)
  })

  it("shows an error toast when apply fails", () => {
    previewApply.mockReturnValue({ before: "a", after: "b" })
    applyToOpenDoc.mockReturnValue({ ok: false, reason: "nope" })
    let toasts: Toast[] = []
    const unsub = subscribeToasts((t) => (toasts = t))
    const onClose = vi.fn()
    render(<DiffModal op={op} label="x" onClose={onClose} />)
    act(() => {
      fireEvent.click(screen.getByText("Apply"))
    })
    expect(toasts.some((t) => t.kind === "error" && t.message.includes("nope"))).toBe(true)
    expect(onClose).toHaveBeenCalled()
    unsub()
  })
})
