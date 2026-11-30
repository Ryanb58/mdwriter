import { describe, expect, it } from "vitest"
import { placeWikilinkPopup } from "../RawWikilinkPopup"

const viewport = { width: 1000, height: 800 }

describe("placeWikilinkPopup (5.3-g)", () => {
  it("opens below the caret when there is room", () => {
    expect(placeWikilinkPopup({ left: 100, top: 100, bottom: 120 }, viewport)).toEqual({
      top: 124,
      left: 100,
      width: 320,
      maxHeight: 240,
    })
  })

  it("flips above the caret near the bottom edge, anchored by bottom", () => {
    const p = placeWikilinkPopup({ left: 100, top: 700, bottom: 720 }, viewport)
    expect(p.top).toBeUndefined()
    expect(p.bottom).toBe(800 - 696)
    expect(p.maxHeight).toBe(240)
  })

  it("shrinks to the larger side when neither side fits the full list", () => {
    const small = { width: 1000, height: 300 }
    const below = placeWikilinkPopup({ left: 0, top: 100, bottom: 120 }, small)
    expect(below.top).toBe(124)
    expect(below.maxHeight).toBe(300 - 8 - 124)
    const above = placeWikilinkPopup({ left: 0, top: 220, bottom: 240 }, small)
    expect(above.bottom).toBe(300 - 216)
    expect(above.maxHeight).toBe(216 - 8)
  })

  it("clamps horizontally into the viewport", () => {
    expect(placeWikilinkPopup({ left: 900, top: 10, bottom: 30 }, viewport).left).toBe(1000 - 8 - 320)
    expect(placeWikilinkPopup({ left: -40, top: 10, bottom: 30 }, viewport).left).toBe(8)
    const narrow = placeWikilinkPopup({ left: 50, top: 10, bottom: 30 }, { width: 200, height: 800 })
    expect(narrow.width).toBe(184)
    expect(narrow.left).toBe(8)
  })
})
