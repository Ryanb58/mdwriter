// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Toasts } from "../Toasts"
import { MAX_TOASTS, clearToasts, showToast } from "../../lib/toast"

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
    const src = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8")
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
