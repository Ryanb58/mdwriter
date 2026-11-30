// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"

const resolveSpy = vi.hoisted(() => ({ calls: 0 }))

vi.mock("../../../lib/wikilinkResolve", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/wikilinkResolve")>()
  return {
    ...actual,
    resolveLinkTarget: (...args: Parameters<typeof actual.resolveLinkTarget>) => {
      resolveSpy.calls++
      return actual.resolveLinkTarget(...args)
    },
  }
})

import {
  linkDecorationPresentation,
  wikilinkCompletion,
  type WikilinkCompletionState,
} from "../wikilinkCM"

const views: EditorView[] = []

afterEach(() => {
  for (const v of views.splice(0)) v.destroy()
  document.body.innerHTML = ""
  vi.restoreAllMocks()
})

function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
}

function setup() {
  const states: Array<WikilinkCompletionState | null> = []
  const completion = wikilinkCompletion((s) => states.push(s))
  const coords = vi
    .spyOn(EditorView.prototype, "coordsAtPos")
    .mockImplementation(function (this: EditorView, pos: number) {
      return { left: pos * 10, right: pos * 10 + 1, top: 5, bottom: 20 }
    })
  const parent = document.createElement("div")
  document.body.appendChild(parent)
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: "", extensions: [completion.extension] }),
  })
  views.push(view)
  const type = (text: string) => {
    const at = view.state.doc.length
    view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length } })
  }
  return { states, completion, coords, view, type }
}

describe("wikilink completion layout reads (1B9)", () => {
  it("measures caret coords in CM's measure phase, not inside the update", async () => {
    const { states, coords, type } = setup()
    coords.mockClear()
    type("[[ab")
    expect(coords).not.toHaveBeenCalled()
    expect(states.filter(Boolean)).toHaveLength(0)

    await nextFrame()
    expect(coords).toHaveBeenCalledTimes(1)
    expect(states.at(-1)).toEqual({
      from: 0,
      to: 4,
      query: "ab",
      coords: { left: 40, top: 5, bottom: 20 },
    })
  })

  it("publishes the new range synchronously while the popup is open", async () => {
    const { states, type } = setup()
    type("[[a")
    await nextFrame()
    type("b")
    // Range/query are current before the frame (Enter must insert over "ab").
    expect(states.at(-1)).toMatchObject({ from: 0, to: 4, query: "ab", coords: { left: 30 } })
    await nextFrame()
    expect(states.at(-1)).toMatchObject({ to: 4, coords: { left: 40 } })
  })

  it("drops a pending measurement once the trigger closes", async () => {
    const { states, type } = setup()
    type("[[a")
    type("]]")
    await nextFrame()
    expect(states.at(-1)).toBeNull()
    expect(states.filter(Boolean)).toHaveLength(0)
  })

  it("drops a pending measurement after dismiss()", async () => {
    const { states, completion, type } = setup()
    type("[[a")
    await nextFrame()
    type("b")
    completion.dismiss()
    await nextFrame()
    expect(states.at(-1)).toBeNull()
  })
})

describe("link decoration resolves each link once (1B8)", () => {
  it("calls resolveLinkTarget a single time per decoration", () => {
    const notes = [{ name: "A", path: "/v/A.md", rel: "A.md" }]
    resolveSpy.calls = 0
    const p = linkDecorationPresentation("A", notes, "cm-wikilink", "MacIntel")
    expect(p.className).toContain("wikilink--resolved")
    expect(resolveSpy.calls).toBe(1)
    resolveSpy.calls = 0
    const q = linkDecorationPresentation("Missing", notes, "cm-wikilink", "MacIntel", true)
    expect(q.className).toContain("wikilink--broken")
    expect(resolveSpy.calls).toBe(1)
  })
})
