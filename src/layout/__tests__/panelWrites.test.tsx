// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { usePanelWidths } from "../usePanelWidths"
import { usePanelStates } from "../usePanelStates"
import { useLayoutMode } from "../useLayoutMode"

describe("layout persistence writes", () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  it("usePanelWidths: mount (even under StrictMode) writes nothing; a change writes once", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem")
    const { result } = renderHook(() => usePanelWidths(), { wrapper: StrictMode })
    expect(setItem).not.toHaveBeenCalled()

    act(() => result.current.setLeftWidth(400))
    expect(setItem).toHaveBeenCalledTimes(1)

    // Same value again: state unchanged → no write.
    act(() => result.current.setLeftWidth(400))
    expect(setItem).toHaveBeenCalledTimes(1)
  })

  it("usePanelStates: mount writes nothing; toggling writes", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem")
    const { result } = renderHook(() => usePanelStates("docked-wide"), { wrapper: StrictMode })
    expect(setItem).not.toHaveBeenCalled()
    act(() => result.current.togglePanel("left"))
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(result.current.leftState).toBe("rail")
  })

  it("useLayoutMode seeds width/mode from window.innerWidth on the very first render", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1300 })
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} })
    const seen: number[] = []
    renderHook(() => {
      const r = useLayoutMode()
      seen.push(r.width)
      return r
    })
    expect(seen[0]).toBe(1300)
    vi.unstubAllGlobals()
  })
})
