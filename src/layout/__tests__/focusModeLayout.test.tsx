// @vitest-environment jsdom
import { act, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LayoutShell } from "../LayoutShell"
import { useStore } from "../../lib/store"
import { setPanelStateGlobally } from "../layoutControl"
import { LAYOUT_PANELS_KEY, loadLayoutEntry } from "../panelStorage"

// Focus Mode across a breakpoint change: the pre-focus snapshot is kept per
// layout family so restoring never writes overlay states into the docked
// layout (or vice versa).

let resize: ((w: number) => void) | null = null

beforeEach(() => {
  localStorage.clear()
  useStore.setState({ focusMode: false })
  vi.stubGlobal(
    "matchMedia",
    () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  )
  vi.stubGlobal(
    "ResizeObserver",
    class {
      cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe() {
        resize = (w) => this.cb([{ contentRect: { width: w } } as ResizeObserverEntry], this as unknown as ResizeObserver)
      }
      disconnect() {}
    },
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  resize = null
  useStore.setState({ focusMode: false })
})

function shell() {
  const r = render(
    <LayoutShell left={<button>tree</button>} leftRail={<button>lr</button>} right={<button>ai</button>} rightRail={<button>rr</button>}>
      <div>editor</div>
    </LayoutShell>,
  )
  const state = (side: "left" | "right") =>
    r.container.querySelector(`.layout-panel[data-side="${side}"]`)!.getAttribute("data-state")
  const mode = () => r.container.querySelector(".layout-shell")!.getAttribute("data-mode")
  return { ...r, state, mode }
}

function setWidth(w: number) {
  act(() => resize!(w))
}

function setFocus(v: boolean) {
  act(() => useStore.getState().setFocusMode(v))
}

describe("Focus Mode snapshot per layout family", () => {
  it("enter in overlay with a drawer open, widen to docked, exit: docked panels come back as they were", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1300 })
    const s = shell()
    expect(s.mode()).toBe("docked-wide")
    // User's docked layout: both panels open (the default).
    expect([s.state("left"), s.state("right")]).toEqual(["open", "open"])

    setWidth(800)
    expect(s.mode()).toBe("overlay")
    act(() => setPanelStateGlobally("left", "open"))
    expect([s.state("left"), s.state("right")]).toEqual(["open", "closed"])

    setFocus(true)
    expect([s.state("left"), s.state("right")]).toEqual(["closed", "closed"])

    setWidth(1300)
    expect(s.mode()).toBe("docked-wide")
    // Still focused after the breakpoint change: nothing pops back open.
    expect([s.state("left"), s.state("right")]).toEqual(["rail", "rail"])

    setFocus(false)
    expect([s.state("left"), s.state("right")]).toEqual(["open", "open"])
    const saved = loadLayoutEntry(LAYOUT_PANELS_KEY) as { docked: unknown; overlay: unknown }
    expect(saved.docked).toEqual({ left: "open", right: "open" })
    expect(saved.overlay).toEqual({ left: "open", right: "closed" })

    // And the overlay family's own pre-focus state is intact too.
    setWidth(800)
    expect([s.state("left"), s.state("right")]).toEqual(["open", "closed"])
  })

  it("enter and exit within one family still restores exactly", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1300 })
    const s = shell()
    act(() => setPanelStateGlobally("right", "rail"))
    setFocus(true)
    expect([s.state("left"), s.state("right")]).toEqual(["rail", "rail"])
    setFocus(false)
    expect([s.state("left"), s.state("right")]).toEqual(["open", "rail"])
  })

  it("explicitly opening a panel while focused ends focus mode and keeps the user's choice", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1300 })
    const s = shell()
    setFocus(true)
    act(() => setPanelStateGlobally("right", "open"))
    expect(useStore.getState().focusMode).toBe(false)
    // The stale snapshot doesn't override the choice: left stays hidden, right
    // is what the user just opened.
    expect([s.state("left"), s.state("right")]).toEqual(["rail", "open"])
    // The other family got its pre-focus states back (overlay default closed/closed).
    const saved = loadLayoutEntry(LAYOUT_PANELS_KEY) as { overlay: unknown }
    expect(saved.overlay).toEqual({ left: "closed", right: "closed" })
  })
})
