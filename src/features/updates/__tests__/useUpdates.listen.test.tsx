// @vitest-environment jsdom
import { renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({ listen: vi.fn() }))
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }))
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }))
vi.mock("../../../lib/windowEvents", () => ({ listenForThisWindow: h.listen }))

import { useUpdates } from "../useUpdates"

type Proc = {
  on(event: "unhandledRejection", cb: (reason: unknown) => void): void
  off(event: "unhandledRejection", cb: (reason: unknown) => void): void
}
const proc = (globalThis as unknown as { process: Proc }).process

const settle = () => new Promise((r) => setTimeout(r, 20))

/** F-TREE-5 (4.S13): the menu listener cleanup must be guarded. */
describe("useUpdates menu listener lifecycle", () => {
  it("a rejected listen() does not produce an unhandled rejection", async () => {
    const unhandled: unknown[] = []
    const on = (reason: unknown) => unhandled.push(reason)
    proc.on("unhandledRejection", on)
    try {
      h.listen.mockImplementation(() => Promise.reject(new Error("no tauri")))
      const r = renderHook(() => useUpdates())
      r.unmount()
      await settle()
    } finally {
      proc.off("unhandledRejection", on)
    }
    expect(unhandled).toEqual([])
  })

  it("unmount before listen resolves still unlistens exactly once", async () => {
    const unlisten = vi.fn()
    let resolve!: (fn: () => void) => void
    h.listen.mockImplementation(() => new Promise((r) => { resolve = r }))
    const r = renderHook(() => useUpdates())
    r.unmount()
    resolve(unlisten)
    await settle()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it("unmount after listen resolves unlistens exactly once", async () => {
    const unlisten = vi.fn()
    h.listen.mockResolvedValue(unlisten)
    const r = renderHook(() => useUpdates())
    await settle()
    expect(unlisten).not.toHaveBeenCalled()
    r.unmount()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })
})
