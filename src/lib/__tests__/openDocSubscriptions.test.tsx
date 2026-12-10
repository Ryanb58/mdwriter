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
  editorCallbacks: [] as Array<(body: string) => void>,
  editorValues: [] as string[],
}))

vi.mock("../../features/editor/useOpenFile", () => ({ useOpenFile: () => ({ retry: () => {} }) }))
vi.mock("../../features/editor/useAutoSave", () => ({ useAutoSave: () => {} }))
vi.mock("../../features/editor/useAutoRename", () => ({ useAutoRename: () => {} }))
vi.mock("../../features/editor/ProsemarkEditor", () => ({
  ProsemarkEditor: ({
    onChange,
    value,
  }: {
    onChange: (body: string) => void
    value: string
  }) => {
    counters.editorCallbacks.push(onChange)
    counters.editorValues.push(value)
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

const TEXT = "---\ntitle: Note\n---\n\nBody text[^one]."

function typeChars(count: number) {
  for (let i = 0; i < count; i += 1) {
    act(() => {
      const doc = useStore.getState().openDoc!
      useStore.getState().editOpenDoc(`${doc.text}x`)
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
    counters.editorCallbacks = []
    counters.editorValues = []
    useStore.setState({
      rootPath: "/vault",
      openDoc: null,
      editorMode: "block",
      preferredEditorMode: "block",
      loadError: null,
      docRev: 0,
    })
    useStore.getState().openAnalyzedDocument("/vault/note.md", TEXT, "disk")
  })

  it("body edits reach the block editor without re-rendering EditorPane", async () => {
    render(<EditorPane />)
    await waitFor(() => expect(screen.getByTestId("block-editor")).toBeInTheDocument())
    const paneRenders = counters.findBar
    const callback = counters.editorCallbacks.at(-1)!

    for (let i = 0; i < 5; i += 1) {
      act(() => callback(`Body text[^one].${"y".repeat(i + 1)}`))
    }
    expect(useStore.getState().openDoc!.text).toContain("Body text[^one].yyyyy")

    expect(counters.findBar).toBe(paneRenders)
    expect(counters.editorValues.at(-1)).toBe("Body text[^one].yyyyy")
    expect(new Set(counters.editorCallbacks).size).toBe(1)
  })

  it("an external body change that does not bump docRev still reaches the block editor", async () => {
    render(<EditorPane />)
    await waitFor(() => expect(screen.getByTestId("block-editor")).toBeInTheDocument())
    act(() => {
      const doc = useStore.getState().openDoc!
      useStore.getState().editOpenDoc(doc.text.replace("Body text", "Changed elsewhere"))
    })
    expect(counters.editorValues.at(-1)).toBe("Changed elsewhere[^one].")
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
})
