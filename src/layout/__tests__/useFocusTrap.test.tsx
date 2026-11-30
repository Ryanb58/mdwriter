// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { useRef, useState } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { useFocusTrap } from "../useFocusTrap"

beforeAll(() => {
  // jsdom has no layout, so offsetParent is always null; the hook filters on it.
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return this.parentNode
    },
  })
})
afterEach(() => vi.useRealTimers())

function Host({ onEscape, buttons = 2 }: { onEscape?: () => void; buttons?: number }) {
  const [active, setActive] = useState(false)
  const [, setTick] = useState(0)
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, active, onEscape)
  return (
    <div>
      <button onClick={() => setActive((a) => !a)}>toggle</button>
      <button onClick={() => setTick((t) => t + 1)}>rerender</button>
      <input aria-label="outside" />
      {active && (
        <div ref={ref} data-testid="root">
          {Array.from({ length: buttons }, (_, i) => (
            <button key={i}>b{i}</button>
          ))}
        </div>
      )}
    </div>
  )
}

// The trap reads ref.current at effect time, so keep it mounted-by-ref: Host
// renders root only when active, and active flips in the same commit.
async function open() {
  vi.useFakeTimers()
  const r = render(<Host onEscape={() => {}} />)
  const toggle = screen.getByText("toggle")
  toggle.focus()
  await act(async () => {
    fireEvent.click(toggle)
  })
  await act(async () => {
    vi.advanceTimersByTime(5)
  })
  return { toggle, ...r }
}

describe("useFocusTrap", () => {
  it("moves focus in, and restores it to the opener on close", async () => {
    const { toggle } = await open()
    expect(document.activeElement).toBe(screen.getByText("b0"))
    await act(async () => {
      fireEvent.click(screen.getByText("toggle"))
    })
    expect(document.activeElement).toBe(toggle)
  })

  it("a host re-render (new inline onEscape) while focus is inside does not move or restore focus", async () => {
    const r = await open()
    const b1 = screen.getByText("b1")
    b1.focus()
    r.rerender(<Host onEscape={() => {}} />)
    await act(async () => {
      fireEvent.click(screen.getByText("rerender"))
      vi.advanceTimersByTime(50)
    })
    expect(document.activeElement).toBe(b1)
  })

  it("Tab from outside the root re-enters it; Shift+Tab enters at the end", async () => {
    await open()
    screen.getByLabelText("outside").focus()
    fireEvent.keyDown(document, { key: "Tab" })
    expect(document.activeElement).toBe(screen.getByText("b0"))
    screen.getByLabelText("outside").focus()
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true })
    expect(document.activeElement).toBe(screen.getByText("b1"))
  })

  it("wraps at the ends", async () => {
    await open()
    screen.getByText("b1").focus()
    fireEvent.keyDown(document, { key: "Tab" })
    expect(document.activeElement).toBe(screen.getByText("b0"))
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true })
    expect(document.activeElement).toBe(screen.getByText("b1"))
  })

  it("keeps focus on a single focusable", async () => {
    vi.useFakeTimers()
    render(<Host buttons={1} />)
    const toggle = screen.getByText("toggle")
    toggle.focus()
    await act(async () => {
      fireEvent.click(toggle)
    })
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    const only = screen.getByText("b0")
    expect(document.activeElement).toBe(only)
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    document.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(only)
  })

  it("includes contenteditable elements as focusable", async () => {
    vi.useFakeTimers()
    function CE() {
      const ref = useRef<HTMLDivElement>(null)
      useFocusTrap(ref, true)
      return (
        <div ref={ref}>
          <div contentEditable suppressContentEditableWarning data-testid="ce" tabIndex={0} />
        </div>
      )
    }
    render(<CE />)
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    expect(document.activeElement).toBe(screen.getByTestId("ce"))
  })

  it("Escape calls the latest onEscape", async () => {
    vi.useFakeTimers()
    const first = vi.fn()
    const second = vi.fn()
    function H({ cb }: { cb: () => void }) {
      const ref = useRef<HTMLDivElement>(null)
      useFocusTrap(ref, true, cb)
      return <div ref={ref}><button>x</button></div>
    }
    const r = render(<H cb={first} />)
    r.rerender(<H cb={second} />)
    fireEvent.keyDown(document, { key: "Escape" })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })
})
