import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  trashPath: vi.fn(),
  listDirectory: vi.fn(),
  toast: vi.fn(),
}))

vi.mock("../../../lib/ipc", async (orig) => {
  const actual = await orig<typeof import("../../../lib/ipc")>()
  return {
    ...actual,
    ipc: { ...actual.ipc, trashPath: h.trashPath, listDirectory: h.listDirectory },
  }
})
vi.mock("../../../lib/toast", async (orig) => {
  const actual = await orig<typeof import("../../../lib/toast")>()
  return { ...actual, showToast: h.toast }
})

import { useStore } from "../../../lib/store"
import { useTreeActions } from "../useTreeActions"

const vault = {
  kind: "dir" as const,
  name: "v",
  path: "/v",
  loaded: true,
  children: [
    { kind: "file" as const, name: "a.md", path: "/v/a.md" },
    { kind: "file" as const, name: "b.md", path: "/v/b.md" },
    { kind: "file" as const, name: "c.md", path: "/v/c.md" },
  ],
}

/** F-TREE-4: a failed trash must not be silent. */
describe("trash failure reporting", () => {
  beforeEach(() => {
    h.trashPath.mockReset()
    h.toast.mockReset()
    h.listDirectory.mockReset()
    h.listDirectory.mockResolvedValue(vault)
    vi.spyOn(console, "error").mockImplementation(() => {})
    useStore.setState({ rootPath: "/v", tree: vault, openDoc: null })
  })

  it("a single failed trash shows an error toast naming the file", async () => {
    h.trashPath.mockRejectedValue({ kind: "io", message: "permission denied" })
    await useTreeActions().trash("/v/a.md")
    expect(h.toast).toHaveBeenCalledTimes(1)
    const [message, opts] = h.toast.mock.calls[0]
    expect(message).toMatch(/a\.md/)
    expect(message).toMatch(/Trash/)
    expect(message).toMatch(/permission denied/)
    expect(opts).toMatchObject({ kind: "error" })
  })

  it("a multi-trash reports once with the failure count", async () => {
    h.trashPath.mockImplementation(async (p: string) => {
      if (p !== "/v/b.md") throw { kind: "io", message: "busy" }
    })
    await useTreeActions().trashMany(["/v/a.md", "/v/b.md", "/v/c.md"])
    expect(h.toast).toHaveBeenCalledTimes(1)
    const [message, opts] = h.toast.mock.calls[0]
    expect(message).toMatch(/2 of 3/)
    expect(opts).toMatchObject({ kind: "error" })
  })

  it("a fully successful trash shows no toast", async () => {
    h.trashPath.mockResolvedValue(undefined)
    await useTreeActions().trashMany(["/v/a.md", "/v/b.md"])
    expect(h.toast).not.toHaveBeenCalled()
  })
})
