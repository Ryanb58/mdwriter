// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const harness = vi.hoisted(() => ({ revealPath: vi.fn() }))
vi.mock("../treeLoader", () => ({ revealPath: harness.revealPath }))

import { useStore } from "../../../lib/store"
import { PinnedFiles } from "../PinnedFiles"

describe("PinnedFiles with a partial sidebar tree", () => {
  beforeEach(() => {
    harness.revealPath.mockReset()
    harness.revealPath.mockResolvedValue("found")
    useStore.setState({
      rootPath: "/vault",
      tree: {
        kind: "dir",
        name: "vault",
        path: "/vault",
        loaded: true,
        children: [
          { kind: "dir", name: "deep", path: "/vault/deep", loaded: false, children: [] },
        ],
      },
      pinnedPaths: ["/vault/deep/note.md"],
      selectedPath: null,
      selectedPaths: new Set(),
    })
  })

  it("opens and reveals a valid pin outside the loaded tree", () => {
    render(<PinnedFiles />)

    const pin = screen.getByText("note").closest("div[title]")
    expect(pin).toHaveAttribute("title", "deep/note.md")
    fireEvent.click(pin!)

    expect(useStore.getState().selectedPath).toBe("/vault/deep/note.md")
    expect(harness.revealPath).toHaveBeenCalledWith("/vault/deep/note.md")
  })

  it("hides pins outside the active vault", () => {
    useStore.setState({ pinnedPaths: ["/other/note.md", "/vault/deep/note.md"] })
    render(<PinnedFiles />)

    expect(screen.getAllByText("note")).toHaveLength(1)
    expect(screen.getByText("note").closest("div[title]")).toHaveAttribute("title", "deep/note.md")
  })

  it("renders nothing when no vault is open", () => {
    useStore.setState({ rootPath: null })
    const { container } = render(<PinnedFiles />)

    expect(container).toBeEmptyDOMElement()
    expect(useStore.getState().selectedPath).toBeNull()
    expect(harness.revealPath).not.toHaveBeenCalled()
  })

  it("is keyboard operable: the name is a focusable button whose activation opens the pin", () => {
    render(<PinnedFiles />)

    const open = screen.getByRole("button", { name: "note" })
    expect(open).toHaveAttribute("type", "button")
    fireEvent.click(open) // Enter/Space on a native button dispatch click

    expect(useStore.getState().selectedPath).toBe("/vault/deep/note.md")
    expect(harness.revealPath).toHaveBeenCalledWith("/vault/deep/note.md")
  })
})
