// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Toasts } from "../Toasts"
import { MAX_TOASTS, clearToasts, showToast } from "../../lib/toast"
import appSource from "../../App.tsx?raw"

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  act(() => clearToasts())
  vi.useRealTimers()
})

function cardsOf(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-toast-kind]"))
}

describe("Toasts", () => {
  it("keeps the live region mounted when empty", () => {
    const { container } = render(<Toasts />)
    const region = container.querySelector('[aria-live="polite"]')
    expect(region).not.toBeNull()
    expect(region!.children).toHaveLength(0)
  })

  // Previously cards were role=alert/status inside the aria-live container;
  // nested live regions can double-announce (RTC-4). The container is now the
  // only live region and errors are marked with a visually-hidden prefix.
  it("has exactly one live region; cards carry no nested live roles", () => {
    const { container } = render(<Toasts />)
    act(() => {
      showToast("boom", { kind: "error" })
      showToast("fyi")
    })
    expect(container.querySelectorAll('[aria-live], [role="alert"], [role="status"], [role="log"]')).toHaveLength(1)
    const cards = cardsOf(container)
    expect(cards).toHaveLength(2)
    expect(cards[0].textContent).toContain("Error: boom")
    expect(cards[1].textContent).toContain("fyi")
    expect(cards[1].textContent).not.toContain("Error:")
  })

  it("is mounted once in App, outside the vault/no-vault branches", () => {
    const src = appSource
    expect(src.match(/<Toasts \/>/g)).toHaveLength(1)
    expect(src).toMatch(/<AppBody \/>\s*<Toasts \/>/)
  })

  it("pauses auto-dismiss on hover and resumes on leave", () => {
    const { container } = render(<Toasts />)
    act(() => {
      showToast("hold me", { duration: 1000 })
    })
    const card = cardsOf(container)[0]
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

  it("renders an action button that dismisses the toast and invokes the action", () => {
    const onClick = vi.fn()
    render(<Toasts />)
    act(() => {
      showToast("renamed", { action: { label: "Undo", onClick } })
    })
    const button = screen.getByRole("button", { name: "Undo" })
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(screen.queryByText("renamed")).toBeNull()
  })

  it("logs a rejected action instead of leaving an unhandled rejection", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const boom = new Error("boom")
    try {
      render(<Toasts />)
      act(() => {
        showToast("x", { action: { label: "Undo", onClick: () => Promise.reject(boom) } })
      })
      fireEvent.click(screen.getByRole("button", { name: "Undo" }))
      await act(async () => {
        await Promise.resolve()
      })
      expect(consoleError).toHaveBeenCalledWith("toast action failed", boom)
    } finally {
      consoleError.mockRestore()
    }
  })

  it("stays paused while focus moves between buttons inside the same card", () => {
    const { container } = render(<Toasts />)
    act(() => {
      showToast("focus me", { duration: 1000, action: { label: "Undo", onClick: vi.fn() } })
    })
    expect(cardsOf(container)).toHaveLength(1)
    const action = screen.getByRole("button", { name: "Undo" })
    const dismiss = screen.getByLabelText("Dismiss")

    fireEvent.focus(action)
    // Tab from the action button to the dismiss button: focus never leaves the card.
    fireEvent.blur(action, { relatedTarget: dismiss })
    fireEvent.focus(dismiss)
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(screen.queryByText("focus me")).not.toBeNull()

    // Focus leaves the card: the timer resumes.
    fireEvent.blur(dismiss, { relatedTarget: null })
    act(() => {
      vi.advanceTimersByTime(1100)
    })
    expect(screen.queryByText("focus me")).toBeNull()
  })

  it("caps the visible stack", () => {
    const { container } = render(<Toasts />)
    act(() => {
      for (let i = 0; i < MAX_TOASTS + 3; i++) showToast(`t${i}`)
    })
    expect(cardsOf(container)).toHaveLength(MAX_TOASTS)
    expect(screen.queryByText("t0")).toBeNull()
    expect(screen.queryByText(`t${MAX_TOASTS + 2}`)).not.toBeNull()
  })
})
