// @vitest-environment jsdom
import { Profiler } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, act } from "@testing-library/react"
import type { TreeNode } from "../../../lib/ipc"

vi.mock("../treeLoader", () => ({ loadDirectory: vi.fn(), revealPath: vi.fn() }))

import { useStore } from "../../../lib/store"
import { useDndStore } from "../dndStore"
import { TreeNodeView } from "../TreeNode"
import { showToast } from "../../../lib/toast"

const N = 30
const nodes: TreeNode[] = Array.from({ length: N }, (_, i) => ({
  kind: "file" as const,
  name: `note-${i}.md`,
  path: `/vault/note-${i}.md`,
}))

// Static list: rendering it never subscribes to the store, so any row render
// after the initial mount is caused by the row's own selectors.
function Rows({ onRender }: { onRender: (id: string) => void }) {
  return (
    <div role="tree">
      {nodes.map((n) => (
        <Profiler key={n.path} id={n.path} onRender={(id) => onRender(id)}>
          <TreeNodeView node={n} />
        </Profiler>
      ))}
    </div>
  )
}

describe("TreeNodeView render counts", () => {
  beforeEach(() => {
    useDndStore.getState().end()
    useStore.setState({
      rootPath: "/vault",
      tree: { kind: "dir", name: "vault", path: "/vault", children: nodes, loaded: true },
      selectedPath: null,
      selectedPaths: new Set(),
      expandedFolders: new Set(),
      loadingFolders: new Set(),
      folderLoadErrors: {},
      pinnedPaths: [],
      renamingPath: null,
    })
  })

  it("clicking one row re-renders at most 2 of N rows", () => {
    const counts = new Map<string, number>()
    render(<Rows onRender={(id) => counts.set(id, (counts.get(id) ?? 0) + 1)} />)
    fireEvent.click(screen.getByText("note-3"))
    counts.clear()

    fireEvent.click(screen.getByText("note-17"))

    const rerendered = [...counts.keys()]
    expect(rerendered.length).toBeLessThanOrEqual(2)
    expect(rerendered).toContain("/vault/note-17.md")
  })

  it("dropTarget changes in the dnd store re-render only the affected row", () => {
    const counts = new Map<string, number>()
    render(<Rows onRender={(id) => counts.set(id, (counts.get(id) ?? 0) + 1)} />)
    counts.clear()

    act(() => useDndStore.getState().beginExternalDrag())
    act(() => useDndStore.getState().setDropTarget("/vault/note-5.md"))
    act(() => useDndStore.getState().setDropTarget("/vault/note-5.md"))

    expect(counts.size).toBe(0) // files are never highlighted, so no row renders
  })

  it("setDropTarget with an unchanged value does not notify subscribers", () => {
    const listener = vi.fn()
    const unsub = useDndStore.subscribe(listener)
    useDndStore.getState().setDropTarget("/vault/a")
    useDndStore.getState().setDropTarget("/vault/a")
    unsub()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe("TreeNodeView rename", () => {
  const renameSpy = vi.fn()
  beforeEach(async () => {
    renameSpy.mockReset()
    renameSpy.mockResolvedValue(undefined)
    const actions = await import("../useTreeActions")
    vi.spyOn(actions.useTreeActions(), "rename").mockImplementation(renameSpy)
    useStore.setState({
      rootPath: "/vault",
      selectedPath: null,
      selectedPaths: new Set(),
      expandedFolders: new Set(),
      pinnedPaths: [],
      renamingPath: null,
    })
  })

  function startRename() {
    render(<TreeNodeView node={nodes[0]} />)
    fireEvent.doubleClick(screen.getByText("note-0"))
    return screen.getByRole("textbox") as HTMLInputElement
  }

  it("Enter then the follow-up blur commit exactly once", () => {
    const input = startRename()
    fireEvent.change(input, { target: { value: "  renamed  " } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.blur(input)
    expect(renameSpy).toHaveBeenCalledTimes(1)
    expect(renameSpy).toHaveBeenCalledWith("/vault/note-0.md", "renamed")
  })

  it("Escape cancels without renaming, even when blur follows", () => {
    const input = startRename()
    fireEvent.change(input, { target: { value: "other" } })
    fireEvent.keyDown(input, { key: "Escape" })
    fireEvent.blur(input)
    expect(renameSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("rejects path separators with a toast and does not call rename", async () => {
    const { subscribeToasts, clearToasts } = await import("../../../lib/toast")
    clearToasts()
    let latest: { message: string }[] = []
    const off = subscribeToasts((t) => { latest = t })
    const input = startRename()
    fireEvent.change(input, { target: { value: "a/b" } })
    fireEvent.keyDown(input, { key: "Enter" })
    off()
    expect(renameSpy).not.toHaveBeenCalled()
    expect(latest.some((t) => /can't contain/.test(t.message))).toBe(true)
    void showToast
  })

  it("surfaces a rejected rename as a toast", async () => {
    const { subscribeToasts, clearToasts } = await import("../../../lib/toast")
    clearToasts()
    renameSpy.mockRejectedValue(new Error("already exists"))
    let latest: { message: string }[] = []
    const off = subscribeToasts((t) => { latest = t })
    const input = startRename()
    fireEvent.change(input, { target: { value: "dup" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await vi.waitFor(() => expect(latest.some((t) => /already exists/.test(t.message))).toBe(true))
    off()
  })
})

describe("TreeNodeView a11y", () => {
  it("exposes treeitem semantics and a roving tab stop", () => {
    useStore.setState({
      rootPath: "/vault",
      selectedPath: "/vault/note-1.md",
      selectedPaths: new Set(["/vault/note-1.md"]),
      expandedFolders: new Set(),
      pinnedPaths: [],
    })
    render(<div role="tree"><TreeNodeView node={nodes[0]} /><TreeNodeView node={nodes[1]} /></div>)
    const items = screen.getAllByRole("treeitem")
    expect(items.map((i) => i.tabIndex)).toEqual([-1, 0])
    expect(items.map((i) => i.getAttribute("aria-selected"))).toEqual(["false", "true"])
    items[0].focus()
    fireEvent.keyDown(items[0], { key: "ArrowDown" })
    expect(document.activeElement).toBe(items[1])
  })
})
