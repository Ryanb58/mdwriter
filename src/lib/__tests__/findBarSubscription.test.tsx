// @vitest-environment jsdom
import { Profiler } from "react"
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { useStore } from "../store"
import { FindBar } from "../../features/editor/FindBar"
import { useFindState } from "../../features/editor/findState"

/** 1B5: the closed find bar must not re-render for block-mode typing. */
describe("FindBar openDoc subscription", () => {
  beforeEach(() => {
    useStore.setState({ openDoc: null, editorMode: "block", loadError: null, docRev: 0 })
    useStore.getState().openAnalyzedDocument("/vault/note.md", "Body", "disk")
    useFindState.setState({ open: false, lastTarget: null })
  })

  afterEach(() => cleanup())

  function commits() {
    const counter = { count: 0 }
    render(
      <Profiler id="find" onRender={() => { counter.count += 1 }}>
        <FindBar />
      </Profiler>,
    )
    return counter
  }

  it("does not re-render for block-mode keystrokes", () => {
    const counter = commits()
    const before = counter.count
    for (let i = 0; i < 5; i += 1) {
      act(() => useStore.getState().editOpenDoc(`${useStore.getState().openDoc!.text}x`))
    }
    expect(counter.count).toBe(before)
  })

  // 1B6: match computation (and its text subscription) only exists while the
  // bar is open, so a closed bar ignores raw-mode typing too.
  it("does not re-render for raw-mode keystrokes while closed", () => {
    useStore.setState({ editorMode: "raw" })
    const counter = commits()
    const before = counter.count
    act(() => useStore.getState().editOpenDoc("Body changed"))
    expect(counter.count).toBe(before)
  })

  it("still tracks the text in raw mode while open, where its matches come from", () => {
    useStore.setState({ editorMode: "raw" })
    const counter = commits()
    fireEvent.keyDown(document, { key: "f", ctrlKey: true })
    const before = counter.count
    act(() => useStore.getState().editOpenDoc("Body changed"))
    expect(counter.count).toBeGreaterThan(before)
  })
})
