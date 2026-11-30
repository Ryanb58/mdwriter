// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("../../tree/treeLoader", () => ({ revealPath: vi.fn() }))

import { useStore, type PendingPermission, type ToolCall } from "../../../lib/store"
import { MarkdownView } from "../MarkdownView"
import { MessageActions } from "../MessageActions"
import { PermissionApprovalCard } from "../PermissionApprovalCard"
import { ToolActionCard } from "../ToolActionCard"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("ToolActionCard header (5.4-c)", () => {
  const tool: ToolCall = {
    id: "t1",
    name: "Read",
    input: { file_path: "notes/a.md" },
    output: "one\ntwo",
    isError: false,
    finished: true,
  }

  it("has no nested buttons; the toggle is a sibling of the citation link", () => {
    const { container } = render(<ToolActionCard tool={tool} messageIdx={0} />)
    expect(container.querySelector("button button")).toBeNull()
    const buttons = container.querySelectorAll("button")
    expect(buttons.length).toBe(2)
    buttons.forEach((b) => expect(b.getAttribute("type")).toBe("button"))
    expect(screen.getByTitle("Open notes/a.md")).toBeTruthy()
  })

  it("exposes aria-expanded on the toggle and wires aria-controls to the body", () => {
    const { container } = render(<ToolActionCard tool={tool} messageIdx={0} />)
    const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    const body = document.getElementById(toggle.getAttribute("aria-controls")!)
    expect(body?.textContent).toContain("Input")
  })

  it("clicking the citation link opens the file without toggling the card", () => {
    useStore.setState({ rootPath: "/vault", selectedPath: null })
    const { container } = render(<ToolActionCard tool={tool} messageIdx={0} />)
    fireEvent.click(screen.getByTitle("Open notes/a.md"))
    expect(useStore.getState().selectedPath).toBe("/vault/notes/a.md")
    expect(container.querySelector("button[aria-expanded]")!.getAttribute("aria-expanded")).toBe("false")
  })

  it("clicking empty row space still toggles for mouse users", () => {
    const { container } = render(<ToolActionCard tool={tool} messageIdx={0} />)
    const row = container.querySelector("button[aria-expanded]")!.parentElement!
    fireEvent.click(row)
    expect(container.querySelector("button[aria-expanded]")!.getAttribute("aria-expanded")).toBe("true")
  })
})

describe("PermissionApprovalCard (5.3-i)", () => {
  const bash = (command: string): PendingPermission => ({
    id: "p1",
    tool: "Bash",
    input: { command },
    toolUseId: "u1",
    receivedAt: 0,
  })

  it("shows the full Bash command without truncation", () => {
    const tail = "&& rm -rf ./build-output-dir-at-the-very-end"
    const command = "echo " + "x".repeat(400) + " " + tail
    render(<PermissionApprovalCard pending={bash(command)} />)
    const pre = screen.getByTestId("permission-command")
    expect(pre.textContent).toBe(command)
    expect(pre.textContent).toContain(tail)
    expect(pre.textContent).not.toContain("…")
  })

  it("long commands are clamped but expandable", () => {
    const command = Array.from({ length: 12 }, (_, i) => `step ${i}`).join("\n")
    render(<PermissionApprovalCard pending={bash(command)} />)
    const pre = screen.getByTestId("permission-command")
    expect(pre.className).toContain("max-h-24")
    const toggle = screen.getByRole("button", { name: "Show full command" })
    expect(toggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(toggle)
    expect(pre.className).not.toContain("max-h-24")
    expect(screen.getByRole("button", { name: "Collapse command" }).getAttribute("aria-expanded")).toBe("true")
  })

  it("short commands show no expand control", () => {
    render(<PermissionApprovalCard pending={bash("ls -la")} />)
    expect(screen.queryByRole("button", { name: "Show full command" })).toBeNull()
  })

  it("announces itself via role=alert and is labelled as a group", () => {
    render(<PermissionApprovalCard pending={bash("ls")} />)
    const alert = screen.getByRole("alert")
    expect(alert.getAttribute("aria-live")).toBe("assertive")
    expect(alert.textContent).toContain("Approve running")
    expect(alert.textContent).toContain("ls")
    const group = screen.getByRole("group")
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toContain("Approve")
  })
})

describe("MessageActions copy timer", () => {
  it("clears the 'Copied' reset timer on unmount", async () => {
    vi.useFakeTimers()
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    })
    const clear = vi.spyOn(globalThis, "clearTimeout")
    const { unmount } = render(
      <MessageActions messageIdx={0} message={{ role: "user", text: "hello" }} />,
    )
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy" })) })
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy()
    expect(vi.getTimerCount()).toBe(1)
    clear.mockClear()
    unmount()
    expect(clear).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("code block language badge (5.3-b)", () => {
  it("reserves top padding for the badge so it doesn't overlap line 1", () => {
    const { container } = render(<MarkdownView text={"```weirdlang\nfirst line\n```"} />)
    expect(screen.getByTestId("code-language").textContent).toBe("weirdlang")
    expect(container.querySelector("pre")!.className).toMatch(/\bpt-7\b/)
  })

  it("keeps the compact padding when there is no language badge", () => {
    const { container } = render(<MarkdownView text={"```\nplain\n```"} />)
    expect(screen.queryByTestId("code-language")).toBeNull()
    expect(container.querySelector("pre")!.className).not.toMatch(/\bpt-7\b/)
  })
})

describe("memoized components (1E1)", () => {
  it("wraps MarkdownView, ToolActionCard and MessageActions in React.memo", () => {
    const memoTag = Symbol.for("react.memo")
    for (const c of [MarkdownView, ToolActionCard, MessageActions]) {
      expect((c as unknown as { $$typeof: symbol }).$$typeof).toBe(memoTag)
    }
  })
})
