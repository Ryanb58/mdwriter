// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { useStore, type OpenDoc } from "../../../lib/store"
import { analyzeDocument } from "../../../lib/documentAnalysis"

// Mock the IPC + side-effect boundary so the hook runs without Tauri.
const renamePath = vi.fn((_from: string, _to: string) => Promise.resolve())
const saveHarness = vi.hoisted(() => ({
  begin: vi.fn(),
  remap: vi.fn(),
  discard: vi.fn(),
  release: vi.fn(),
}))
vi.mock("../../../lib/ipc", () => ({
  ipc: { renamePath: (from: string, to: string) => renamePath(from, to) },
}))
vi.mock("../../tree/treeLoader", () => ({ refreshDirectories: vi.fn(async () => {}) }))
vi.mock("../watcher/useExternalChanges", () => ({ noteSelfWrite: vi.fn() }))
vi.mock("../../../lib/writeDoc", () => ({
  beginOpenDocPathMutation: saveHarness.begin,
}))

import { useAutoRename } from "../useAutoRename"

const VAULT = "/vault"
const UNTITLED = `${VAULT}/untitled.md`

function setDoc(d: Partial<OpenDoc> & { path: string }) {
  const text = d.text ?? ""
  useStore.setState({
    openDoc: {
      dirty: false,
      savedAt: 1,
      text,
      ...analyzeDocument(d.path, text),
      saveStatus: "clean",
      saveError: null,
      diskDigest: null,
      ...d,
    },
    selectedPath: d.path,
    selectedPaths: new Set([d.path]),
  })
}

describe("useAutoRename — keystroke sequence", () => {
  beforeEach(() => {
    renamePath.mockClear()
    renamePath.mockResolvedValue(undefined)
    saveHarness.begin.mockReset()
    saveHarness.remap.mockReset()
    saveHarness.discard.mockReset()
    saveHarness.release.mockReset()
    saveHarness.begin.mockResolvedValue({
      remap: saveHarness.remap,
      discard: saveHarness.discard,
      release: saveHarness.release,
    })
    useStore.setState({
      openDoc: null,
      headingCommittedPath: null,
      selectedPath: null,
      selectedPaths: new Set(),
      settings: { ...useStore.getState().settings, autoRenameFromH1: true },
    })
  })

  // New note as createNewFile seeds it, then the user's edit lands as a new
  // text with the same path (the baseline is taken at open).
  async function openFresh(rerender?: () => void) {
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# ", dirty: false, savedAt: 1 })
    })
    rerender?.()
  }

  it("does NOT rename while the cursor is still on the H1, even with text below it", async () => {
    renderHook(() => useAutoRename())
    await openFresh()
    // `&#8203;` is what a blank paragraph below the heading exports as; the
    // old text-only commit check treated it as "moved past the title".
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# 2026-06\n\n&#8203;\n", dirty: false, savedAt: 2 })
    })
    expect(renamePath).not.toHaveBeenCalled()
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# 2026-06-0\n\nbody", dirty: false, savedAt: 3 })
    })
    expect(renamePath).not.toHaveBeenCalled()
  })

  it("renames once the editor reports the heading committed", async () => {
    renderHook(() => useAutoRename())
    await openFresh()
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# 2026-06-06\n", dirty: false, savedAt: 2 })
    })
    expect(renamePath).not.toHaveBeenCalled()
    await act(async () => {
      useStore.getState().setHeadingCommittedPath(UNTITLED)
    })
    expect(renamePath).toHaveBeenCalledWith(UNTITLED, `${VAULT}/2026-06-06.md`)
    expect(useStore.getState().headingCommittedPath).toBe(`${VAULT}/2026-06-06.md`)
  })

  it("never renames a file opened with its H1 already present (read-only on open)", async () => {
    renderHook(() => useAutoRename())
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# Existing\n\nbody", dirty: false, savedAt: 1 })
      useStore.getState().setHeadingCommittedPath(UNTITLED)
    })
    expect(renamePath).not.toHaveBeenCalled()
  })

  it("does not rename when only the body is edited", async () => {
    renderHook(() => useAutoRename())
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# Existing\n\nbody", dirty: false, savedAt: 1 })
    })
    await act(async () => {
      useStore.getState().setHeadingCommittedPath(UNTITLED)
      setDoc({ path: UNTITLED, text: "# Existing\n\nbody more", dirty: false, savedAt: 2 })
    })
    expect(renamePath).not.toHaveBeenCalled()
  })

  it("does not treat a reused untitled.md as committed after a prior rename", async () => {
    renderHook(() => useAutoRename())
    await openFresh()
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# First\n", dirty: false, savedAt: 2 })
      useStore.getState().setHeadingCommittedPath(UNTITLED)
    })
    expect(renamePath).toHaveBeenCalledWith(UNTITLED, `${VAULT}/first.md`)
    renamePath.mockClear()

    await act(async () => {
      setDoc({ path: UNTITLED, text: "# ", dirty: false, savedAt: 3 })
    })
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# Secon\n", dirty: false, savedAt: 4 })
    })
    expect(renamePath).not.toHaveBeenCalled()
  })

  it("surfaces a non-collision rename error instead of spinning suffixes", async () => {
    renamePath.mockRejectedValueOnce({ kind: "Io", message: "permission denied" })
    renderHook(() => useAutoRename())
    await openFresh()
    await act(async () => {
      useStore.getState().setHeadingCommittedPath(UNTITLED)
      setDoc({ path: UNTITLED, text: "# Doc\n\nbody", dirty: false, savedAt: 2 })
    })
    expect(renamePath).toHaveBeenCalledTimes(1)
  })

  it("retries the next suffix on a real name collision", async () => {
    renamePath.mockRejectedValueOnce({ kind: "Io", message: "destination exists: /vault/doc.md" })
    renderHook(() => useAutoRename())
    await openFresh()
    await act(async () => {
      useStore.getState().setHeadingCommittedPath(UNTITLED)
      setDoc({ path: UNTITLED, text: "# Doc\n\nbody", dirty: false, savedAt: 2 })
    })
    expect(renamePath).toHaveBeenNthCalledWith(1, UNTITLED, `${VAULT}/doc.md`)
    expect(renamePath).toHaveBeenNthCalledWith(2, UNTITLED, `${VAULT}/doc-2.md`)
    expect(saveHarness.remap).toHaveBeenCalledWith(UNTITLED, `${VAULT}/doc-2.md`)
    expect(useStore.getState().openDoc?.path).toBe(`${VAULT}/doc-2.md`)
  })

  it("keeps the .markdown extension", async () => {
    const P = `${VAULT}/untitled.markdown`
    renderHook(() => useAutoRename())
    await act(async () => {
      setDoc({ path: P, text: "# ", dirty: false, savedAt: 1 })
    })
    await act(async () => {
      useStore.getState().setHeadingCommittedPath(P)
      setDoc({ path: P, text: "# Notes\n\nx", dirty: false, savedAt: 2 })
    })
    expect(renamePath).toHaveBeenCalledWith(P, `${VAULT}/notes.markdown`)
  })

  it("renames the note you LEAVE when its edited H1 was never committed", async () => {
    const OTHER = `${VAULT}/other.md`
    const { rerender } = renderHook(() => useAutoRename())
    await openFresh(() => {})
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# Grocery list\n", dirty: true, savedAt: null })
    })
    rerender()
    expect(renamePath).not.toHaveBeenCalled()
    await act(async () => {
      setDoc({ path: OTHER, text: "already named\n", dirty: false, savedAt: 5 })
    })
    rerender()
    // Even though the left note was still dirty in the last snapshot (a
    // sub-500ms switch): the guard flushes it before renaming.
    expect(renamePath).toHaveBeenCalledWith(UNTITLED, `${VAULT}/grocery-list.md`)
  })

  it("does not rename on leave if the H1 was never edited", async () => {
    const OTHER = `${VAULT}/other.md`
    const { rerender } = renderHook(() => useAutoRename())
    await act(async () => {
      setDoc({ path: UNTITLED, text: "# Existing\n", dirty: false, savedAt: 1 })
    })
    rerender()
    await act(async () => {
      setDoc({ path: OTHER, text: "x\n", dirty: false, savedAt: 5 })
    })
    rerender()
    expect(renamePath).not.toHaveBeenCalled()
  })

  it("does not rename a dirty (mid-save) doc even when committed", async () => {
    renderHook(() => useAutoRename())
    await openFresh()
    await act(async () => {
      useStore.getState().setHeadingCommittedPath(UNTITLED)
      setDoc({ path: UNTITLED, text: "# Title\n\nbody", dirty: true, savedAt: 1 })
    })
    expect(renamePath).not.toHaveBeenCalled()
  })

  it("does not rename when the open-path save guard fails", async () => {
    saveHarness.begin.mockRejectedValue(new Error("disk full"))
    renderHook(() => useAutoRename())
    await openFresh()
    await act(async () => {
      useStore.getState().setHeadingCommittedPath(UNTITLED)
      setDoc({ path: UNTITLED, text: "# Title\n\nbody", dirty: false, savedAt: 2 })
    })
    expect(saveHarness.begin).toHaveBeenCalledWith([UNTITLED])
    expect(renamePath).not.toHaveBeenCalled()
  })
})
