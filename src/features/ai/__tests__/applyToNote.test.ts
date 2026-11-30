import { beforeEach, describe, expect, it } from "vitest"
import { useStore } from "../../../lib/store"
import { applyToOpenDoc, previewApply } from "../applyToNote"
import { registerPendingExportFlush } from "../../editor/blockEditorHydration"

function seedDoc(raw: string) {
  useStore.getState().openAnalyzedDocument("/vault/note.md", raw, "disk")
  useStore.setState({ docRev: 0, editorSelection: null })
}

describe("applyToOpenDoc", () => {
  beforeEach(() => {
    useStore.setState({
      openDoc: null,
      editorSelection: null,
      docRev: 0,
      loadError: null,
    })
  })

  it("replaces the whole document and bumps docRev", () => {
    seedDoc("old content")
    const result = applyToOpenDoc({ kind: "replace-all", markdown: "fresh" })
    expect(result).toEqual({ ok: true })
    expect(useStore.getState().openDoc?.text).toBe("fresh")
    expect(useStore.getState().openDoc?.dirty).toBe(true)
    expect(useStore.getState().docRev).toBe(1)
  })

  it("appends with separator", () => {
    seedDoc("# top\n\nbody")
    applyToOpenDoc({ kind: "append", markdown: "extra" })
    expect(useStore.getState().openDoc?.text).toBe("# top\n\nbody\n\nextra")
  })

  it("appends without a doubled trailing newline", () => {
    seedDoc("body\n")
    applyToOpenDoc({ kind: "append", markdown: "extra" })
    expect(useStore.getState().openDoc?.text).toBe("body\n\nextra")
  })

  it("refuses replace-selection without a selection", () => {
    seedDoc("hello world")
    const result = applyToOpenDoc({ kind: "replace-selection", markdown: "x" })
    expect(result).toEqual({ ok: false, reason: "No selection to replace." })
  })

  it("replaces the first occurrence of the selection text", () => {
    seedDoc("hello world. hello again.")
    useStore.setState({
      editorSelection: { text: "hello", sourcePath: "/vault/note.md", attached: true },
    })
    applyToOpenDoc({ kind: "replace-selection", markdown: "hi" })
    expect(useStore.getState().openDoc?.text).toBe("hi world. hello again.")
  })

  it("reports when the selection no longer matches", () => {
    seedDoc("only this")
    useStore.setState({
      editorSelection: { text: "absent", sourcePath: "/vault/note.md", attached: true },
    })
    const result = applyToOpenDoc({ kind: "replace-selection", markdown: "x" })
    expect(result.ok).toBe(false)
  })

  it("refuses when no document is open", () => {
    useStore.setState({ openDoc: null })
    const result = applyToOpenDoc({ kind: "replace-all", markdown: "x" })
    expect(result).toEqual({ ok: false, reason: "No document is open." })
  })

  it("refuses to mutate a retained note while another file has a load error", () => {
    seedDoc("retained content")
    useStore.setState({
      loadError: { path: "/vault/unreadable.md", message: "permission denied" },
    })

    const result = applyToOpenDoc({ kind: "replace-all", markdown: "replacement" })

    expect(result).toEqual({
      ok: false,
      reason: "Resolve the file load error before editing this note.",
    })
    expect(useStore.getState().openDoc?.text).toBe("retained content")
    expect(useStore.getState().openDoc?.dirty).toBe(false)
  })

  it("skips docRev bump when content is unchanged", () => {
    seedDoc("same")
    const result = applyToOpenDoc({ kind: "replace-all", markdown: "same" })
    expect(result).toEqual({ ok: true })
    expect(useStore.getState().docRev).toBe(0)
  })

  it("reanalyzes assistant edits through the canonical content action", () => {
    seedDoc("safe")

    applyToOpenDoc({ kind: "replace-all", markdown: "risky[^one]" })

    expect(useStore.getState().openDoc).toMatchObject({
      dirty: true,
      saveStatus: "queued",
      saveError: null,
      markdownRisks: [{ code: "footnote", label: "footnotes" }],
    })
  })
})

describe("previewApply", () => {
  beforeEach(() => {
    useStore.setState({
      openDoc: null,
      editorSelection: null,
      docRev: 0,
      loadError: null,
    })
  })

  it("returns before/after without mutating the store", () => {
    seedDoc("hello world")
    const preview = previewApply({ kind: "replace-all", markdown: "new" })
    expect(preview).toEqual({ before: "hello world", after: "new" })
    expect(useStore.getState().openDoc?.text).toBe("hello world")
  })

  it("does not preview a retained note while another file has a load error", () => {
    seedDoc("retained content")
    useStore.setState({
      loadError: { path: "/vault/unreadable.md", message: "permission denied" },
    })

    expect(previewApply({ kind: "replace-all", markdown: "new" })).toBeNull()
  })
})

describe("applyToOpenDoc with a pending block-editor export (1B2)", () => {
  beforeEach(() => {
    useStore.setState({
      openDoc: null,
      editorSelection: null,
      docRev: 0,
      loadError: null,
    })
  })

  it("emits the debounced export before reading the body, so the last keystrokes survive", () => {
    seedDoc("# top\n\nbody")
    let pending = true
    const unregister = registerPendingExportFlush(() => {
      if (!pending) return
      pending = false
      useStore.getState().editOpenDoc("# top\n\nbody typed just now")
    })
    try {
      applyToOpenDoc({ kind: "append", markdown: "extra" })
    } finally {
      unregister()
    }
    expect(pending).toBe(false)
    expect(useStore.getState().openDoc?.text).toBe("# top\n\nbody typed just now\n\nextra")
    expect(useStore.getState().docRev).toBe(1)
  })
})
