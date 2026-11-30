// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ResizeHandle } from "../ResizeHandle"

function setup(side: "left" | "right" = "left") {
  const setWidth = vi.fn()
  const onResizeStart = vi.fn()
  const onResizeEnd = vi.fn()
  const utils = render(
    <div className="layout-shell" data-testid="shell">
      <ResizeHandle
        side={side}
        startWidth={300}
        setWidth={setWidth}
        min={240}
        max={600}
        onResizeStart={onResizeStart}
        onResizeEnd={onResizeEnd}
      />
    </div>,
  )
  return { ...utils, setWidth, onResizeStart, onResizeEnd, handle: screen.getByRole("separator") }
}

// jsdom's PointerEvent support varies; a MouseEvent with a pointer* type is
// what React's pointer plugin consumes (clientX/button are all we read).
function pointer(el: Element, type: string, init: MouseEventInit = {}) {
  fireEvent(el, new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }))
}

describe("ResizeHandle", () => {
  beforeEach(() => {
    document.body.style.cursor = ""
    document.body.style.userSelect = ""
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("100 pointermoves write the CSS variable only: no setWidth and no localStorage until pointerup", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem")
    const { handle, setWidth, onResizeStart } = setup("left")
    const shell = screen.getByTestId("shell")

    pointer(handle, "pointerdown", { clientX: 100 })
    expect(onResizeStart).toHaveBeenCalledTimes(1)
    expect(document.body.style.cursor).toBe("col-resize")

    for (let i = 1; i <= 100; i++) pointer(handle, "pointermove", { clientX: 100 + i })

    expect(shell.style.getPropertyValue("--layout-left-panel")).toBe("400px")
    expect(shell.style.getPropertyValue("--layout-left-grid")).toBe("400px")
    expect(setWidth).not.toHaveBeenCalled()
    expect(setItem).not.toHaveBeenCalled()

    pointer(handle, "pointerup", { clientX: 200 })
    expect(setWidth).toHaveBeenCalledTimes(1)
    expect(setWidth).toHaveBeenCalledWith(400)
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
  })

  it("right-side handle grows when dragged left, and clamps to min/max", () => {
    const { handle, setWidth } = setup("right")
    pointer(handle, "pointerdown", { clientX: 500 })
    pointer(handle, "pointermove", { clientX: 0 }) // +500 → clamped to max
    pointer(handle, "pointerup")
    expect(setWidth).toHaveBeenLastCalledWith(600)
  })

  it("unmounting mid-drag restores body cursor/userSelect and removes the blur listener", () => {
    const remove = vi.spyOn(window, "removeEventListener")
    const { handle, unmount, onResizeEnd } = setup()
    pointer(handle, "pointerdown", { clientX: 10 })
    expect(document.body.style.userSelect).toBe("none")

    unmount()

    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
    expect(remove).toHaveBeenCalledWith("blur", expect.any(Function))
    expect(onResizeEnd).toHaveBeenCalledTimes(1)
  })

  it("window blur ends the drag", () => {
    const { handle, setWidth, onResizeEnd } = setup()
    pointer(handle, "pointerdown", { clientX: 10 })
    pointer(handle, "pointermove", { clientX: 30 })
    act(() => {
      window.dispatchEvent(new Event("blur"))
    })
    expect(setWidth).toHaveBeenCalledWith(320)
    expect(onResizeEnd).toHaveBeenCalledTimes(1)
    expect(document.body.style.cursor).toBe("")
  })

  it("is keyboard operable with separator value semantics", () => {
    const { handle, setWidth } = setup("left")
    expect(handle).toHaveAttribute("tabindex", "0")
    expect(handle).toHaveAttribute("aria-valuenow", "300")
    expect(handle).toHaveAttribute("aria-valuemin", "240")
    expect(handle).toHaveAttribute("aria-valuemax", "600")

    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(setWidth).toHaveBeenLastCalledWith(316)
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true })
    expect(setWidth).toHaveBeenLastCalledWith(236 < 240 ? 240 : 236)
    fireEvent.keyDown(handle, { key: "End" })
    expect(setWidth).toHaveBeenLastCalledWith(600)
  })

  it("right handle: ArrowLeft grows", () => {
    const { handle, setWidth } = setup("right")
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(setWidth).toHaveBeenLastCalledWith(316)
  })
})
