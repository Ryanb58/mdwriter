// @vitest-environment jsdom
import { fireEvent, render, renderHook, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("ResizeObserver", class {
  observe() {}
  unobserve() {}
  disconnect() {}
})
Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
  configurable: true,
  value: vi.fn(),
})

const openPanel = vi.hoisted(() => vi.fn())
vi.mock("../../../layout/layoutControl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../layout/layoutControl")>()),
  openPanel,
}))

vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      listSkills: vi.fn(async () => [
        {
          name: "critique",
          description: "Review a draft",
          source: "vault-claude",
          absPath: "/vault/.claude/skills/critique/SKILL.md",
        },
      ]),
    },
  }
})

import { useStore } from "../../../lib/store"
import { CommandMode } from "../../palette/CommandMode"
import { useAiShortcuts } from "../useAiShortcuts"

beforeEach(() => {
  openPanel.mockClear()
  useStore.setState({ rootPath: "/vault", rightPaneTab: "properties", aiSkillInsertRequest: null })
})

describe("entry points that target the Assistant switch the right pane to it (4.C7)", () => {
  it("⌘L opens the right panel on the AI tab", () => {
    renderHook(() => useAiShortcuts())
    fireEvent.keyDown(document.body, { key: "l", metaKey: true })
    expect(openPanel).toHaveBeenCalledWith("right")
    expect(useStore.getState().rightPaneTab).toBe("ai")
  })

  it("Ctrl+L does the same", () => {
    renderHook(() => useAiShortcuts())
    fireEvent.keyDown(document.body, { key: "L", ctrlKey: true })
    expect(useStore.getState().rightPaneTab).toBe("ai")
  })

  it("⌘L typed inside an ordinary input leaves the tab alone", () => {
    renderHook(() => useAiShortcuts())
    const input = document.createElement("input")
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: "l", metaKey: true })
    expect(useStore.getState().rightPaneTab).toBe("properties")
    input.remove()
  })

  it("⌘⇧P skill pick switches to the AI tab and queues the pill", async () => {
    const close = vi.fn()
    render(<CommandMode initialQuery="" onQueryChange={() => {}} close={close} />)
    fireEvent.click(await screen.findByText("/critique"))
    expect(openPanel).toHaveBeenCalledWith("right")
    expect(useStore.getState().rightPaneTab).toBe("ai")
    expect(useStore.getState().aiSkillInsertRequest?.name).toBe("critique")
    expect(close).toHaveBeenCalled()
  })
})
