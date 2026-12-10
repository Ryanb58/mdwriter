// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useStore } from "../../../lib/store"
import { useEditorPreload, type EditorPreloaders } from "../useEditorPreload"

/**
 * 2.3: the heavy editor chunk must not load on mount with no vault, must wait
 * for startup restore + idle, and must follow the preferred editor mode.
 */
describe("useEditorPreload", () => {
  let preloaders: EditorPreloaders
  const initial = useStore.getState()

  beforeEach(() => {
    vi.useFakeTimers()
    // Exercise the setTimeout fallback path deterministically (jsdom has no
    // requestIdleCallback; WKWebView doesn't either).
    vi.stubGlobal("requestIdleCallback", undefined)
    preloaders = {
      block: vi.fn(() => Promise.resolve()),
      raw: vi.fn(() => Promise.resolve()),
    }
    useStore.setState({ rootPath: null, startupRestoring: true, preferredEditorMode: "block" })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    useStore.setState({
      rootPath: initial.rootPath,
      startupRestoring: initial.startupRestoring,
      preferredEditorMode: initial.preferredEditorMode,
    })
  })

  it("loads nothing while startup restore is pending or no vault is open", () => {
    renderHook(() => useEditorPreload(preloaders))
    act(() => void vi.advanceTimersByTime(5000))
    expect(preloaders.block).not.toHaveBeenCalled()

    act(() => useStore.setState({ startupRestoring: false }))
    act(() => void vi.advanceTimersByTime(5000))
    expect(preloaders.block).not.toHaveBeenCalled()
    expect(preloaders.raw).not.toHaveBeenCalled()
  })

  it("preloads ProsemarkEditor once a vault is restored, after an idle delay", () => {
    renderHook(() => useEditorPreload(preloaders))
    act(() => useStore.setState({ rootPath: "/vault", startupRestoring: false }))
    expect(preloaders.block).not.toHaveBeenCalled() // not synchronously
    act(() => void vi.advanceTimersByTime(250))
    expect(preloaders.block).toHaveBeenCalledTimes(1)
    expect(preloaders.raw).not.toHaveBeenCalled()
  })

  it("preloads RawEditor instead when the preferred mode is raw", () => {
    useStore.setState({ preferredEditorMode: "raw" })
    renderHook(() => useEditorPreload(preloaders))
    act(() => useStore.setState({ rootPath: "/vault", startupRestoring: false }))
    act(() => void vi.advanceTimersByTime(250))
    expect(preloaders.raw).toHaveBeenCalledTimes(1)
    expect(preloaders.block).not.toHaveBeenCalled()
  })

  it("cancels a pending preload if the vault closes before idle", () => {
    renderHook(() => useEditorPreload(preloaders))
    act(() => useStore.setState({ rootPath: "/vault", startupRestoring: false }))
    act(() => useStore.setState({ rootPath: null }))
    act(() => void vi.advanceTimersByTime(5000))
    expect(preloaders.block).not.toHaveBeenCalled()
  })

  it("uses requestIdleCallback when available", () => {
    const ric = vi.fn((cb: () => void) => {
      cb()
      return 1
    })
    vi.stubGlobal("requestIdleCallback", ric)
    vi.stubGlobal("cancelIdleCallback", vi.fn())
    useStore.setState({ rootPath: "/vault", startupRestoring: false })
    renderHook(() => useEditorPreload(preloaders))
    expect(ric).toHaveBeenCalledWith(expect.any(Function), { timeout: 2000 })
    expect(preloaders.block).toHaveBeenCalledTimes(1)
  })
})
