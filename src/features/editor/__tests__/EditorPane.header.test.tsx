// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TreeNode } from "../../../lib/ipc"

const harness = vi.hoisted(() => ({
  renameOpenDoc: vi.fn(),
  listDirectory: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock("../useOpenFile", () => ({ useOpenFile: () => ({ retry: vi.fn() }) }))
vi.mock("../useAutoSave", () => ({ useAutoSave: () => {} }))
vi.mock("../useAutoRename", () => ({ useAutoRename: () => {} }))
vi.mock("../BlockEditor", () => ({ BlockEditor: () => <div data-testid="block-editor" /> }))
vi.mock("../RawEditor", () => ({ RawEditor: () => <div data-testid="raw-editor" /> }))
vi.mock("../FindBar", () => ({ FindBar: () => null }))
vi.mock("../renameOpenDoc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../renameOpenDoc")>()
  return { ...actual, renameOpenDoc: harness.renameOpenDoc }
})
vi.mock("../../../lib/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/toast")>()
  return { ...actual, showToast: harness.showToast }
})
vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return { ...actual, ipc: { ...actual.ipc, listDirectory: harness.listDirectory } }
})

import { useStore } from "../../../lib/store"
import { RenameOpenDocError } from "../renameOpenDoc"
import { EditableFileName, EditorPane } from "../EditorPane"

const dir = (path: string, children: TreeNode[] = [], loaded = true): TreeNode => ({
  kind: "dir",
  name: path.slice(path.lastIndexOf("/") + 1) || path,
  path,
  children,
  loaded,
})
const file = (path: string): TreeNode => ({
  kind: "file",
  name: path.slice(path.lastIndexOf("/") + 1),
  path,
})

function open(path: string) {
  act(() => {
    useStore.getState().openAnalyzedDocument(path, "# Body", "disk")
  })
}

describe("EditorPane header", () => {
  beforeEach(() => {
    harness.renameOpenDoc.mockReset().mockResolvedValue(undefined)
    harness.listDirectory.mockReset()
    harness.showToast.mockReset()
    useStore.setState({
      rootPath: "/vault",
      tree: dir("/vault", [dir("/vault/a", [], false)]),
      expandedFolders: new Set(),
      loadingFolders: new Set(),
      folderLoadErrors: {},
      selectedPath: null,
      selectedPaths: new Set(),
      openDoc: null,
      editorMode: "block",
      preferredEditorMode: "block",
      loadError: null,
      blockModeOverrides: {},
      docRev: 0,
      focusMode: false,
    })
  })

  afterEach(() => cleanup())

  describe("EditableFileName (4.S6)", () => {
    it("does not rename the newly opened note when switching files mid-edit", async () => {
      open("/vault/first.md")
      render(<EditorPane />)
      fireEvent.click(screen.getByRole("button", { name: "first" }))
      const input = screen.getByRole("textbox", { name: "Rename file" })
      fireEvent.change(input, { target: { value: "typed for first" } })

      open("/vault/second.md")
      // Whatever blur/focusout the removal produces, it must not commit.
      fireEvent.blur(input)
      await act(async () => {})

      expect(harness.renameOpenDoc).not.toHaveBeenCalled()
      expect(screen.queryByRole("textbox", { name: "Rename file" })).toBeNull()
      expect(screen.getByRole("button", { name: "second" })).toBeInTheDocument()
    })

    it("drops a commit whose note changed even if the input survived", async () => {
      open("/vault/first.md")
      render(<EditableFileName fileName="first.md" path="/vault/first.md" />)
      fireEvent.click(screen.getByRole("button", { name: "first" }))
      const input = screen.getByRole("textbox", { name: "Rename file" })
      fireEvent.change(input, { target: { value: "renamed" } })

      open("/vault/second.md")
      fireEvent.keyDown(input, { key: "Enter" })
      await act(async () => {})

      expect(harness.renameOpenDoc).not.toHaveBeenCalled()
    })

    it("renames once when Enter is followed by the blur of the closing input", async () => {
      open("/vault/first.md")
      render(<EditableFileName fileName="first.md" path="/vault/first.md" />)
      fireEvent.click(screen.getByRole("button", { name: "first" }))
      const input = screen.getByRole("textbox", { name: "Rename file" })
      fireEvent.change(input, { target: { value: "renamed" } })

      fireEvent.keyDown(input, { key: "Enter" })
      fireEvent.blur(input)
      await act(async () => {})

      expect(harness.renameOpenDoc).toHaveBeenCalledTimes(1)
      expect(harness.renameOpenDoc).toHaveBeenCalledWith("renamed")
    })

    it("caps the input width and surfaces failures as an error toast", async () => {
      harness.renameOpenDoc.mockRejectedValue(
        new RenameOpenDocError("ipc-failed", "rename failed: target exists"),
      )
      open("/vault/first.md")
      render(<EditableFileName fileName="first.md" path="/vault/first.md" />)
      fireEvent.click(screen.getByRole("button", { name: "first" }))
      const input = screen.getByRole("textbox", { name: "Rename file" })
      expect(input.style.maxWidth).toBe("100%")
      fireEvent.change(input, { target: { value: "taken" } })
      fireEvent.keyDown(input, { key: "Enter" })

      await waitFor(() => expect(harness.showToast).toHaveBeenCalledTimes(1))
      expect(harness.showToast).toHaveBeenCalledWith(
        expect.stringContaining("target exists"),
        { kind: "error" },
      )
    })
  })

  describe("FolderBreadcrumb (4.S7)", () => {
    it("loads lazy ancestors and the folder itself before selecting it", async () => {
      harness.listDirectory.mockImplementation(async (path: string) => {
        if (path === "/vault/a") return dir("/vault/a", [dir("/vault/a/b", [], false)])
        if (path === "/vault/a/b") return dir("/vault/a/b", [file("/vault/a/b/note.md")])
        throw new Error(`unexpected listing ${path}`)
      })
      open("/vault/a/b/note.md")
      render(<EditorPane />)

      fireEvent.click(screen.getByRole("button", { name: "b" }))

      await waitFor(() => expect(useStore.getState().selectedPath).toBe("/vault/a/b"))
      expect(harness.listDirectory.mock.calls.map(([path]) => path)).toEqual([
        "/vault/a",
        "/vault/a/b",
      ])
      const { expandedFolders } = useStore.getState()
      expect(expandedFolders.has("/vault/a")).toBe(true)
      expect(expandedFolders.has("/vault/a/b")).toBe(true)
    })

    it("does not select anything if the vault changes during the reveal", async () => {
      let release!: (node: TreeNode) => void
      harness.listDirectory.mockReturnValue(new Promise<TreeNode>((r) => { release = r }))
      open("/vault/a/b/note.md")
      render(<EditorPane />)

      fireEvent.click(screen.getByRole("button", { name: "a" }))
      act(() => useStore.setState({ rootPath: "/other", tree: dir("/other") }))
      await act(async () => release(dir("/vault/a")))

      expect(useStore.getState().selectedPath).toBeNull()
    })
  })
})
