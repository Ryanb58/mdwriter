// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { render } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"
import { SidePanel } from "../SidePanel"
import { usePanelStates } from "../usePanelStates"
import type { PanelState } from "../constants"

function panel(state: PanelState) {
  const { container } = render(
    <SidePanel id="p" side="left" state={state} mode="docked-wide" ariaLabel="P" onRequestClose={() => {}} rail={<button>r</button>}>
      <button>c</button>
    </SidePanel>,
  )
  return {
    content: container.querySelector(".layout-panel-content") as HTMLElement,
    rail: container.querySelector(".layout-panel-rail") as HTMLElement,
  }
}

describe("SidePanel inert", () => {
  it("open: content live, rail inert", () => {
    const { content, rail } = panel("open")
    expect(content.hasAttribute("inert")).toBe(false)
    expect(content.getAttribute("aria-hidden")).toBeNull()
    expect(rail.hasAttribute("inert")).toBe(true)
    expect(rail.getAttribute("aria-hidden")).toBe("true")
  })
  it("rail: rail live, content inert", () => {
    const { content, rail } = panel("rail")
    expect(rail.hasAttribute("inert")).toBe(false)
    expect(content.hasAttribute("inert")).toBe(true)
    expect(content.getAttribute("aria-hidden")).toBe("true")
  })
  it("closed: both inert", () => {
    const { content, rail } = panel("closed")
    expect(content.hasAttribute("inert")).toBe(true)
    expect(rail.hasAttribute("inert")).toBe(true)
  })
})

describe("usePanelStates normalization", () => {
  beforeEach(() => localStorage.clear())
  it("never yields 'closed' in a docked family or 'rail' in overlay", () => {
    const { result } = renderHook(({ m }) => usePanelStates(m), {
      initialProps: { m: "docked-wide" as "docked-wide" | "overlay" },
    })
    act(() => result.current.setPanelState("left", "closed"))
    expect(result.current.leftState).toBe("rail")
  })
  it("overlay: 'rail' is stored as 'closed'", () => {
    const { result } = renderHook(() => usePanelStates("overlay"))
    act(() => result.current.setPanelState("left", "open"))
    act(() => result.current.setPanelState("left", "rail"))
    expect(result.current.leftState).toBe("closed")
  })
  it("explicit open notifies the caller", () => {
    const seen: string[] = []
    const { result } = renderHook(() => usePanelStates("docked-wide", (s) => seen.push(s)))
    act(() => result.current.setPanelState("right", "rail"))
    act(() => result.current.setPanelState("right", "open"))
    expect(seen).toEqual(["right"])
  })
})
