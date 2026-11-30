// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../../../lib/store"
import { useResolvedTheme } from "../useTheme"

function mockMedia(initial: boolean) {
  let matches = initial
  const listeners = new Set<() => void>()
  vi.stubGlobal("matchMedia", () => ({
    get matches() { return matches },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  }))
  return (v: boolean) => { matches = v; listeners.forEach((l) => l()) }
}

afterEach(() => vi.unstubAllGlobals())

describe("useResolvedTheme", () => {
  it("follows OS changes when theme is 'system'", () => {
    const set = mockMedia(false)
    useStore.setState((s) => ({ settings: { ...s.settings, theme: "system" } }))
    const { result } = renderHook(() => useResolvedTheme())
    expect(result.current).toBe("light")
    act(() => set(true))
    expect(result.current).toBe("dark")
  })
  it("ignores OS changes for an explicit theme", () => {
    const set = mockMedia(false)
    useStore.setState((s) => ({ settings: { ...s.settings, theme: "light" } }))
    const { result } = renderHook(() => useResolvedTheme())
    act(() => set(true))
    expect(result.current).toBe("light")
  })
})
