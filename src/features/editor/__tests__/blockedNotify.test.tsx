// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const notify = vi.hoisted(() => vi.fn())

vi.mock("../MarkdownCompatibilityBanner", () => ({
  MarkdownCompatibilityBanner: () => null,
  notifyBlockViewBlocked: notify,
}))
vi.mock("../useOpenFile", () => ({ useOpenFile: () => ({ retry: vi.fn() }) }))
vi.mock("../useAutoSave", () => ({ useAutoSave: () => {} }))
vi.mock("../useAutoRename", () => ({ useAutoRename: () => {} }))
vi.mock("../BlockEditor", () => ({ BlockEditor: () => <div data-testid="block-editor" /> }))
vi.mock("../RawEditor", () => ({ RawEditor: () => <div data-testid="raw-editor" /> }))
vi.mock("../FindBar", () => ({ FindBar: () => null }))

import { useStore } from "../../../lib/store"
import { EditorPane } from "../EditorPane"
import { useEditorMode } from "../useEditorMode"

function reset() {
  notify.mockClear()
  useStore.setState({
    rootPath: "/vault",
    openDoc: null,
    editorMode: "block",
    preferredEditorMode: "block",
    loadError: null,
    blockModeOverrides: {},
    focusMode: false,
  })
}

describe("notifyBlockViewBlocked wiring (5.3-j)", () => {
  beforeEach(reset)

  it("fires when the segmented Block button is refused", async () => {
    useStore.getState().openAnalyzedDocument("/vault/risky.md", "A footnote[^one].", "disk")
    render(<EditorPane />)
    await screen.findByTestId("raw-editor")
    fireEvent.click(screen.getByTitle("Block view (⌘E)"))
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it("does not fire when the Block button succeeds", async () => {
    useStore.getState().openAnalyzedDocument("/vault/safe.md", "# Safe", "disk")
    useStore.setState({ editorMode: "raw" })
    render(<EditorPane />)
    await screen.findByTestId("raw-editor")
    fireEvent.click(screen.getByTitle("Block view (⌘E)"))
    expect(notify).not.toHaveBeenCalled()
    expect(useStore.getState().editorMode).toBe("block")
  })

  it("fires when the ⌘E toggle to block is refused, not for toggling to raw", () => {
    useStore.getState().openAnalyzedDocument("/vault/risky.md", "A footnote[^one].", "disk")
    const { result } = renderHook(() => useEditorMode())
    // risky doc opens raw: toggle → block is blocked
    let outcome: string | undefined
    act(() => { outcome = result.current.toggle() })
    expect(outcome).toBe("blocked")
    expect(notify).toHaveBeenCalledTimes(1)

    notify.mockClear()
    useStore.getState().openAnalyzedDocument("/vault/safe.md", "# Safe", "disk")
    useStore.setState({ editorMode: "block" })
    act(() => { result.current.toggle() })
    expect(useStore.getState().editorMode).toBe("raw")
    expect(notify).not.toHaveBeenCalled()
  })
})
