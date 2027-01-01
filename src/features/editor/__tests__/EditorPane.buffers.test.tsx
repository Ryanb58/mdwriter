// @vitest-environment jsdom
import React from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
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
vi.mock("../ProsemarkEditor", () => ({
  ProsemarkEditor: ({ onChange, value, docRev, frontmatterLines }: {
    onChange: (body: string) => void
    value: string
    docRev: number
    frontmatterLines: number
  }) => {
    const [instance] = React.useState(() => ++editorInstances.block)
    editorInstances.blockCallbacks.push(onChange)
    return (
      <div data-testid="block-editor">
        Block editor surface {instance}
        <span data-testid="block-doc-rev">{docRev}</span>
        <span data-testid="block-value">{value}</span>
        <span data-testid="frontmatter-lines">{frontmatterLines}</span>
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

describe("EditorPane buffer wiring", () => {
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
      docRev: 0,
      focusMode: false,
    })
  })

  it("switches to the block editor and passes the body and frontmatter line count", async () => {
    const frontmatter = "---\ntitle: Note\n---\n\n"
    useStore.setState({ preferredEditorMode: "raw" })
    useStore.getState().openAnalyzedDocument(
      "/vault/note.md",
      `${frontmatter}A footnote[^one].`,
      "disk",
    )
    render(<EditorPane />)
    await screen.findByTestId("raw-editor")

    fireEvent.click(screen.getByTitle("Block view (⌘E)"))

    expect(useStore.getState().editorMode).toBe("block")
    expect(await screen.findByTestId("block-value")).toHaveTextContent("A footnote[^one].")
    expect(screen.getByTestId("frontmatter-lines")).toHaveTextContent("4")
    act(() => editorInstances.blockCallbacks.at(-1)!("Edited body"))
    expect(useStore.getState().openDoc?.text).toBe(`${frontmatter}Edited body`)
  })

  it.each(["\n", "\r\n"])("counts the closing fence at EOF in the search offset (EOL %j)", async (eol) => {
    const text = ["---", "title: x", "---"].join(eol)
    useStore.getState().openAnalyzedDocument("/vault/note.md", text, "disk")
    render(<EditorPane />)

    expect(await screen.findByTestId("frontmatter-lines")).toHaveTextContent("3")
    expect(screen.getByTestId("block-value")).toBeEmptyDOMElement()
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

  it("keeps one block editor across file loads and preserves its revision on rename", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "Same body", "disk")
    render(<EditorPane />)
    const editor = await screen.findByTestId("block-editor")
    const initialRevision = useStore.getState().docRev

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/b.md", "Same body", "disk")
    })
    expect(screen.getByTestId("block-editor")).toBe(editor)
    expect(screen.getByTestId("block-doc-rev")).toHaveTextContent(String(initialRevision + 1))
    expect(screen.getByTestId("block-value")).toHaveTextContent("Same body")

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/empty.md", "", "disk")
    })
    expect(screen.getByTestId("block-editor")).toBe(editor)
    expect(screen.getByTestId("block-doc-rev")).toHaveTextContent(String(initialRevision + 2))
    expect(screen.getByTestId("block-value")).toBeEmptyDOMElement()

    const revision = useStore.getState().docRev
    act(() => useStore.getState().patchOpenDoc({ path: "/vault/renamed.md" }))
    expect(screen.getByTestId("block-editor")).toBe(editor)
    expect(screen.getByTestId("block-doc-rev")).toHaveTextContent(String(revision))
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

  it("passes an accepted external replacement to the mounted block editor", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "Local body", "disk")
    render(<EditorPane />)
    const editor = await screen.findByTestId("block-editor")
    const before = useStore.getState().docRev

    act(() => {
      useStore.getState().openAnalyzedDocument(
        "/vault/a.md",
        "Accepted external body",
        "external",
      )
    })

    expect(useStore.getState().docRev).toBe(before + 1)
    expect(screen.getByTestId("block-editor")).toBe(editor)
    expect(screen.getByTestId("block-doc-rev")).toHaveTextContent(String(before + 1))
    expect(screen.getByTestId("block-value")).toHaveTextContent("Accepted external body")
  })

  it("ignores an edit callback from a previous document revision", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "Old note", "disk")
    render(<EditorPane />)
    await screen.findByTestId("block-editor")
    const staleChange = editorInstances.blockCallbacks.at(-1)!

    act(() => {
      useStore.getState().openAnalyzedDocument("/vault/b.md", "Fresh note", "disk")
    })
    act(() => staleChange("Stale edit"))

    expect(useStore.getState().openDoc).toMatchObject({
      path: "/vault/b.md",
      text: "Fresh note",
      dirty: false,
    })
  })
})
