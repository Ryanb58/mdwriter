// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Window close (Cmd+W → predefined `close_window` menu item, or the native
// close button) reaches the webview as `onCloseRequested`, with no blur. The
// block editor's debounced export may still hold the last keystrokes. This
// drives the real save coordinator end to end: close → export flush → write
// of the final text → backend close.

type CloseEvent = { preventDefault(): void }
type CloseHandler = (event: CloseEvent) => Promise<void> | void

const harness = vi.hoisted(() => ({
  writeFile: vi.fn(),
  closeWindow: vi.fn(),
  noteSelfWrite: vi.fn(),
  closeHandler: null as CloseHandler | null,
  order: [] as string[],
}))

vi.mock("../../watcher/useExternalChanges", () => ({
  noteSelfWrite: harness.noteSelfWrite,
}))

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: vi.fn(async (handler: CloseHandler) => {
      harness.closeHandler = handler
      return () => {}
    }),
  }),
}))

import { ipc } from "../../../lib/ipc"
import { useStore } from "../../../lib/store"
import { resetSaveCoordinatorForTests } from "../../../lib/writeDoc"
import { registerPendingExportFlush } from "../blockEditorHydration"
import { useAutoSave } from "../useAutoSave"

const PATH = "/vault/note.md"

describe("window close flushes the debounced block export", () => {
  let unregister: (() => void) | null = null

  beforeEach(() => {
    resetSaveCoordinatorForTests()
    harness.order = []
    harness.closeHandler = null
    harness.writeFile.mockReset()
    harness.writeFile.mockImplementation(async (_path: string, text: string) => {
      harness.order.push(`write:${text}`)
      return "digest-after"
    })
    harness.closeWindow.mockReset()
    harness.closeWindow.mockImplementation(async () => {
      harness.order.push("close")
    })
    vi.spyOn(ipc, "writeFile").mockImplementation(harness.writeFile)
    vi.spyOn(ipc, "closeWindow").mockImplementation(harness.closeWindow)
    useStore.getState().openAnalyzedDocument(PATH, "initial", "disk", "digest-0")
  })

  afterEach(() => {
    unregister?.()
    unregister = null
    resetSaveCoordinatorForTests()
    vi.restoreAllMocks()
  })

  it("writes keystrokes still inside the 200ms export debounce before closing", async () => {
    renderHook(() => useAutoSave())
    await waitFor(() => expect(harness.closeHandler).not.toBeNull())

    // The user typed; BlockEditor's export has not fired yet, so the store is
    // still clean and holds the old text.
    let pending = true
    unregister = registerPendingExportFlush(() => {
      if (!pending) return
      pending = false
      useStore.getState().editOpenDoc("initial plus the last keystrokes")
    })
    expect(useStore.getState().openDoc?.dirty).toBe(false)

    const preventDefault = vi.fn()
    await act(async () => {
      await harness.closeHandler!({ preventDefault })
    })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(harness.writeFile).toHaveBeenCalledTimes(1)
    expect(harness.writeFile).toHaveBeenCalledWith(
      PATH,
      "initial plus the last keystrokes",
      "digest-0",
    )
    // Saved first, then the backend is asked to finish the close.
    expect(harness.order).toEqual(["write:initial plus the last keystrokes", "close"])
    expect(useStore.getState().openDoc?.dirty).toBe(false)
  })
})
