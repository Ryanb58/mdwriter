// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import { TreeContextMenu } from "../TreeContextMenu"

const groups = [[
  { label: "One", onClick: vi.fn() },
  { label: "Two", onClick: vi.fn() },
], [
  { label: "Three", onClick: vi.fn() },
]]

describe("TreeContextMenu", () => {
  it("portals to document.body, focuses the first item, uses type=button", () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    render(<TreeContextMenu x={5} y={5} groups={groups} onClose={() => {}} />, { container: host })
    const menu = screen.getByRole("menu")
    expect(menu.parentElement).toBe(document.body)
    expect(host.contains(menu)).toBe(false)
    const items = screen.getAllByRole("menuitem")
    expect(items.every((i) => i.getAttribute("type") === "button")).toBe(true)
    expect(document.activeElement).toBe(items[0])
  })

  it("arrow keys wrap through items; Escape closes", () => {
    const onClose = vi.fn()
    render(<TreeContextMenu x={0} y={0} groups={groups} onClose={onClose} />)
    const items = screen.getAllByRole("menuitem")
    fireEvent.keyDown(items[0], { key: "ArrowDown" })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(items[1], { key: "ArrowUp" })
    fireEvent.keyDown(items[0], { key: "ArrowUp" })
    expect(document.activeElement).toBe(items[2])
    fireEvent.keyDown(items[2], { key: "ArrowDown" })
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(document, { key: "Escape" })
    expect(onClose).toHaveBeenCalled()
  })

  it("restores focus to the opener on close and repositions when reopened elsewhere", () => {
    const opener = document.createElement("button")
    document.body.appendChild(opener)
    opener.focus()
    const { rerender, unmount } = render(<TreeContextMenu x={10} y={20} groups={groups} onClose={() => {}} />)
    expect(screen.getByRole("menu")).toHaveStyle({ top: "20px", left: "10px" })
    rerender(<TreeContextMenu x={50} y={60} groups={groups} onClose={() => {}} />)
    expect(screen.getByRole("menu")).toHaveStyle({ top: "60px", left: "50px" })
    unmount()
    expect(document.activeElement).toBe(opener)
  })
})
