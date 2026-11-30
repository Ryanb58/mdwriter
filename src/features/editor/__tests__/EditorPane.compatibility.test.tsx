// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const retry = vi.fn()
const editorInstances = vi.hoisted(() => ({
  block: 0,
  raw: 0,
  blockCallbacks: [] as Array<(body: string) => void>,
}))

vi.mock("../useOpenFile", () => ({ useOpenFile: () => ({ retry }) }))
vi.mock("../useAutoSave", () => ({ useAutoSave: () => {} }))
vi.mock("../useAutoRename", () => ({ useAutoRename: () => {} }))
vi.mock("../BlockEditor", () => ({
  BlockEditor: ({
    onChangeMarkdown,
    docKey,
  }: {
    onChangeMarkdown: (body: string) => void
    docKey: string
  }) => {
    const [instance] = React.useState(() => {
      editorInstances.blockCallbacks.push(onChangeMarkdown)
      return ++editorInstances.block
    })
    return (
      <div data-testid="block-editor">
        Block editor surface {instance}
        <span data-testid="block-doc-key">{docKey}</span>
      </div>
    )
  },
}))
vi.mock("../RawEditor", () => ({
  RawEditor: ({ docRev, value }: { docRev?: number; value: string }) => {
    const [instance] = React.useState(() => ++editorInstances.raw)
    return (
      <div data-testid="raw-editor">
        Raw editor surface {instance}
        <span data-testid="raw-doc-rev">{docRev}</span>
        <span data-testid="raw-value">{value}</span>
      </div>
    )
  },
}))
vi.mock("../FindBar", () => ({ FindBar: () => null }))

import { useStore } from "../../../lib/store"
import { EditorPane } from "../EditorPane"

describe("EditorPane compatibility wiring", () => {
  beforeEach(() => {
    retry.mockClear()
    editorInstances.block = 0
    editorInstances.raw = 0
    editorInstances.blockCallbacks = []
    useStore.setState({
      rootPath: "/vault",
      tree: null,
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

  it("keeps a risky note raw when the segmented Block button is pressed", async () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/risky.md",
      "A footnote[^one].",
      "disk",
    )
    render(<EditorPane />)
    await screen.findByTestId("raw-editor")

    fireEvent.click(screen.getByTitle("Block view (⌘E)"))

    expect(useStore.getState().editorMode).toBe("raw")
    expect(screen.getByTestId("raw-editor")).toBeInTheDocument()
  })

  it("uses the compatibility banner as the explicit override path", async () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/risky.md",
      "A footnote[^one].",
      "disk",
    )
    render(<EditorPane />)

    fireEvent.click(await screen.findByRole("button", { name: "Edit in block mode anyway" }))

    await waitFor(() => expect(useStore.getState().editorMode).toBe("block"))
    expect(await screen.findByTestId("block-editor")).toBeInTheDocument()
  })

  it("shows the retry state without mounting an editor after an initial read failure", () => {
    useStore.setState({
      loadError: { path: "/vault/missing.md", message: "missing file" },
    })

    render(<EditorPane />)

    expect(screen.getByRole("alert")).toHaveTextContent("missing file")
    expect(screen.queryByTestId("block-editor")).not.toBeInTheDocument()
    expect(screen.queryByTestId("raw-editor")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it("hides a retained prior note behind the non-editable retry state", () => {
    useStore.getState().openAnalyzedDocument(
      "/vault/previous.md",
      "Retained in-memory content",
      "disk",
    )
    useStore.setState({
      selectedPath: "/vault/unreadable.md",
      selectedPaths: new Set(["/vault/unreadable.md"]),
      loadError: { path: "/vault/unreadable.md", message: "permission denied" },
    })

    render(<EditorPane />)

    expect(screen.getByRole("alert")).toHaveTextContent("permission denied")
    expect(screen.queryByTestId("block-editor")).not.toBeInTheDocument()
    expect(screen.queryByTestId("raw-editor")).not.toBeInTheDocument()
    expect(useStore.getState().openDoc).toMatchObject({
      path: "/vault/previous.md",
      text: "Retained in-memory content",
    })
  })

  it("remounts BlockNote for same-body and populated-to-empty file loads but not renames", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "Same body", "disk")
    render(<EditorPane />)
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("1")

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/b.md", "Same body", "disk")
    })
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("2")

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/empty.md", "", "disk")
    })
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("3")

    const revision = useStore.getState().docRev
    const identityBeforeRename = screen.getByTestId("block-doc-key").textContent
    act(() => useStore.getState().patchOpenDoc({ path: "/vault/renamed.md" }))
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("3")
    expect(screen.getByTestId("block-doc-key")).toHaveTextContent(
      identityBeforeRename ?? "",
    )
    expect(useStore.getState().docRev).toBe(revision)
  })

  // 4.S17: the raw host is no longer keyed on docRev. It keeps one
  // CodeMirror view and hands it the new docRev, which RawEditor turns into a
  // fresh EditorState (fresh undo history) — see RawEditor.codemirror.test.
  it("keeps one raw editor across notes and hands it each new docRev", async () => {
    useStore.setState({ preferredEditorMode: "raw" })
    useStore.getState().openAnalyzedDocument("/vault/a.md", "first", "disk")
    render(<EditorPane />)
    expect(await screen.findByTestId("raw-editor")).toHaveTextContent("surface 1")
    const firstRev = useStore.getState().docRev
    expect(screen.getByTestId("raw-doc-rev")).toHaveTextContent(String(firstRev))

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/b.md", "second", "disk")
    })
    expect(await screen.findByTestId("raw-value")).toHaveTextContent("second")
    expect(screen.getByTestId("raw-editor")).toHaveTextContent("surface 1")
    expect(editorInstances.raw).toBe(1)
    expect(screen.getByTestId("raw-doc-rev")).toHaveTextContent(String(firstRev + 1))
  })

  it("remounts BlockNote exactly once for an accepted same-path external replacement", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "Local body", "disk")
    render(<EditorPane />)
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("1")
    const before = useStore.getState().docRev

    act(() => {
      useStore.getState().openAnalyzedDocument(
        "/vault/a.md",
        "Accepted external body",
        "external",
      )
    })

    expect(useStore.getState().docRev).toBe(before + 1)
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("2")
    expect(useStore.getState().openDoc?.text).toBe("Accepted external body")
  })

  it("ignores a markdown export finishing after its note was replaced", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "Old note", "disk")
    render(<EditorPane />)
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("1")
    const staleExport = editorInstances.blockCallbacks[0]

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/b.md", "Fresh note", "disk")
    })
    expect(await screen.findByTestId("block-editor")).toHaveTextContent("2")

    act(() => staleExport("Stale export"))

    expect(useStore.getState().openDoc).toMatchObject({
      path: "/vault/b.md",
      text: "Fresh note",
      dirty: false,
    })
  })
})
