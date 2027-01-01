// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import type { TreeNode } from "../../../lib/ipc"

const h = vi.hoisted(() => ({ rename: vi.fn() }))
vi.mock("../treeLoader", () => ({ loadDirectory: vi.fn(), revealPath: vi.fn() }))
vi.mock("../useTreeActions", () => ({ useTreeActions: () => ({ rename: h.rename }) }))

import { useStore } from "../../../lib/store"
import { TreeNodeView } from "../TreeNode"

const a: TreeNode = { kind: "file", name: "a.md", path: "/vault/a.md" }
const b: TreeNode = { kind: "file", name: "b.md", path: "/vault/b.md" }

function Tree({ node }: { node: TreeNode }) {
  return (
    <div role="tree">
      <TreeNodeView key={node.path} node={node} />
    </div>
  )
}

function startRename(path = a.path) {
  act(() => useStore.getState().setRenamingPath(path))
  const input = screen.getByRole<HTMLInputElement>("textbox")
  expect(document.activeElement).toBe(input)
  return input
}

/** F-TREE-6 (5.4-h): ending an inline rename by keyboard keeps focus in the tree. */
describe("TreeNodeView inline rename focus", () => {
  beforeEach(() => {
    h.rename.mockReset()
    useStore.setState({
      rootPath: "/vault",
      selectedPath: a.path,
      selectedPaths: new Set([a.path]),
      expandedFolders: new Set(),
      pinnedPaths: [],
      renamingPath: null,
    })
  })

  it.each([
    ["file", "photo.v2.PNG", "photo.v2.PNG", "photo.v2"],
    ["file", "Release 2.1.md", "Release 2.1", "Release 2.1"],
    ["file", ".env", ".env", ".env"],
    ["dir", "v1.0", "v1.0", "v1.0"],
  ] as const)("selects the editable stem for %s %s", (kind, name, value, selected) => {
    const path = `/vault/${name}`
    const node: TreeNode = kind === "dir"
      ? { kind, name, path, loaded: false, children: [] }
      : { kind, name, path }
    render(<Tree node={node} />)
    const input = startRename(path)
    expect(input.value).toBe(value)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, selected.length])
  })

  it("Escape returns focus to the row", () => {
    render(<Tree node={a} />)
    screen.getByRole("treeitem").focus()
    const input = startRename()
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole("treeitem"))
  })

  it("Enter focuses the renamed row once it re-mounts under its new path", async () => {
    let finish!: (to: string) => void
    h.rename.mockImplementation(() => new Promise<string>((r) => { finish = r }))
    const view = render(<Tree node={a} />)
    const input = startRename()
    fireEvent.change(input, { target: { value: "b" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(h.rename).toHaveBeenCalledWith(a.path, "b")
    expect(document.activeElement).toBe(screen.getByRole("treeitem"))
    // Tree refresh lands: the old row unmounts, focus would drop to <body>.
    view.rerender(<Tree node={b} />)
    await act(async () => { finish(b.path) })
    const row = screen.getByRole("treeitem")
    expect(row.dataset.path).toBe(b.path)
    expect(document.activeElement).toBe(row)
  })

  it("Enter focuses the new row even when it mounts after the rename resolves", async () => {
    h.rename.mockResolvedValue(b.path)
    const view = render(<Tree node={a} />)
    const input = startRename()
    fireEvent.change(input, { target: { value: "b" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await act(async () => {})
    ;(document.activeElement as HTMLElement | null)?.blur()
    view.rerender(<Tree node={b} />)
    expect(document.activeElement).toBe(screen.getByRole("treeitem"))
  })

  it("a blur commit (user clicked elsewhere) does not pull focus back", async () => {
    h.rename.mockResolvedValue(b.path)
    const view = render(
      <>
        <Tree node={a} />
        <button type="button">elsewhere</button>
      </>,
    )
    const input = startRename()
    fireEvent.change(input, { target: { value: "b" } })
    const elsewhere = screen.getByRole("button", { name: "elsewhere" })
    elsewhere.focus()
    fireEvent.blur(input)
    await act(async () => {})
    view.rerender(
      <>
        <Tree node={b} />
        <button type="button">elsewhere</button>
      </>,
    )
    expect(document.activeElement).toBe(elsewhere)
  })
})
