// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DndModals } from "../DndModals"
import { usePromptStore } from "../dndPrompts"

afterEach(() => act(() => usePromptStore.getState().setConfirm(null)))

function openConfirm() {
  const resolve = vi.fn()
  render(<DndModals />)
  act(() =>
    usePromptStore.getState().setConfirm({
      title: "Move?", message: "m", confirmLabel: "Move", cancelLabel: "Cancel", resolve,
    }),
  )
  return resolve
}

describe("ConfirmModal", () => {
  it("is a labelled modal dialog", () => {
    openConfirm()
    const d = screen.getByRole("dialog")
    expect(d.getAttribute("aria-modal")).toBe("true")
    expect(document.getElementById(d.getAttribute("aria-labelledby")!)?.textContent).toBe("Move?")
  })

  it("Enter elsewhere confirms", () => {
    const resolve = openConfirm()
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(document.body, { key: "Enter" })
    expect(resolve).toHaveBeenCalledWith(true)
  })

  it("Enter with Cancel focused does not confirm via the global handler", () => {
    const resolve = openConfirm()
    const cancel = screen.getByText("Cancel")
    cancel.focus()
    const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    cancel.dispatchEvent(ev)
    expect(resolve).not.toHaveBeenCalled()
    expect(ev.defaultPrevented).toBe(false) // native button activation proceeds
    fireEvent.click(cancel)
    expect(resolve).toHaveBeenCalledWith(false)
  })
})
