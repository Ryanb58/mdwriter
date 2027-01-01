// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { useRef, useState, type ReactNode } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { hasBlockingDialog, useFocusTrap } from "../useFocusTrap"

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

describe("hasBlockingDialog", () => {
  it("blocks palette shortcuts when a save conflict appears later in DOM order", () => {
    render(
      <>
        <div role="dialog" aria-modal="true" aria-label="Palette" />
        <div role="alertdialog" aria-modal="true" aria-label="Save conflict" />
      </>,
    )
    expect(hasBlockingDialog(screen.getByRole("dialog"))).toBe(true)
    expect(hasBlockingDialog(screen.getByRole("alertdialog"))).toBe(true)
  })

  it("allows a lone dialog's own shortcuts but blocks workspace shortcuts", () => {
    render(<div role="dialog" aria-modal="true" />)
    expect(hasBlockingDialog(screen.getByRole("dialog"))).toBe(false)
    expect(hasBlockingDialog()).toBe(true)
  })

  it("allows workspace shortcuts over a responsive drawer", () => {
    render(<div role="dialog" aria-modal="true" className="layout-panel" />)
    expect(hasBlockingDialog()).toBe(false)
  })
})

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

  it("excludes disabled, tabindex=-1 and [inert] subtrees from the Tab order", async () => {
    vi.useFakeTimers()
    function H() {
      const ref = useRef<HTMLDivElement>(null)
      useFocusTrap(ref, true)
      return (
        <div ref={ref}>
          <button disabled>dis</button>
          <button tabIndex={-1}>neg</button>
          <button>a</button>
          <button>b</button>
          <div inert>
            <button>inert-btn</button>
          </div>
        </div>
      )
    }
    render(<H />)
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    expect(document.activeElement?.textContent).toBe("a")
    screen.getByText("b").focus()
    fireEvent.keyDown(document.activeElement!, { key: "Tab" })
    expect(document.activeElement?.textContent).toBe("a")
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true })
    expect(document.activeElement?.textContent).toBe("b")
  })
})

describe("useFocusTrap stacking", () => {
  function Trap({ name, onEscape, children }: { name: string; onEscape?: () => void; children?: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null)
    useFocusTrap(ref, true, onEscape)
    return (
      <div ref={ref} data-testid={name}>
        <button>{name}1</button>
        <button>{name}2</button>
        {children}
      </div>
    )
  }

  it("sibling: a newer trap owns Tab; the older one doesn't steal focus; Escape closes one layer", async () => {
    vi.useFakeTimers()
    const escA = vi.fn()
    function H() {
      const [b, setB] = useState(false)
      return (
        <>
          <Trap name="a" onEscape={escA} />
          <button onClick={() => setB(true)}>openB</button>
          {b && <Trap name="b" onEscape={() => setB(false)} />}
        </>
      )
    }
    render(<H />)
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    const openB = screen.getByText("openB")
    openB.focus()
    await act(async () => {
      fireEvent.click(openB)
    })
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    expect(document.activeElement?.textContent).toBe("b1")
    // (jsdom has no native Tab movement; the trap only acts at the edges.)
    // Before the fix the older trap A saw focus "outside" itself and pulled it in.
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true })
    expect(document.activeElement?.textContent).toBe("b2")
    fireEvent.keyDown(document.activeElement!, { key: "Tab" })
    expect(document.activeElement?.textContent).toBe("b1")

    // One Escape: only B closes, focus returns to its opener (LIFO).
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    })
    expect(screen.queryByTestId("b")).toBeNull()
    expect(escA).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(openB)

    // A is top again: Tab from outside re-enters A.
    fireEvent.keyDown(document.activeElement!, { key: "Tab" })
    expect(document.activeElement?.textContent).toBe("a1")
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    expect(escA).toHaveBeenCalledTimes(1)
  })

  it("nested (modal inside an overlay drawer): Tab stays in the inner trap, Escape closes only it", async () => {
    vi.useFakeTimers()
    const outerEsc = vi.fn()
    function Outer() {
      const [modal, setModal] = useState(false)
      return (
        <Trap name="o" onEscape={outerEsc}>
          <button onClick={() => setModal(true)}>open-inner</button>
          {modal && <Trap name="i" onEscape={() => setModal(false)} />}
        </Trap>
      )
    }
    render(<Outer />)
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    const opener = screen.getByText("open-inner")
    opener.focus()
    await act(async () => {
      fireEvent.click(opener)
    })
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    expect(document.activeElement?.textContent).toBe("i1")
    screen.getByText("i2").focus()
    fireEvent.keyDown(document.activeElement!, { key: "Tab" })
    expect(document.activeElement?.textContent).toBe("i1")
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    })
    expect(outerEsc).not.toHaveBeenCalled()
    expect(screen.queryByTestId("i")).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it("a top trap without onEscape shields the layers below from Escape", async () => {
    vi.useFakeTimers()
    const escA = vi.fn()
    render(
      <>
        <Trap name="a" onEscape={escA} />
        <Trap name="b" />
      </>,
    )
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    fireEvent.keyDown(document, { key: "Escape" })
    expect(escA).not.toHaveBeenCalled()
  })

  it("a lower trap deactivating under the top one leaves focus in the top trap", async () => {
    vi.useFakeTimers()
    function H() {
      const [a, setA] = useState(true)
      return (
        <>
          <button onClick={() => setA(false)}>closeA</button>
          {a && <Trap name="a" />}
          <Trap name="b" />
        </>
      )
    }
    render(<H />)
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    const b2 = screen.getByText("b2")
    b2.focus()
    await act(async () => {
      fireEvent.click(screen.getByText("closeA"))
    })
    expect(document.activeElement).toBe(b2)
    fireEvent.keyDown(document.activeElement!, { key: "Tab" })
    expect(document.activeElement?.textContent).toBe("b1")
  })

  it("top trap closing with a removed opener moves focus into the trap below, not <body>", async () => {
    vi.useFakeTimers()
    function H() {
      const [b, setB] = useState(false)
      return (
        <Trap name="a">
          {!b && <button onClick={() => setB(true)}>ephemeral-opener</button>}
          {b && <Trap name="b" onEscape={() => setB(false)} />}
        </Trap>
      )
    }
    render(<H />)
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    const opener = screen.getByText("ephemeral-opener")
    opener.focus()
    await act(async () => {
      fireEvent.click(opener)
    })
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    expect(document.activeElement?.textContent).toBe("b1")
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    })
    expect(screen.getByTestId("a").contains(document.activeElement)).toBe(true)
  })

  // A11Y-F1: an inner control that handled Escape itself (property edit,
  // slash popover, FindBar, context menu) must not also close the drawer.
  it("Escape already handled (defaultPrevented) inside the layer doesn't close it; plain Escape still does", async () => {
    vi.useFakeTimers()
    const esc = vi.fn()
    const innerEsc = vi.fn()
    render(
      <Trap name="d" onEscape={esc}>
        <input
          aria-label="inner-edit"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault()
              innerEsc()
            }
          }}
        />
      </Trap>,
    )
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    const inner = screen.getByLabelText("inner-edit")
    inner.focus()
    fireEvent.keyDown(inner, { key: "Escape" })
    expect(innerEsc).toHaveBeenCalledTimes(1)
    expect(esc).not.toHaveBeenCalled()

    // A native (non-React) handler that preventDefaults is respected too.
    const btn = screen.getByText("d2")
    const native = (e: KeyboardEvent) => e.preventDefault()
    btn.addEventListener("keydown", native)
    btn.focus()
    fireEvent.keyDown(btn, { key: "Escape" })
    expect(esc).not.toHaveBeenCalled()
    btn.removeEventListener("keydown", native)

    fireEvent.keyDown(btn, { key: "Escape" })
    expect(esc).toHaveBeenCalledTimes(1)
    screen.getByText("d1").focus()
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    document.activeElement!.dispatchEvent(ev)
    expect(esc).toHaveBeenCalledTimes(2)
    expect(ev.defaultPrevented).toBe(true)
  })

  it("a layer whose root left the DOM without unmounting no longer swallows Escape", async () => {
    vi.useFakeTimers()
    const escA = vi.fn()
    const escB = vi.fn()
    render(
      <>
        <Trap name="a" onEscape={escA} />
        <div data-testid="b-host">
          <Trap name="b" onEscape={escB} />
        </div>
      </>,
    )
    await act(async () => {
      vi.advanceTimersByTime(5)
    })
    const bHost = screen.getByTestId("b-host")
    const parent = bHost.parentNode!
    bHost.remove()
    try {
      screen.getByText("a1").focus()
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      expect(escB).not.toHaveBeenCalled()
      expect(escA).toHaveBeenCalledTimes(1)
    } finally {
      // Put it back so React's unmount can remove it.
      parent.appendChild(bHost)
    }
  })
})
