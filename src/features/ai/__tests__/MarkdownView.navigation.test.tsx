// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const harness = vi.hoisted(() => ({ revealPath: vi.fn(), listMarkdownNotes: vi.fn() }))
vi.mock("../../tree/treeLoader", () => ({ revealPath: harness.revealPath }))
vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return { ...actual, ipc: { ...actual.ipc, listMarkdownNotes: harness.listMarkdownNotes } }
})

import { useStore } from "../../../lib/store"
import type { VaultNote } from "../../../lib/vaultNotes"
import { MarkdownView } from "../MarkdownView"

const subNote: VaultNote = { name: "SubNote", path: "/vault/sub/SubNote.md", rel: "sub/SubNote.md" }

describe("MarkdownView note navigation", () => {
  beforeEach(() => {
    harness.revealPath.mockReset()
    harness.revealPath.mockResolvedValue("found")
    harness.listMarkdownNotes.mockReset()
    harness.listMarkdownNotes.mockResolvedValue([])
    useStore.setState({
      rootPath: "/vault",
      tree: null,
      selectedPath: null,
      selectedPaths: new Set(),
    })
  })

  it("falls back to the explicit path when note enumeration has no match", async () => {
    render(<MarkdownView text="Open [[deep/note]]" />)

    fireEvent.click(screen.getByRole("button", { name: "deep/note" }))

    await waitFor(() => expect(useStore.getState().selectedPath).toBe("/vault/deep/note.md"))
    expect(harness.revealPath).toHaveBeenCalledWith("/vault/deep/note.md")
  })

  it("renders a wikilink alias and opens its target from the loaded tree synchronously", () => {
    useStore.setState({
      tree: { kind: "file", name: "Target.md", path: "/vault/Target.md" },
    })
    render(<MarkdownView text="Open [[Target|Alias]]" />)

    fireEvent.click(screen.getByRole("button", { name: "Alias" }))

    expect(useStore.getState().selectedPath).toBe("/vault/Target.md")
    expect(harness.revealPath).toHaveBeenCalledWith("/vault/Target.md")
    expect(harness.listMarkdownNotes).not.toHaveBeenCalled()
  })

  it("resolves a bare wikilink to a note in an unloaded subfolder", async () => {
    harness.listMarkdownNotes.mockResolvedValue([subNote])
    render(<MarkdownView text="Open [[SubNote]]" />)

    fireEvent.click(screen.getByRole("button", { name: "SubNote" }))

    await waitFor(() => expect(useStore.getState().selectedPath).toBe(subNote.path))
    expect(harness.revealPath).toHaveBeenCalledWith(subNote.path)
  })

  it("falls back to a bare vault-relative Markdown path when note enumeration fails", async () => {
    harness.listMarkdownNotes.mockRejectedValue(new Error("Cannot list notes"))
    render(<MarkdownView text="Open notes/foo.md" />)

    fireEvent.click(screen.getByRole("button", { name: "notes/foo.md" }))

    await waitFor(() => expect(useStore.getState().selectedPath).toBe("/vault/notes/foo.md"))
    expect(harness.revealPath).toHaveBeenCalledWith("/vault/notes/foo.md")
  })

  it("strips a leading ./ from a vault-relative Markdown path", async () => {
    render(<MarkdownView text="Open ./notes/foo.md" />)

    fireEvent.click(screen.getByRole("button", { name: "./notes/foo.md" }))

    await waitFor(() => expect(useStore.getState().selectedPath).toBe("/vault/notes/foo.md"))
    expect(harness.revealPath).toHaveBeenCalledExactlyOnceWith("/vault/notes/foo.md")
  })

  it.each([
    ["[[../../etc/passwd]]", "../../etc/passwd"],
    ["[x](mdwriter:..%2Fsecret.md)", "x"],
  ])("rejects parent directory segments in %s", async (text, label) => {
    render(<MarkdownView text={text} />)

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: label }))
    })

    expect(useStore.getState().selectedPath).toBeNull()
    expect(harness.revealPath).not.toHaveBeenCalled()
    expect(harness.listMarkdownNotes).not.toHaveBeenCalled()
  })

  it("does not navigate if the active vault changes during note enumeration", async () => {
    let finishListing!: (notes: VaultNote[]) => void
    harness.listMarkdownNotes.mockReturnValue(new Promise<VaultNote[]>((resolve) => {
      finishListing = resolve
    }))
    render(<MarkdownView text="Open [[SubNote]]" />)
    fireEvent.click(screen.getByRole("button", { name: "SubNote" }))

    await act(async () => {
      useStore.setState({ rootPath: "/other-vault" })
      finishListing([subNote])
    })

    expect(useStore.getState().selectedPath).toBeNull()
    expect(harness.revealPath).not.toHaveBeenCalled()
  })

  it("does not let a pending lookup override a newer chat link click", async () => {
    let finishListing!: (notes: VaultNote[]) => void
    harness.listMarkdownNotes.mockReturnValue(new Promise<VaultNote[]>((resolve) => {
      finishListing = resolve
    }))
    useStore.setState({
      tree: { kind: "file", name: "Target.md", path: "/vault/Target.md" },
    })
    render(<MarkdownView text="Open [[SubNote]] or [[Target]]" />)

    fireEvent.click(screen.getByRole("button", { name: "SubNote" }))
    fireEvent.click(screen.getByRole("button", { name: "Target" }))
    await act(async () => finishListing([subNote]))

    expect(useStore.getState().selectedPath).toBe("/vault/Target.md")
    expect(harness.revealPath).toHaveBeenCalledExactlyOnceWith("/vault/Target.md")
  })

  it("renders malformed percent escapes without crashing the chat", () => {
    expect(() => render(<MarkdownView text="[note](mdwriter:%ZZ)" />)).not.toThrow()
    expect(screen.getByRole("button", { name: "note" })).toBeInTheDocument()
  })
})
