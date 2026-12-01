// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const harness = vi.hoisted(() => ({ renameOpenDoc: vi.fn(), showToast: vi.fn() }))

vi.mock("../renameOpenDoc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../renameOpenDoc")>()
  return { ...actual, renameOpenDoc: harness.renameOpenDoc }
})
vi.mock("../../../lib/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/toast")>()
  return { ...actual, showToast: harness.showToast }
})

import { useStore } from "../../../lib/store"
import { RenameOpenDocError } from "../renameOpenDoc"
import { SyncFileNameButton } from "../EditorPane"

function open(path: string, text: string) {
  act(() => {
    useStore.getState().openAnalyzedDocument(path, text, "disk")
  })
}

describe("SyncFileNameButton", () => {
  beforeEach(() => {
    harness.renameOpenDoc.mockReset().mockResolvedValue(undefined)
    harness.showToast.mockReset()
    useStore.setState({ openDoc: null })
  })
  afterEach(() => cleanup())

  it("is hidden when the note has no H1", () => {
    open("/v/scratch.md", "just text")
    render(<SyncFileNameButton path="/v/scratch.md" fileName="scratch.md" />)
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("is hidden when the filename already matches the H1", () => {
    open("/v/my-note.md", "# My Note")
    render(<SyncFileNameButton path="/v/my-note.md" fileName="my-note.md" />)
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("renames to the H1 slug on click, and appears as the H1 changes", async () => {
    open("/v/old.md", "# Old")
    render(<SyncFileNameButton path="/v/old.md" fileName="old.md" />)
    expect(screen.queryByRole("button")).toBeNull()
    act(() => useStore.getState().editOpenDoc("# 2026-11-30\n"))
    const btn = screen.getByRole("button", { name: /2026-11-30\.md/ })
    await act(async () => { fireEvent.click(btn) })
    expect(harness.renameOpenDoc).toHaveBeenCalledWith("2026-11-30.md")
  })

  it("explains what the button does in a tooltip", () => {
    open("/v/old.md", "# New Title")
    render(<SyncFileNameButton path="/v/old.md" fileName="old.md" />)
    const tip = screen.getByRole("tooltip")
    expect(tip).toHaveTextContent("Rename file to match the heading")
    expect(tip).toHaveTextContent("new-title.md")
  })

  it("toasts (no silent suffix) when the target exists", async () => {
    harness.renameOpenDoc.mockRejectedValue(
      new RenameOpenDocError("ipc-failed", "rename failed: destination exists: /v/new.md"),
    )
    open("/v/old.md", "# New")
    render(<SyncFileNameButton path="/v/old.md" fileName="old.md" />)
    await act(async () => { fireEvent.click(screen.getByRole("button")) })
    expect(harness.showToast).toHaveBeenCalledWith(
      expect.stringContaining('"new.md" already exists'),
      { kind: "error" },
    )
  })
})
