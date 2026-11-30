// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { flashHighlight } from "../flashHighlight"

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left, top, width, height, right: left + width, bottom: top + height, x: left, y: top,
    toJSON: () => ({}),
  } as DOMRect
}

afterEach(() => {
  document.body.innerHTML = ""
  vi.restoreAllMocks()
})

describe("flashHighlight (5.3-h)", () => {
  it("anchors the overlay inside the positioned scroll container, in content coordinates", () => {
    const scroller = document.createElement("div")
    scroller.style.overflowY = "auto"
    scroller.style.position = "relative"
    const line = document.createElement("div")
    scroller.appendChild(line)
    document.body.appendChild(scroller)
    scroller.scrollTop = 300
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(100, 50, 600, 400))
    vi.spyOn(line, "getBoundingClientRect").mockReturnValue(rect(120, 90, 500, 20))

    flashHighlight(line)

    const overlay = scroller.querySelector<HTMLElement>(".search-flash-overlay")
    expect(overlay).not.toBeNull()
    expect(document.body.querySelector(":scope > .search-flash-overlay")).toBeNull()
    // (120 - 100) - 2 and (90 - 50 + 300 scroll) - 2
    expect(overlay?.style.left).toBe("18px")
    expect(overlay?.style.top).toBe("338px")
    expect(overlay?.style.width).toBe("504px")
    expect(overlay?.style.height).toBe("24px")
  })

  it("skips a static scroller (not a containing block) and falls back to <body>", () => {
    const scroller = document.createElement("div")
    scroller.style.overflow = "auto"
    const line = document.createElement("div")
    scroller.appendChild(line)
    document.body.appendChild(scroller)
    vi.spyOn(line, "getBoundingClientRect").mockReturnValue(rect(10, 20, 30, 40))

    flashHighlight(line)

    expect(scroller.querySelector(".search-flash-overlay")).toBeNull()
    const overlay = document.body.querySelector<HTMLElement>(":scope > .search-flash-overlay")
    expect(overlay?.style.left).toBe("8px")
    expect(overlay?.style.top).toBe("18px")
  })

  it("removes the overlay when its animation ends and ignores empty targets", () => {
    const line = document.createElement("div")
    document.body.appendChild(line)
    vi.spyOn(line, "getBoundingClientRect").mockReturnValue(rect(0, 0, 10, 10))
    flashHighlight(line)
    const overlay = document.querySelector(".search-flash-overlay")
    overlay?.dispatchEvent(new Event("animationend"))
    expect(document.querySelector(".search-flash-overlay")).toBeNull()

    flashHighlight(null)
    const empty = document.createElement("div")
    document.body.appendChild(empty)
    flashHighlight(empty) // jsdom rects are 0×0
    expect(document.querySelector(".search-flash-overlay")).toBeNull()
  })
})
