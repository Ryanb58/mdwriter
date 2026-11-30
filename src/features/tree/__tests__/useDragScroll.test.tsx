// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@testing-library/react"
import type { DragEvent as ReactDragEvent } from "react"
import { useDragScroll } from "../useDragScroll"
import { useDndStore } from "../dndStore"

let frames: Map<number, FrameRequestCallback>
let nextId = 1
let cancelSpy: ReturnType<typeof vi.fn>

function runFrame() {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, cb] of pending) cb(0)
}

let api: ReturnType<typeof useDragScroll>
function Harness() {
  api = useDragScroll()
  return <div ref={api.ref} data-testid="c" />
}

function overBottomEdge() {
  const el = api.ref.current!
  el.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100, x: 0, y: 0, toJSON() {} })
  api.onDragOver({ clientY: 99 } as unknown as ReactDragEvent)
}

describe("useDragScroll", () => {
  beforeEach(() => {
    frames = new Map()
    nextId = 1
    cancelSpy = vi.fn((id: number) => { frames.delete(id) })
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++
      frames.set(id, cb)
      return id
    })
    vi.stubGlobal("cancelAnimationFrame", cancelSpy)
    useDndStore.getState().end()
  })
  afterEach(() => { vi.unstubAllGlobals(); useDndStore.getState().end() })

  it("scrolls while the pointer is in the edge zone", () => {
    render(<Harness />)
    act(() => useDndStore.getState().beginExternalDrag())
    overBottomEdge()
    runFrame()
    expect(api.ref.current!.scrollTop).toBeGreaterThan(0)
    expect(frames.size).toBe(1)
  })

  it("stops when an external drag leaves the window", () => {
    render(<Harness />)
    act(() => useDndStore.getState().beginExternalDrag())
    overBottomEdge()
    expect(frames.size).toBe(1)

    const leave = new Event("dragleave") as Event & { relatedTarget: EventTarget | null }
    leave.relatedTarget = null
    window.dispatchEvent(leave)

    expect(cancelSpy).toHaveBeenCalled()
    expect(frames.size).toBe(0)
  })

  it("stops when the pointer leaves the container but not for child moves", () => {
    render(<Harness />)
    act(() => useDndStore.getState().beginExternalDrag())
    overBottomEdge()
    const child = document.createElement("span")
    api.ref.current!.appendChild(child)
    api.onDragLeave({ relatedTarget: child } as unknown as ReactDragEvent)
    expect(frames.size).toBe(1)
    api.onDragLeave({ relatedTarget: document.body } as unknown as ReactDragEvent)
    expect(frames.size).toBe(0)
  })

  it("cancels the pending frame on unmount", () => {
    const { unmount } = render(<Harness />)
    act(() => useDndStore.getState().beginExternalDrag())
    overBottomEdge()
    expect(frames.size).toBe(1)
    unmount()
    expect(frames.size).toBe(0)
  })

  it("stops when the drag ends in the store", () => {
    render(<Harness />)
    act(() => useDndStore.getState().beginExternalDrag())
    overBottomEdge()
    act(() => useDndStore.getState().end())
    expect(frames.size).toBe(0)
  })
})
