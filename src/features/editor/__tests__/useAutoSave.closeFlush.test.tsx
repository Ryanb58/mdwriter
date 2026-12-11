// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Window close (Cmd+W → predefined `close_window` menu item, or the native
// close button) reaches the webview as `onCloseRequested`, with no blur.
// The save coordinator writes the final text before the backend closes.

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
import { useAutoSave } from "../useAutoSave"

const PATH = "/vault/note.md"

describe("window close flushes the queued save", () => {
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
    resetSaveCoordinatorForTests()
    vi.restoreAllMocks()
  })

  it("writes the latest edit before closing even if autosave has not run", async () => {
    renderHook(() => useAutoSave())
    await waitFor(() => expect(harness.closeHandler).not.toBeNull())

    act(() => {
      useStore.getState().editOpenDoc("initial plus the last keystrokes")
    })
    expect(harness.writeFile).not.toHaveBeenCalled()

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
