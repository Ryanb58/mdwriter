// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@testing-library/react"

const h = vi.hoisted(() => ({
  listen: vi.fn(),
  refresh: vi.fn(),
}))
vi.mock("../../../lib/windowEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/windowEvents")>()),
  listenForThisWindow: h.listen,
}))
vi.mock("../../tree/treeLoader", () => ({ refreshDirectories: h.refresh }))
vi.mock("../../../lib/ipc", () => ({ ipc: { readFile: vi.fn() } }))
vi.mock("../../../lib/writeDoc", () => ({ cancelQueuedOpenDocSave: vi.fn() }))

import { useStore } from "../../../lib/store"
import {
  enqueueVaultChange,
  noteSelfWrite,
  selfWriteCount,
  useExternalChanges,
} from "../useExternalChanges"

function Probe() {
  useExternalChanges()
  return null
}

describe("useExternalChanges subscription lifecycle", () => {
  beforeEach(() => {
    h.listen.mockReset()
    h.refresh.mockReset()
    h.refresh.mockResolvedValue(undefined)
  })

  it("unlistens even when unmounted before listen() resolves", async () => {
    let resolveListen!: (u: () => void) => void
    h.listen.mockReturnValue(new Promise((res) => { resolveListen = res }))
    const unlisten = vi.fn()
    const { unmount } = render(<Probe />)
    unmount()
    resolveListen(unlisten)
    await vi.waitFor(() => expect(unlisten).toHaveBeenCalledTimes(1))
  })

  it("unlistens on normal unmount, once", async () => {
    const unlisten = vi.fn()
    h.listen.mockResolvedValue(unlisten)
    const { unmount } = render(<Probe />)
    await Promise.resolve()
    await Promise.resolve()
    unmount()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it("swallows a failed listen instead of an unhandled rejection", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {})
    h.listen.mockRejectedValue(new Error("no tauri"))
    render(<Probe />)
    await vi.waitFor(() => expect(err).toHaveBeenCalled())
    err.mockRestore()
  })
})

describe("self-write tracking", () => {
  it("prunes entries older than the window", () => {
    vi.useFakeTimers()
    try {
      noteSelfWrite("/vault/old.md")
      const before = selfWriteCount()
      vi.advanceTimersByTime(1500)
      noteSelfWrite("/vault/new.md")
      expect(selfWriteCount()).toBe(before) // old pruned, new added
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("enqueueVaultChange coalescing", () => {
  it("merges batches that arrive while one is running into a single follow-up", async () => {
    useStore.setState({ rootPath: "/vault", openDoc: null })
    let release!: () => void
    h.refresh.mockImplementationOnce(() => new Promise<void>((res) => { release = res }))

    const first = enqueueVaultChange(["/vault/a.md"])
    await vi.waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    void enqueueVaultChange(["/vault/b.md"])
    void enqueueVaultChange(["/vault/c.md", "/vault/b.md"])
    release()
    await first

    expect(h.refresh).toHaveBeenCalledTimes(2)
    expect(h.refresh.mock.calls[1][0].sort()).toEqual(["/vault", "/vault"])
  })
})
