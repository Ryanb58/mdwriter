// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { ShortcutsModal, glyph } from "../ShortcutsModal"

describe("ShortcutsModal", () => {
  it("glyph is platform aware", () => {
    expect(glyph("⌘", true)).toBe("⌘")
    expect(glyph("⌘", false)).toBe("Ctrl")
    expect(glyph("⇧", false)).toBe("Shift")
    expect(glyph("P", false)).toBe("P")
  })

  it("opens as a labelled modal dialog, closes on Esc and restores focus", async () => {
    render(<><button>opener</button><ShortcutsModal /></>)
    screen.getByText("opener").focus()
    await act(async () => {
      fireEvent.keyDown(document, { key: "/", ctrlKey: true })
    })
    const dlg = screen.getByRole("dialog")
    expect(dlg.getAttribute("aria-modal")).toBe("true")
    expect(dlg.getAttribute("aria-labelledby")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Close" }).getAttribute("type")).toBe("button")
    expect(screen.getByText("Save now").closest("section")).toHaveTextContent("Editor")
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" })
    })
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(screen.getByText("opener"))
  })

  it("backdrop closes only when the mousedown starts on the backdrop", async () => {
    render(<ShortcutsModal />)
    await act(async () => {
      fireEvent.keyDown(document, { key: "/", ctrlKey: true })
    })
    fireEvent.mouseDown(screen.getByRole("dialog"))
    expect(screen.queryByRole("dialog")).not.toBeNull()
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!)
    expect(screen.queryByRole("dialog")).toBeNull()
  })
})
