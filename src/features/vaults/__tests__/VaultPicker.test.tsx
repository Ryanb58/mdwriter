// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({ open: vi.fn(), openFolder: vi.fn(), createDir: vi.fn() }))
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.open }))
vi.mock("../../folder/useFolderPicker", () => ({ openFolder: h.openFolder }))
vi.mock("../../../lib/ipc", async (orig) => {
  const actual = await orig<typeof import("../../../lib/ipc")>()
  return { ...actual, ipc: { ...actual.ipc, createDir: h.createDir } }
})

import { useStore } from "../../../lib/store"
import { clearToasts, subscribeToasts, type Toast } from "../../../lib/toast"
import { VaultPicker } from "../VaultPicker"

let toasts: Toast[] = []
let unsub = () => {}

describe("VaultPicker", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearToasts()
    unsub = subscribeToasts((t) => { toasts = t })
    useStore.setState({ rootPath: "/v/cur", recentFolders: ["/v/cur", "/v/other"] })
  })
  afterEach(() => { cleanup(); unsub(); clearToasts() })

  it("a failing switch toasts instead of failing silently", async () => {
    h.openFolder.mockRejectedValue(new Error("nope"))
    render(<VaultPicker />)
    fireEvent.click(screen.getByTitle("/v/cur"))
    await act(async () => { fireEvent.click(screen.getByText("other")) })
    expect(toasts.some((t) => t.kind === "error" && t.message.includes("nope"))).toBe(true)
  })

  it("a throwing folder dialog toasts", async () => {
    h.open.mockRejectedValue(new Error("dialog died"))
    render(<VaultPicker />)
    fireEvent.click(screen.getByTitle("/v/cur"))
    await act(async () => { fireEvent.click(screen.getByText("Open Local Folder")) })
    expect(toasts.some((t) => t.message.includes("dialog died"))).toBe(true)
  })

  it("create failure toasts (no alert) and a double submit only creates once", async () => {
    const alertSpy = vi.fn()
    vi.stubGlobal("alert", alertSpy)
    let release!: () => void
    h.open.mockReturnValue(new Promise<string>((r) => { release = () => r("/parent") }))
    h.createDir.mockRejectedValue(new Error("exists"))
    render(<VaultPicker />)
    fireEvent.click(screen.getByTitle("/v/cur"))
    fireEvent.click(screen.getByText("Create Empty Vault"))
    const input = screen.getByPlaceholderText("Vault name")
    fireEvent.change(input, { target: { value: "new" } })
    fireEvent.keyDown(input, { key: "Enter" })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(h.open).toHaveBeenCalledTimes(1)
    await act(async () => { release() })
    expect(h.createDir).toHaveBeenCalledTimes(1)
    expect(alertSpy).not.toHaveBeenCalled()
    expect(toasts.some((t) => t.kind === "error" && t.message.includes("exists"))).toBe(true)
    vi.unstubAllGlobals()
  })

  it("Escape in the New Vault input cancels creating only; the menu stays open", () => {
    render(<VaultPicker />)
    fireEvent.click(screen.getByTitle("/v/cur"))
    fireEvent.click(screen.getByText("Create Empty Vault"))
    fireEvent.keyDown(screen.getByPlaceholderText("Vault name"), { key: "Escape" })
    expect(screen.queryByPlaceholderText("Vault name")).toBeNull()
    expect(screen.getByText("Open Local Folder")).toBeInTheDocument()
  })
})
