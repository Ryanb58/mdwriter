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
}))
vi.mock("../useRawImagePaste", () => ({ useRawImagePaste: () => {} }))
vi.mock("../useLinkActivation", () => ({ useLinkActivation: () => {} }))

import { RawEditor } from "../RawEditor"
import { rebuildLinkDecorations } from "../wikilinkCM"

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

/** Spy on the CM `Text#toString` that flattens the whole document. */
function spyDocToString(view: EditorView) {
  let proto: object | null = Object.getPrototypeOf(view.state.doc)
  while (proto && !Object.prototype.hasOwnProperty.call(proto, "toString")) {
    proto = Object.getPrototypeOf(proto)
  }
  if (!proto || proto === Object.prototype) throw new Error("Text#toString not found")
  return vi.spyOn(proto as { toString(): string }, "toString")
}

function flushFrames() {
  return act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
  })
}

describe("RawEditor on a real CodeMirror view", () => {
  beforeEach(() => {
    notes.loaded = []
    useStore.setState({
      openDoc: null,
      pendingScroll: null,
      pendingCursorAtEnd: null,
      editorSelection: null,
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    document.body.innerHTML = ""
  })

  it("flattens the document once per keystroke and skips the store echo (1B7)", () => {
    let value = "# Note"
    const onChange = vi.fn((next: string) => { value = next })
    const { container, rerender } = render(<RawEditor value={value} onChange={onChange} />)
    const view = viewOf(container)
    const toString = spyDocToString(view)

    type(view, "!")
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenLastCalledWith("# Note!")
    const afterKeystroke = toString.mock.calls.length
    expect(afterKeystroke).toBe(1)

    // The store echoes the emitted text back as the new `value`.
    rerender(<RawEditor value={value} onChange={onChange} />)
    expect(toString.mock.calls.length).toBe(afterKeystroke)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it("always calls the latest onChange without rebuilding the view", () => {
    const first = vi.fn()
    const second = vi.fn()
    const { container, rerender } = render(<RawEditor value="a" onChange={first} />)
    const view = viewOf(container)
    rerender(<RawEditor value="a" onChange={second} />)
    expect(viewOf(container)).toBe(view)

    type(view, "b")
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith("ab")
  })

  it("applies an external value change without echoing it back through onChange", () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<RawEditor value="old" onChange={onChange} />)
    const view = viewOf(container)

    rerender(<RawEditor value="new text from disk" onChange={onChange} />)
    expect(view.state.doc.toString()).toBe("new text from disk")
    expect(onChange).not.toHaveBeenCalled()

    // After an external sync, typing still emits normally.
    type(view, "!")
    expect(onChange).toHaveBeenCalledWith("new text from disk!")
  })

  it("reuses the view across docRev changes but resets undo history (4.S17)", () => {
    useStore.setState({ openDoc: { path: "/vault/a.md" } as never })
    const onChange = vi.fn()
    const { container, rerender } = render(
      <RawEditor value="first note" onChange={onChange} docRev={1} />,
    )
    const view = viewOf(container)
    const editorDom = view.dom
    type(view, " edited")
    expect(undoDepth(view.state)).toBeGreaterThan(0)

    useStore.setState({ openDoc: { path: "/vault/b.md" } as never })
    rerender(<RawEditor value="second note" onChange={onChange} docRev={2} />)

    expect(viewOf(container)).toBe(view)
    expect(container.querySelector(".cm-editor")).toBe(editorDom)
    expect(container.querySelectorAll(".cm-editor")).toHaveLength(1)
    expect(view.state.doc.toString()).toBe("second note")
    expect(undoDepth(view.state)).toBe(0)
    let undid = true
    act(() => { undid = undo(view) })
    expect(undid).toBe(false)
    expect(view.state.doc.toString()).toBe("second note")

    // Exactly one listener fires per edit after the swap (none leaked).
    onChange.mockClear()
    type(view, "!")
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith("second note!")
  })

  it("keeps an external value change applying after a docRev reset", () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<RawEditor value="a" onChange={onChange} docRev={1} />)
    rerender(<RawEditor value="b" onChange={onChange} docRev={2} />)
    rerender(<RawEditor value="c" onChange={onChange} docRev={2} />)
    expect(viewOf(container).state.doc.toString()).toBe("c")
    expect(onChange).not.toHaveBeenCalled()
  })

  it("does not steal focus from the AI composer on a reload (4.S2)", async () => {
    useStore.setState({ openDoc: { path: "/vault/a.md" } as never })
    const composer = document.createElement("textarea")
    document.body.appendChild(composer)
    const onChange = vi.fn()
    const { container, rerender } = render(<RawEditor value="a" onChange={onChange} docRev={1} />)
    const view = viewOf(container)
    await flushFrames()

    composer.focus()
    expect(document.activeElement).toBe(composer)
    rerender(<RawEditor value="a reloaded" onChange={onChange} docRev={2} />)
    await flushFrames()
    expect(document.activeElement).toBe(composer)
    expect(view.hasFocus).toBe(false)
  })

  it("does not steal focus from a focused input when it mounts (4.S2)", async () => {
    const properties = document.createElement("input")
    document.body.appendChild(properties)
    properties.focus()
    render(<RawEditor value="a" onChange={vi.fn()} />)
    await flushFrames()
    expect(document.activeElement).toBe(properties)
  })

  it("still takes focus after a buffer swap when nothing else owns it", async () => {
    const button = document.createElement("button")
    document.body.appendChild(button)
    const onChange = vi.fn()
    const { container, rerender } = render(<RawEditor value="a" onChange={onChange} docRev={1} />)
    await flushFrames()
    button.focus()
    rerender(<RawEditor value="b" onChange={onChange} docRev={2} />)
    await flushFrames()
    expect(container.querySelector(".cm-content")).toBe(document.activeElement)
  })

  it("skips the redundant decoration rebuild on mount but rebuilds when notes change (1B8)", () => {
    const dispatch = vi.spyOn(EditorView.prototype, "dispatch")
    const onChange = vi.fn()
    const { rerender } = render(<RawEditor value="[[A]]" onChange={onChange} />)
    const rebuilds = () =>
      dispatch.mock.calls.filter(([spec]) => {
        const effects = (spec as { effects?: unknown })?.effects
        const list = Array.isArray(effects) ? effects : effects ? [effects] : []
        return list.some((e) => (e as { is?: (t: unknown) => boolean }).is?.(rebuildLinkDecorations))
      }).length
    expect(rebuilds()).toBe(0)

    rerender(<RawEditor value="[[A]]" onChange={onChange} />)
    expect(rebuilds()).toBe(0)

    notes.loaded = [{ name: "A", path: "/vault/A.md", rel: "A.md" }]
    rerender(<RawEditor value="[[A]]" onChange={onChange} />)
    expect(rebuilds()).toBe(1)
  })

  it("installs syntax highlighting and active-line highlighting (5.3-c)", () => {
    const { container } = render(<RawEditor value={"# Title\n\nSome *em* text"} onChange={vi.fn()} />)
    const view = viewOf(container)
    act(() => view.dispatch({ selection: { anchor: 2 } }))
    expect(container.querySelector(".cm-activeLine")).not.toBeNull()
    expect(container.querySelector(".cm-activeLineGutter")).not.toBeNull()
    // The heading line gets a highlight class from the HighlightStyle.
    const heading = container.querySelector(".cm-line")
    expect(heading?.querySelector("span[class]")).not.toBeNull()
  })
})
