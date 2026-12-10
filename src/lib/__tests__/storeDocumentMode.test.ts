import { beforeEach, describe, expect, it } from "vitest"
import { useStore } from "../store"
import { fingerprintDocument } from "../documentAnalysis"

describe("document analysis store transitions", () => {
  beforeEach(() => {
    useStore.setState({
      rootPath: "/vault",
      openDoc: null,
      editorMode: "block",
      preferredEditorMode: "block",
      loadError: null,
      editorSelection: null,
    })
  })

  it.each(["raw", "block"] as const)("opens a document in preferred %s mode", (mode) => {
    useStore.setState({ preferredEditorMode: mode, editorMode: mode === "raw" ? "block" : "raw" })
    const text = "A footnote[^one]."
    const snapshots: Array<{ text: string | undefined; mode: string }> = []
    const unsubscribe = useStore.subscribe((state) => {
      snapshots.push({ text: state.openDoc?.text, mode: state.editorMode })
    })

    useStore.getState().openAnalyzedDocument("/vault/note.md", text, "disk")
    unsubscribe()

    expect(snapshots).toEqual([{ text, mode }])
  })

  it("advances the editor revision for every loaded or externally replaced buffer", () => {
    useStore.setState({ docRev: 8 })

    useStore.getState().openAnalyzedDocument("/vault/a.md", "Same body", "disk")
    expect(useStore.getState().docRev).toBe(9)

    useStore.getState().openAnalyzedDocument("/vault/b.md", "Same body", "disk")
    expect(useStore.getState().docRev).toBe(10)

    useStore.getState().openAnalyzedDocument("/vault/b.md", "", "external")
    expect(useStore.getState().docRev).toBe(11)
  })

  it("reanalyzes local edits, queues saving, and clears save errors", () => {
    useStore.getState().openAnalyzedDocument("/vault/note.md", "Body", "disk")
    useStore.getState().patchOpenDoc({ saveStatus: "error", saveError: "disk full" })
    const text = '---\ntitle: "bad\\q"\n---\nBody'

    useStore.getState().editOpenDoc(text)

    expect(useStore.getState().openDoc).toMatchObject({
      text,
      parseError: expect.stringMatching(/escape/i),
      contentFingerprint: fingerprintDocument(text),
      dirty: true,
      saveStatus: "queued",
      saveError: null,
    })
    expect(useStore.getState().editorMode).toBe("block")
  })

  it("does not downgrade an in-flight save when editing", () => {
    useStore.getState().openAnalyzedDocument("/vault/note.md", "Body", "disk")
    useStore.getState().patchOpenDoc({ saveStatus: "saving" })

    useStore.getState().editOpenDoc("Edited")

    expect(useStore.getState().openDoc?.saveStatus).toBe("saving")
  })

  it("updates both modes on a mode request without editing the buffer", () => {
    useStore.getState().openAnalyzedDocument("/vault/note.md", "A footnote[^one].", "disk")
    const original = useStore.getState().openDoc
    const revision = useStore.getState().docRev

    useStore.getState().requestEditorMode("raw")

    expect(useStore.getState()).toMatchObject({
      preferredEditorMode: "raw",
      editorMode: "raw",
      docRev: revision,
    })
    expect(useStore.getState().openDoc).toBe(original)
  })

  it("opens each document with clean save metadata", () => {
    useStore.getState().openAnalyzedDocument("/vault/note.md", "Body", "disk")

    expect(useStore.getState().openDoc).toMatchObject({
      dirty: false,
      savedAt: null,
      saveStatus: "clean",
      saveError: null,
    })
  })
})
