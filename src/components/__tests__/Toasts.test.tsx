// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Toasts } from "../Toasts"
import { MAX_TOASTS, clearToasts, showToast } from "../../lib/toast"

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  act(() => clearToasts())
  vi.useRealTimers()
})

describe("Toasts", () => {
  it("keeps the live region mounted when empty", () => {
    const { container } = render(<Toasts />)
    const region = container.querySelector('[aria-live="polite"]')
    expect(region).not.toBeNull()
    expect(region!.children).toHaveLength(0)
  })

  it("uses role=alert for errors and status for info", () => {
    render(<Toasts />)
    act(() => {
      showToast("boom", { kind: "error" })
      showToast("fyi")
    })
    expect(screen.getByRole("alert").textContent).toContain("boom")
    expect(screen.getByRole("status").textContent).toContain("fyi")
  })

  it("pauses auto-dismiss on hover and resumes on leave", () => {
    render(<Toasts />)
    act(() => {
      showToast("hold me", { duration: 1000 })
    })
    const card = screen.getByRole("status")
    act(() => {
      vi.advanceTimersByTime(600)
    })
    fireEvent.mouseEnter(card)
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(screen.queryByText("hold me")).not.toBeNull()
    fireEvent.mouseLeave(card)
    act(() => {
      vi.advanceTimersByTime(399)
    })
    expect(screen.queryByText("hold me")).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(2)
    })
    expect(screen.queryByText("hold me")).toBeNull()
  })

  it("manual dismiss clears the timer (no later no-op/ghost dismiss)", () => {
    render(<Toasts />)
    act(() => {
      showToast("bye", { duration: 1000 })
    })
    fireEvent.click(screen.getByLabelText("Dismiss"))
    expect(screen.queryByText("bye")).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("caps the visible stack", () => {
    render(<Toasts />)
    act(() => {
      for (let i = 0; i < MAX_TOASTS + 3; i++) showToast(`t${i}`)
    })
    expect(screen.getAllByRole("status")).toHaveLength(MAX_TOASTS)
    expect(screen.queryByText("t0")).toBeNull()
    expect(screen.queryByText(`t${MAX_TOASTS + 2}`)).not.toBeNull()
  })
})
