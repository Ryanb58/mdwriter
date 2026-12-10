// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { scrollViewToMatch } from "../scrollViewToMatch"

const views: EditorView[] = []

function viewWith(doc: string): EditorView {
  const parent = document.createElement("div")
  document.body.appendChild(parent)
  const view = new EditorView({ parent, state: EditorState.create({ doc }) })
  views.push(view)
  return view
}

afterEach(() => {
  for (const v of views.splice(0)) v.destroy()
  document.body.innerHTML = ""
})

describe("scrollViewToMatch (4.C4 JS side)", () => {
  it("returns the n-th case-insensitive match and puts the caret there", () => {
    const view = viewWith("Alpha beta ALPHA gamma alpha")
    expect(scrollViewToMatch(view, "alpha", 1, 1)).toEqual({ from: 11, to: 16 })
    expect(view.state.selection.main.head).toBe(11)
  })

  it("puts the caret at the first exact-case match when requested", () => {
    const view = viewWith("foo Foo")
    expect(scrollViewToMatch(view, "Foo", 0, 1, { caseSensitive: true })).toEqual({ from: 4, to: 7 })
    expect(view.state.selection.main.head).toBe(4)
  })

  it("uses original-document offsets when lower-casing changes length", () => {
    // "İ" lower-cases to two UTF-16 units ("i̇"); the old indexOf-on-folded
    // walk shifted every later match by one.
    const doc = "İstanbul and naïve text, then needle here"
    const view = viewWith(doc)
    const hit = scrollViewToMatch(view, "needle", 0, 1)
    expect(hit).not.toBeNull()
    expect(doc.slice(hit!.from, hit!.to)).toBe("needle")
    expect(view.state.selection.main.head).toBe(doc.indexOf("needle"))
  })

  it("matches a needle whose folded form differs in length", () => {
    const doc = "a İ b"
    const view = viewWith(doc)
    const hit = scrollViewToMatch(view, "İ", 0, 1)
    expect(hit).toEqual({ from: 2, to: 3 })
  })

  it("settles on the last match when fewer occurrences exist, else returns null", () => {
    const view = viewWith("x foo y foo z")
    expect(scrollViewToMatch(view, "foo", 7, 1)).toEqual({ from: 8, to: 11 })
    expect(scrollViewToMatch(view, "absent", 0, 1)).toBeNull()
    expect(scrollViewToMatch(view, "", 0, 1)).toBeNull()
  })
})
