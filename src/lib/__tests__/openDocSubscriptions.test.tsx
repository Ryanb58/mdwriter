// @vitest-environment jsdom
import React, { Profiler } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 1B5 guards: typing replaces `openDoc` on every keystroke, and none of the
 * chrome around the editor should re-render for it.
 */

const counters = vi.hoisted(() => ({
  findBar: 0,
  blockEditor: 0,
  blockCallbacks: [] as Array<(body: string) => void>,
  blockInitial: [] as string[],
}))

vi.mock("../../features/editor/useOpenFile", () => ({ useOpenFile: () => ({ retry: () => {} }) }))
vi.mock("../../features/editor/useAutoSave", () => ({ useAutoSave: () => {} }))
vi.mock("../../features/editor/useAutoRename", () => ({ useAutoRename: () => {} }))
vi.mock("../../features/editor/BlockEditor", () => ({
  BlockEditor: ({
    onChangeMarkdown,
    initialMarkdown,
  }: {
    onChangeMarkdown: (body: string) => void
    initialMarkdown: string
  }) => {
    counters.blockEditor += 1
    counters.blockCallbacks.push(onChangeMarkdown)
    counters.blockInitial.push(initialMarkdown)
    return <div data-testid="block-editor" />
  },
}))
vi.mock("../../features/editor/RawEditor", () => ({ RawEditor: () => <div data-testid="raw-editor" /> }))
// A prop-less child of EditorPane: it renders exactly when the pane does.
vi.mock("../../features/editor/FindBar", () => ({
  FindBar: () => {
    counters.findBar += 1
    return null
  },
}))
vi.mock("../../features/vaults/VaultPicker", () => ({ VaultPicker: () => <span>Vault</span> }))
vi.mock("../../features/ai/AgentPicker", () => ({ AgentPicker: () => <span>Agent</span> }))
vi.mock("../writeDoc", () => ({ retryOpenDocSave: vi.fn(), reopenConflictDialog: vi.fn() }))

import { useStore } from "../store"
import { EditorPane } from "../../features/editor/EditorPane"
import { StatusBar } from "../../features/statusbar/StatusBar"
import { PropertiesPane } from "../../features/properties/PropertiesPane"
import { MarkdownCompatibilityBanner } from "../../features/editor/MarkdownCompatibilityBanner"

const TEXT = "---\ntitle: Note\n---\n\nBody text[^one]."

function typeChars(count: number) {
  for (let i = 0; i < count; i += 1) {
    act(() => {
      const doc = useStore.getState().openDoc!
      useStore.getState().editOpenDoc(`${doc.text}x`)
      // Settle the deferred risk scan too, so the guard covers it.
      useStore.getState().flushMarkdownRisks()
    })
  }
}

function commitsOf(ui: React.ReactElement) {
  const commits = { count: 0 }
  render(
    <Profiler id="probe" onRender={() => { commits.count += 1 }}>
      {ui}
    </Profiler>,
  )
  return commits
}

describe("narrow openDoc subscriptions (1B5)", () => {
  beforeEach(() => {
    counters.findBar = 0
    counters.blockEditor = 0
    counters.blockCallbacks = []
    counters.blockInitial = []
    useStore.setState({
      rootPath: "/vault",
      openDoc: null,
      editorMode: "block",
      preferredEditorMode: "block",
      blockModeOverrides: { "/vault/note.md": "pending" },
      loadError: null,
      docRev: 0,
    })
    useStore.getState().openAnalyzedDocument("/vault/note.md", TEXT, "disk")
    // Keep the risky note in block mode so every pane under test is live.
    useStore.getState().overrideBlockModeForCurrentDoc()
  })

  it("EditorPane and the block editor do not re-render per keystroke", async () => {
    render(<EditorPane />)
    await waitFor(() => expect(screen.getByTestId("block-editor")).toBeInTheDocument())
    const paneRenders = counters.findBar
    const editorRenders = counters.blockEditor
    const callback = counters.blockCallbacks.at(-1)!

    for (let i = 0; i < 5; i += 1) {
      act(() => callback(`Body text[^one].${"y".repeat(i + 1)}`))
    }
    expect(useStore.getState().openDoc!.text).toContain("Body text[^one].yyyyy")

    expect(counters.findBar).toBe(paneRenders)
    expect(counters.blockEditor).toBe(editorRenders)
    // The callback the memoized editor holds is stable.
    expect(new Set(counters.blockCallbacks).size).toBe(1)
  })

  it("an external body change that does not bump docRev still reaches the block editor", async () => {
    render(<EditorPane />)
    await waitFor(() => expect(screen.getByTestId("block-editor")).toBeInTheDocument())
    act(() => {
      const doc = useStore.getState().openDoc!
      useStore.getState().editOpenDoc(doc.text.replace("Body text", "Changed elsewhere"))
    })
    expect(counters.blockInitial.at(-1)).toBe("Changed elsewhere[^one].")
  })

  it("the word count follows the text", async () => {
    render(<EditorPane />)
    await waitFor(() => expect(screen.getByText("2 words")).toBeInTheDocument())
    act(() => useStore.getState().editOpenDoc(`${TEXT} two more`))
    await waitFor(() => expect(screen.getByText("4 words")).toBeInTheDocument())
  })

  it("StatusBar re-renders only when the save status changes", () => {
    const commits = commitsOf(<StatusBar />)
    typeChars(1) // clean → queued
    const afterFirst = commits.count
    typeChars(5)
    expect(commits.count).toBe(afterFirst)
    expect(screen.getByText("Unsaved")).toBeInTheDocument()
  })

  it("PropertiesPane does not re-render for body typing", () => {
    const commits = commitsOf(<PropertiesPane />)
    const before = commits.count
    typeChars(5)
    expect(commits.count).toBe(before)
    expect(screen.getByDisplayValue("Note")).toBeInTheDocument()
  })

  it("PropertiesPane edits use the live text, not a stale render", () => {
    commitsOf(<PropertiesPane />)
    // The pane does not re-render for these, so any closure over a rendered
    // `text` would be stale by three characters.
    typeChars(3)
    fireEvent.change(screen.getByDisplayValue("Note"), { target: { value: "Renamed" } })
    const text = useStore.getState().openDoc!.text
    expect(text).toContain("title: Renamed")
    expect(text.endsWith("xxx")).toBe(true)
  })

  it("the compatibility banner does not re-render while the risks are unchanged", () => {
    const commits = commitsOf(<MarkdownCompatibilityBanner />)
    expect(screen.getByRole("status")).toBeInTheDocument()
    const before = commits.count
    typeChars(5)
    expect(commits.count).toBe(before)
  })

  it("the compatibility banner is stable with no document open", () => {
    useStore.setState({ openDoc: null })
    const commits = commitsOf(<MarkdownCompatibilityBanner />)
    const before = commits.count
    act(() => useStore.setState({ docRev: 99 }))
    expect(commits.count).toBe(before)
  })
})
