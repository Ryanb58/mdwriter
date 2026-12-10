// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EditorView } from "@codemirror/view"
import { undo, undoDepth } from "@codemirror/commands"
import { useStore } from "../../../lib/store"
import type { VaultNote } from "../../../lib/vaultNotes"

const notes = vi.hoisted(() => ({ loaded: [] as VaultNote[] }))

vi.mock("../../../lib/vaultNotes", () => ({
  useLoadedVaultNotes: () => notes.loaded,
  useOnDemandVaultNotes: () => ({ notes: [], status: "idle", error: null }),
  fetchVaultNotes: async () => [],
}))
vi.mock("../useRawImagePaste", () => ({ useRawImagePaste: () => {} }))
vi.mock("../useLinkActivation", () => ({ useLinkActivation: () => {} }))
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => `asset://${p}` }))
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: async () => "" }))

import { ProsemarkEditor } from "../ProsemarkEditor"

// jsdom lacks layout APIs CodeMirror measures with.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] })
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = emptyRects as never
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = (() => new DOMRect()) as never
}

function viewOf(container: HTMLElement): EditorView {
  const dom = container.querySelector<HTMLElement>(".cm-editor")
  if (!dom) throw new Error("no CodeMirror editor mounted")
  const view = EditorView.findFromDOM(dom)
  if (!view) throw new Error("no view for editor DOM")
  return view
}

function type(view: EditorView, text: string) {
  const at = view.state.doc.length
  act(() => {
    view.dispatch({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
      userEvent: "input.type",
    })
  })
}

function flushFrames() {
  return act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
  })
}

describe("ProsemarkEditor", () => {
  beforeEach(() => {
    notes.loaded = []
    useStore.setState({
      openDoc: { path: "/vault/a.md" } as never,
      pendingScroll: null,
      pendingCursorAtEnd: null,
      editorSelection: null,
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    document.body.innerHTML = ""
  })

  it("mounts .cm-editor inside .prosemark-editor", () => {
    const { container } = render(<ProsemarkEditor value="# Hi" onChange={vi.fn()} />)
    const root = container.querySelector(".prosemark-editor")
    expect(root).not.toBeNull()
    expect(root!.className).toBe("prosemark-editor relative h-full overflow-auto")
    expect(root!.querySelector(".cm-editor")).not.toBeNull()
  })

  it("emits onChange on user edits", () => {
    const onChange = vi.fn()
    const { container } = render(<ProsemarkEditor value="a" onChange={onChange} />)
    type(viewOf(container), "b")
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith("ab")
  })

  it("applies external value updates without echoing", () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<ProsemarkEditor value="old" onChange={onChange} />)
    const view = viewOf(container)
    rerender(<ProsemarkEditor value="from disk" onChange={onChange} />)
    expect(view.state.doc.toString()).toBe("from disk")
    expect(onChange).not.toHaveBeenCalled()
    type(view, "!")
    expect(onChange).toHaveBeenCalledWith("from disk!")
  })

  it("reuses the view across docRev swaps and resets undo history", () => {
    const onChange = vi.fn()
    const { container, rerender } = render(
      <ProsemarkEditor value="first" onChange={onChange} docRev={1} />,
    )
    const view = viewOf(container)
    const dom = view.dom
    type(view, " edited")
    expect(undoDepth(view.state)).toBeGreaterThan(0)

    useStore.setState({ openDoc: { path: "/vault/b.md" } as never })
    rerender(<ProsemarkEditor value="second" onChange={onChange} docRev={2} />)

    expect(viewOf(container)).toBe(view)
    expect(container.querySelector(".cm-editor")).toBe(dom)
    expect(container.querySelectorAll(".cm-editor")).toHaveLength(1)
    expect(view.state.doc.toString()).toBe("second")
    expect(undoDepth(view.state)).toBe(0)
    let undid = true
    act(() => { undid = undo(view) })
    expect(undid).toBe(false)

    onChange.mockClear()
    type(view, "!")
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith("second!")
  })

  it("reports non-empty selections to the store", () => {
    const { container } = render(<ProsemarkEditor value="hello world" onChange={vi.fn()} />)
    const view = viewOf(container)
    act(() => view.dispatch({ selection: { anchor: 0, head: 5 } }))
    expect(useStore.getState().editorSelection).toMatchObject({
      text: "hello",
      sourcePath: "/vault/a.md",
    })
    act(() => view.dispatch({ selection: { anchor: 2 } }))
    expect(useStore.getState().editorSelection).toBeNull()
  })

  it("highlights the match for a find-raw pendingScroll", async () => {
    const { container } = render(<ProsemarkEditor value="alpha beta gamma" onChange={vi.fn()} />)
    act(() => {
      useStore.setState({
        pendingScroll: { kind: "find-raw", path: "/vault/a.md", from: 6, to: 10, requestId: 1 },
      })
    })
    await flushFrames()
    const hit = container.querySelector(".cm-find-match-exact")
    expect(hit?.textContent).toBe("beta")
  })

  it("scrolls on vault-reveal (offsetting frontmatter lines) and clears pendingScroll", async () => {
    const { container } = render(
      <ProsemarkEditor value={"one\ntwo\nthree needle\nfour"} onChange={vi.fn()} frontmatterLines={3} />,
    )
    act(() => {
      useStore.setState({
        pendingScroll: {
          kind: "vault-reveal",
          path: "/vault/a.md",
          line: 6, // 6 - 3 = body line 3
          matchText: "needle",
          occurrence: 0,
          caseSensitive: true,
        },
      })
    })
    await flushFrames()
    expect(useStore.getState().pendingScroll).toBeNull()
    const view = viewOf(container)
    const sel = view.state.selection.main
    // Caret lands at the start of the match on body line 3 (6 - 3 frontmatter lines).
    expect(sel.head).toBe("one\ntwo\nthree ".length)
  })

  it("moves the caret to the end for pendingCursorAtEnd and clears the flag", async () => {
    const { container } = render(<ProsemarkEditor value="# " onChange={vi.fn()} />)
    act(() => {
      useStore.setState({ pendingCursorAtEnd: "/vault/a.md" })
    })
    await flushFrames()
    const view = viewOf(container)
    expect(view.state.selection.main.head).toBe(2)
    expect(useStore.getState().pendingCursorAtEnd).toBeNull()
  })
})
