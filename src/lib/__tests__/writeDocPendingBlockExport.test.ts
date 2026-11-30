import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 1B2 follow-up: BlockEditor debounces its markdown export by 200ms, so
// `openDoc.text` can trail the last keystrokes. Every save gate must emit the
// pending export first. These tests drive the real coordinator with a
// registered pending export that behaves like BlockEditor's `flushExport`
// (synchronously calls `editOpenDoc` with the final markdown).

const harness = vi.hoisted(() => ({
  writeFile: vi.fn(),
  readFile: vi.fn(),
  noteSelfWrite: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock("../ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc")>()
  return {
    ...actual,
    ipc: { writeFile: harness.writeFile, readFile: harness.readFile },
  }
})
vi.mock("../../features/watcher/useExternalChanges", () => ({
  noteSelfWrite: harness.noteSelfWrite,
}))
vi.mock("../toast", () => ({ showToast: harness.showToast }))

import { useStore } from "../store"
import {
  beginOpenDocPathMutation,
  flushOpenDocSave,
  resetSaveCoordinatorForTests,
  retryOpenDocSave,
} from "../writeDoc"
import {
  flushPendingBlockExports,
  registerPendingExportFlush,
} from "../../features/editor/blockEditorHydration"

const PATH = "/vault/note.md"

let unregister: (() => void) | null = null

/** A pending block export holding `text`, as BlockEditor would after typing. */
function pendingExport(text: string) {
  const state = { pending: true, calls: 0 }
  unregister?.()
  unregister = registerPendingExportFlush(() => {
    state.calls += 1
    if (!state.pending) return
    state.pending = false
    useStore.getState().editOpenDoc(text)
  })
  return state
}

describe("save gates flush the debounced block export (1B2)", () => {
  beforeEach(() => {
    resetSaveCoordinatorForTests()
    harness.writeFile.mockReset()
    harness.writeFile.mockResolvedValue("digest-after")
    harness.noteSelfWrite.mockReset()
    useStore.getState().openAnalyzedDocument(PATH, "initial", "disk", "digest-0")
  })

  afterEach(() => {
    unregister?.()
    unregister = null
    resetSaveCoordinatorForTests()
  })

  it("flushOpenDocSave writes keystrokes still inside the export debounce", async () => {
    // Doc is clean in the store: without the flush there would be nothing to save.
    const pending = pendingExport("typed the last word")
    expect(useStore.getState().openDoc?.dirty).toBe(false)

    const done = flushOpenDocSave()
    // The export is emitted synchronously, before the first await.
    expect(pending.pending).toBe(false)
    expect(useStore.getState().openDoc?.text).toBe("typed the last word")
    await done

    expect(harness.writeFile).toHaveBeenCalledTimes(1)
    expect(harness.writeFile).toHaveBeenCalledWith(PATH, "typed the last word", "digest-0")
    expect(harness.noteSelfWrite).toHaveBeenCalledWith(PATH)
    expect(useStore.getState().openDoc).toMatchObject({
      dirty: false,
      saveStatus: "clean",
      diskDigest: "digest-after",
    })
  })

  it("supersedes an older dirty buffer with the pending export's final text", async () => {
    useStore.getState().editOpenDoc("typed the")
    pendingExport("typed the last word")

    await flushOpenDocSave(PATH)

    expect(harness.writeFile).toHaveBeenCalledTimes(1)
    expect(harness.writeFile).toHaveBeenCalledWith(PATH, "typed the last word", "digest-0")
  })

  it("does not write twice: a second flush after the export settled is a no-op", async () => {
    const pending = pendingExport("final")
    await flushOpenDocSave()
    await flushOpenDocSave()
    await flushOpenDocSave(PATH)

    expect(harness.writeFile).toHaveBeenCalledTimes(1)
    // The registry was consulted each time but only emitted once.
    expect(pending.calls).toBeGreaterThanOrEqual(3)
  })

  it("does nothing when no export is pending and the doc is clean", async () => {
    await flushOpenDocSave()
    expect(harness.writeFile).not.toHaveBeenCalled()
  })

  it("beginOpenDocPathMutation saves pending keystrokes before the path changes", async () => {
    pendingExport("renamed after typing")

    const guard = await beginOpenDocPathMutation([PATH])

    expect(harness.writeFile).toHaveBeenCalledTimes(1)
    expect(harness.writeFile).toHaveBeenCalledWith(PATH, "renamed after typing", "digest-0")
    guard.release()
  })

  it("retryOpenDocSave retries with the pending export's text", async () => {
    harness.writeFile.mockRejectedValueOnce(new Error("disk full"))
    useStore.getState().editOpenDoc("first")
    await expect(flushOpenDocSave(PATH)).rejects.toThrow("disk full")

    pendingExport("first and more")
    await retryOpenDocSave()

    expect(harness.writeFile).toHaveBeenLastCalledWith(PATH, "first and more", "digest-0")
  })

  it("a throwing export flush does not block the save it precedes", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const stopThrowing = registerPendingExportFlush(() => {
      throw new Error("export exploded")
    })
    pendingExport("still saved")
    try {
      expect(() => flushPendingBlockExports()).not.toThrow()
      await flushOpenDocSave()
      expect(harness.writeFile).toHaveBeenCalledWith(PATH, "still saved", "digest-0")
    } finally {
      stopThrowing()
      error.mockRestore()
    }
  })
})
