// @vitest-environment jsdom
import { act, render, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const saveHarness = vi.hoisted(() => ({ flushOpenDocSave: vi.fn() }))
vi.mock("../../../lib/ipc", () => ({ ipc: { readFile: vi.fn() } }))
vi.mock("../../../lib/writeDoc", () => ({ flushOpenDocSave: saveHarness.flushOpenDocSave }))

import { ipc } from "../../../lib/ipc"
import type { FileSnapshot } from "../../../lib/ipc"
import { useStore } from "../../../lib/store"
import { useOpenFile } from "../useOpenFile"

const readFile = vi.mocked(ipc.readFile)

function Harness() {
  useOpenFile()
  return null
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

/** What each flushOpenDocSave call would have written: path + the live
 *  buffer text at call time. The mock "saves" by marking the doc clean. */
let saves: Array<{ path: string; text: string | undefined }> = []
let order: string[] = []

beforeEach(() => {
  readFile.mockReset()
  saves = []
  order = []
  saveHarness.flushOpenDocSave.mockReset()
  saveHarness.flushOpenDocSave.mockImplementation(async (path: string) => {
    const doc = useStore.getState().openDoc
    saves.push({ path, text: doc?.text })
    order.push(`save:${path}`)
    if (doc?.dirty) useStore.getState().patchOpenDoc({ dirty: false, saveStatus: "clean" })
  })
  useStore.setState({
    selectedPath: null, selectedPaths: new Set(), tree: null, openDoc: null,
    editorMode: "block", preferredEditorMode: "block", loadError: null,
  })
})

describe("useOpenFile saves edits before replacing a buffer", () => {
  it("saves keystrokes typed into the old note during the replacement read", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "---\nt: 1\n---\nA0", "disk")
    useStore.setState({ selectedPath: "/vault/a.md", selectedPaths: new Set(["/vault/a.md"]) })
    const read = deferred<FileSnapshot>()
    readFile.mockImplementation((path) => {
      order.push(`read:${path}`)
      return read.promise
    })

    render(<Harness />)
    // Wikilink click: focus stays in the editor, selection moves to b.md.
    act(() => useStore.setState({ selectedPath: "/vault/b.md", selectedPaths: new Set(["/vault/b.md"]) }))
    await waitFor(() => expect(readFile).toHaveBeenCalledWith("/vault/b.md"))
    // The old note is still on screen; the user keeps typing during the read.
    act(() => useStore.getState().editOpenDoc("---\nt: 1\n---\nA0 typed during read"))

    read.resolve({ text: "B0", digest: "d" })
    await waitFor(() => expect(useStore.getState().openDoc?.path).toBe("/vault/b.md"))

    // The typed bytes reached a save of a.md BEFORE b.md replaced the buffer.
    expect(saves.at(-1)).toEqual({
      path: "/vault/a.md",
      text: "---\nt: 1\n---\nA0 typed during read",
    })
    expect(order).toEqual(["save:/vault/a.md", "read:/vault/b.md", "save:/vault/a.md"])
    expect(useStore.getState().openDoc?.text).toBe("B0")
  })

  it("does not save the source again when it stays clean during the read", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "A0", "disk")
    useStore.setState({ selectedPath: "/vault/a.md", selectedPaths: new Set(["/vault/a.md"]) })
    readFile.mockImplementation(async (path) => {
      order.push(`read:${path}`)
      return { text: "B0", digest: "d" }
    })

    render(<Harness />)
    act(() => useStore.setState({ selectedPath: "/vault/b.md", selectedPaths: new Set(["/vault/b.md"]) }))
    await waitFor(() => expect(useStore.getState().openDoc?.path).toBe("/vault/b.md"))

    expect(order).toEqual(["save:/vault/a.md", "read:/vault/b.md"])
    expect(useStore.getState().openDoc?.text).toBe("B0")
  })

  it("keeps saving while each save's await lets newer keystrokes in", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "A0", "disk")
    useStore.setState({ selectedPath: "/vault/a.md", selectedPaths: new Set(["/vault/a.md"]) })
    const read = deferred<FileSnapshot>()
    readFile.mockReturnValue(read.promise)
    const typed = ["A1", "A2"]
    saveHarness.flushOpenDocSave.mockImplementation(async (path: string) => {
      const doc = useStore.getState().openDoc
      saves.push({ path, text: doc?.text })
      if (doc?.dirty) useStore.getState().patchOpenDoc({ dirty: false, saveStatus: "clean" })
      // Typing continues while the save is in flight.
      const next = saves.length > 1 ? typed.shift() : undefined
      if (next) useStore.getState().editOpenDoc(next)
    })

    render(<Harness />)
    act(() => useStore.setState({ selectedPath: "/vault/b.md", selectedPaths: new Set(["/vault/b.md"]) }))
    await waitFor(() => expect(readFile).toHaveBeenCalled())
    act(() => useStore.getState().editOpenDoc("A0 during read"))
    read.resolve({ text: "B0", digest: "d" })
    await waitFor(() => expect(useStore.getState().openDoc?.path).toBe("/vault/b.md"))

    expect(saves.map((s) => s.text)).toEqual(["A0", "A0 during read", "A1", "A2"])
  })

  it("saves keystrokes typed during the close-path save before closing", async () => {
    useStore.getState().openAnalyzedDocument("/vault/a.md", "A0", "disk")
    useStore.setState({ selectedPath: "/vault/a.md", selectedPaths: new Set(["/vault/a.md"]) })
    const firstSave = deferred<void>()
    saveHarness.flushOpenDocSave.mockImplementationOnce(async (path: string) => {
      saves.push({ path, text: useStore.getState().openDoc?.text })
      await firstSave.promise
    })

    render(<Harness />)
    act(() => useStore.setState({ selectedPath: null, selectedPaths: new Set() }))
    await waitFor(() => expect(saves).toHaveLength(1))
    act(() => useStore.getState().editOpenDoc("A0 typed while closing"))
    firstSave.resolve()
    await waitFor(() => expect(useStore.getState().openDoc).toBeNull())

    expect(saves.at(-1)).toEqual({ path: "/vault/a.md", text: "A0 typed while closing" })
  })
})
