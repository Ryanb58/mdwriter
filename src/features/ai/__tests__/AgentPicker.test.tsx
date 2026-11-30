// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it } from "vitest"

import { useStore } from "../../../lib/store"
import { AgentPicker } from "../AgentPicker"

type Row = ReturnType<typeof useStore.getState>["aiAvailable"][number]

function row(id: string, label: string, available: boolean, implemented: boolean): Row {
  return { id, label, available, implemented, binaryPath: available ? `/bin/${id}` : null } as unknown as Row
}

beforeEach(() => {
  useStore.setState({
    aiAgent: "claude-code" as Row["id"],
    aiAvailable: [
      row("claude-code", "Claude Code", true, true),
      row("gemini", "Gemini", false, false),
      row("codex", "Codex", true, true),
    ],
  })
})

function openPicker() {
  render(<AgentPicker />)
  const trigger = screen.getByRole("button", { name: /Claude Code/ })
  expect(trigger).toHaveAttribute("type", "button")
  expect(trigger).toHaveAttribute("aria-haspopup", "listbox")
  fireEvent.click(trigger)
  expect(trigger).toHaveAttribute("aria-expanded", "true")
  return { trigger, list: screen.getByRole("listbox", { name: "Agent" }) }
}

describe("AgentPicker keyboard + ARIA (5.4-i)", () => {
  it("opens focused with the current agent highlighted; disabled rows are aria-disabled", () => {
    const { list } = openPicker()
    expect(document.activeElement).toBe(list)
    const options = screen.getAllByRole("option")
    expect(options[0]).toHaveAttribute("aria-selected", "true")
    expect(options[1]).toHaveAttribute("aria-disabled", "true")
    expect(list).toHaveAttribute("aria-activedescendant", options[0].id)
  })

  it("arrow keys skip disabled agents and Enter selects", () => {
    const { list, trigger } = openPicker()
    fireEvent.keyDown(list, { key: "ArrowDown" })
    expect(screen.getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true")
    fireEvent.keyDown(list, { key: "Enter" })
    expect(useStore.getState().aiAgent).toBe("codex")
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it("clicking a disabled agent does nothing", () => {
    openPicker()
    fireEvent.click(screen.getAllByRole("option")[1])
    expect(useStore.getState().aiAgent).toBe("claude-code")
    expect(screen.getByRole("listbox")).toBeInTheDocument()
  })

  it("Escape closes and refocuses the trigger", () => {
    const { list, trigger } = openPicker()
    fireEvent.keyDown(list, { key: "Escape" })
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})
