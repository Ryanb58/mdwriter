// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({ check: vi.fn(), relaunch: vi.fn() }))
vi.mock("@tauri-apps/plugin-updater", () => ({ check: h.check }))
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: h.relaunch }))
vi.mock("../../../lib/windowEvents", () => ({
  listenForThisWindow: () => Promise.resolve(() => {}),
}))

import { useUpdates, shouldEmitProgress } from "../useUpdates"

describe("shouldEmitProgress", () => {
  it("emits on elapsed time or a ≥1% step, otherwise not", () => {
    expect(shouldEmitProgress(1000, 900, 10, 0, 10_000)).toBe(false)
    expect(shouldEmitProgress(1150, 1000, 10, 0, 10_000)).toBe(true)
    expect(shouldEmitProgress(1010, 1000, 200, 0, 10_000)).toBe(true) // 2%
    expect(shouldEmitProgress(1010, 1000, 5000, 4990, null)).toBe(false)
  })
})

describe("useUpdates download progress", () => {
  // Only Date is frozen: React's scheduler needs the real timers so renders
  // actually flush between chunk batches (act() would batch them into one).
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }))
  afterEach(() => {
    vi.useRealTimers()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  it("1000 chunks with a frozen clock render ~once per 1%, not once per chunk", async () => {
    vi.setSystemTime(0)
    const tick = () => new Promise((r) => setTimeout(r, 0))
    h.check.mockResolvedValue({
      version: "9.9.9",
      downloadAndInstall: async (cb: (e: unknown) => void) => {
        cb({ event: "Started", data: { contentLength: 1_000_000 } })
        for (let i = 0; i < 1000; i++) {
          cb({ event: "Progress", data: { chunkLength: 100 } }) // 10% in total
          if (i % 10 === 9) await tick() // let React flush: unthrottled ⇒ ~100 renders
        }
        cb({ event: "Finished" })
      },
    })
    let renders = 0
    const { result } = renderHook(() => {
      renders++
      return useUpdates()
    })
    await act(async () => { await result.current.runCheck(false) })

    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    const before = renders
    await result.current.install()
    await tick()
    const delta = renders - before
    expect(delta).toBeGreaterThanOrEqual(5)
    expect(delta).toBeLessThan(30)
  })

  it("exposes no appVersion", () => {
    const { result } = renderHook(() => useUpdates())
    expect("appVersion" in result.current).toBe(false)
  })
})
