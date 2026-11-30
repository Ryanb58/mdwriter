// @vitest-environment jsdom
// RT-A2 regression: the Rust chat commands run concurrently on the blocking
// pool, so write/delete for the same chat must be serialized on the frontend.
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      listChats: vi.fn(),
      readChat: vi.fn(),
      writeChat: vi.fn(),
      deleteChat: vi.fn(),
    },
  }
})

import { ipc } from "../../../lib/ipc"
import { EMPTY_USAGE, useStore, type Chat } from "../../../lib/store"
import { pendingChatOpCount, SETTLE_WAIT_TIMEOUT_MS, useChatPersistence } from "../useChatPersistence"

const listChats = vi.mocked(ipc.listChats)
const readChat = vi.mocked(ipc.readChat)
const writeChat = vi.mocked(ipc.writeChat)
const deleteChat = vi.mocked(ipc.deleteChat)

function diskChat(id: string): Chat {
  return {
    id,
    title: `chat ${id}`,
    agent: "claude-code",
    messages: [{ id: `${id}-m1`, role: "user", text: "hi" } as unknown as Chat["messages"][number]],
    systemPrompt: "",
    usage: { ...EMPTY_USAGE },
    createdAt: 1,
    updatedAt: 1,
  }
}
const DISK: Record<string, Chat> = { a: diskChat("a"), b: diskChat("b") }

interface Op {
  kind: "write" | "delete"
  root: string
  id: string
  title?: string
  resolve: () => void
  reject: (e: unknown) => void
}

/** Every ipc write/delete is a controllable promise; `log` records start/end. */
let ops: Op[] = []
let log: string[] = []

function controllable(kind: Op["kind"]) {
  return (root: string, id: string, chat?: Chat) => {
    const label = `${kind}-${kind === "write" ? chat?.title : id}`
    log.push(`${label}:start`)
    return new Promise<void>((resolve, reject) => {
      ops.push({
        kind, root, id, title: chat?.title,
        resolve: () => { log.push(`${label}:end`); resolve() },
        reject: (e) => { log.push(`${label}:fail`); reject(e) },
      })
    })
  }
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  })
}

async function openVault(path = "/vault") {
  await act(async () => {
    useStore.setState({ rootPath: path })
  })
  await vi.waitFor(() => {
    expect(Object.keys(useStore.getState().chats)).toHaveLength(2)
  })
}

async function rename(id: string, title: string) {
  act(() => useStore.getState().renameChat(id, title))
  await act(async () => { vi.advanceTimersByTime(400) })
}

function lastOp(): Op {
  const op = ops.at(-1)
  if (!op) throw new Error("no op")
  return op
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  ops = []
  log = []
  listChats.mockReset()
  readChat.mockReset()
  writeChat.mockReset()
  deleteChat.mockReset()
  listChats.mockImplementation(async () =>
    Object.values(DISK).map((c) => ({ id: c.id, title: c.title, createdAt: 1, updatedAt: 1 })) as never,
  )
  readChat.mockImplementation(async (_root: string, id: string) => JSON.parse(JSON.stringify(DISK[id])))
  writeChat.mockImplementation(controllable("write") as never)
  deleteChat.mockImplementation(controllable("delete") as never)
  useStore.setState({ rootPath: null, chats: {}, activeChatId: null, aiMessages: [] })
})

afterEach(async () => {
  // Settle anything still pending so the module-level chain is idle for the
  // next test, and assert it cleaned up after itself.
  for (let i = 0; i < 5; i++) {
    for (const op of ops) op.resolve()
    await flush()
  }
  expect(pendingChatOpCount()).toBe(0)
  vi.useRealTimers()
})

describe("useChatPersistence op ordering (RT-A2)", () => {
  it("a delete issued while a write is in flight runs after the write finished", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    await rename("b", "v1")
    expect(log).toEqual(["write-v1:start"])

    act(() => useStore.getState().deleteChat("b"))
    await flush()
    expect(deleteChat).not.toHaveBeenCalled()

    lastOp().resolve()
    await flush()
    expect(log).toEqual(["write-v1:start", "write-v1:end", "delete-b:start"])
    expect(deleteChat).toHaveBeenCalledWith("/vault", "b")
  })

  it("a newer write starts only after the older one finished and carries the newer content", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    await rename("b", "v1")
    await rename("b", "v2")
    await flush()
    expect(writeChat).toHaveBeenCalledTimes(1)

    ops[0].resolve()
    await flush()
    expect(writeChat).toHaveBeenCalledTimes(2)
    expect(writeChat.mock.calls[1][2]).toMatchObject({ title: "v2" })
    expect(log).toEqual(["write-v1:start", "write-v1:end", "write-v2:start"])
  })

  it("a rejected write does not block the next op on that chat", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    renderHook(() => useChatPersistence())
    await openVault()
    await rename("b", "v1")
    await rename("b", "v2")
    ops[0].reject(new Error("disk full"))
    await flush()
    expect(log).toEqual(["write-v1:start", "write-v1:fail", "write-v2:start"])
    expect(consoleError).toHaveBeenCalledWith("[chats] write failed", "b", expect.any(Error))
    act(() => useStore.getState().deleteChat("b"))
    ops[1].resolve()
    await flush()
    expect(log.at(-1)).toBe("delete-b:start")
    consoleError.mockRestore()
  })

  it("a write queued behind an in-flight op is dropped when the chat is deleted", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    await rename("b", "v1")
    await rename("b", "v2") // fired, queued behind v1
    act(() => useStore.getState().deleteChat("b"))
    ops[0].resolve()
    await flush()
    expect(log).toEqual(["write-v1:start", "write-v1:end", "delete-b:start"])
    expect(writeChat).toHaveBeenCalledTimes(1)
  })

  it("delete then recreate of the same id writes after the delete settled", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    act(() => useStore.getState().deleteChat("b"))
    expect(log).toEqual(["delete-b:start"])
    act(() => {
      useStore.setState({ chats: { ...useStore.getState().chats, b: { ...diskChat("b"), title: "reborn" } } })
    })
    await act(async () => { vi.advanceTimersByTime(400) })
    await flush()
    expect(writeChat).not.toHaveBeenCalled()

    lastOp().resolve()
    await flush()
    expect(log).toEqual(["delete-b:start", "delete-b:end", "write-reborn:start"])
    expect(writeChat).toHaveBeenCalledWith("/vault", "b", expect.objectContaining({ title: "reborn" }))
  })

  it("unmount flush still writes once (immediately when idle)", async () => {
    const { unmount } = renderHook(() => useChatPersistence())
    await openVault()
    act(() => useStore.getState().renameChat("b", "unsaved"))
    unmount()
    expect(writeChat).toHaveBeenCalledTimes(1)
    expect(writeChat).toHaveBeenCalledWith("/vault", "b", expect.objectContaining({ title: "unsaved" }))
  })

  it("unmount flush queues behind an in-flight write instead of racing it", async () => {
    const { unmount } = renderHook(() => useChatPersistence())
    await openVault()
    await rename("b", "v1")
    act(() => useStore.getState().renameChat("b", "v2"))
    unmount()
    await flush()
    expect(writeChat).toHaveBeenCalledTimes(1)
    ops[0].resolve()
    await flush()
    expect(log).toEqual(["write-v1:start", "write-v1:end", "write-v2:start"])
  })

  it("ops in one vault never delay the same chat id in another vault", async () => {
    renderHook(() => useChatPersistence())
    await openVault("/A")
    await rename("b", "in A")
    expect(log).toEqual(["write-in A:start"])
    await act(async () => { useStore.setState({ rootPath: "/B" }) })
    await vi.waitFor(() => expect(readChat).toHaveBeenCalledWith("/B", "b"))
    await flush()
    await rename("b", "in B")
    // A's write is still in flight; B's starts anyway.
    expect(log).toEqual(["write-in A:start", "write-in B:start"])
    expect(ops.map((o) => o.root)).toEqual(["/A", "/B"])
  })

  it("re-opening a vault waits for its in-flight ops before reading chats", async () => {
    renderHook(() => useChatPersistence())
    await openVault("/A")
    await rename("b", "in A")
    await act(async () => { useStore.setState({ rootPath: "/B" }) })
    await vi.waitFor(() => expect(readChat).toHaveBeenCalledWith("/B", "b"))
    await flush()
    listChats.mockClear()
    await act(async () => { useStore.setState({ rootPath: "/A" }) })
    await flush()
    expect(listChats).not.toHaveBeenCalled()
    ops[0].resolve()
    await flush()
    expect(listChats).toHaveBeenCalledWith("/A")
  })
  // B4: a write that never settles (hung fs) must not block re-hydration
  // forever, and the other vault's chats must not be shown meanwhile.
  it("re-opening a vault whose write never settles hydrates after the timeout", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    renderHook(() => useChatPersistence())
    await openVault("/A")
    await rename("b", "stuck in A")
    expect(log).toEqual(["write-stuck in A:start"])
    await act(async () => { useStore.setState({ rootPath: "/B" }) })
    await vi.waitFor(() => expect(readChat).toHaveBeenCalledWith("/B", "b"))
    await flush()
    await rename("a", "B-only title")
    expect(useStore.getState().chats.a.title).toBe("B-only title")
    expect(writeChat).toHaveBeenLastCalledWith("/B", "a", expect.objectContaining({ title: "B-only title" }))
    listChats.mockClear()

    await act(async () => { useStore.setState({ rootPath: "/A" }) })
    await flush()
    expect(listChats).not.toHaveBeenCalled()
    // B's chats are no longer presented as A's while we wait…
    expect(useStore.getState().chats).toEqual({})
    expect(useStore.getState().activeChatId).toBeNull()
    // …and nothing is persisted meanwhile.
    await act(async () => { vi.advanceTimersByTime(SETTLE_WAIT_TIMEOUT_MS - 1) })
    await flush()
    expect(listChats).not.toHaveBeenCalled()
    expect(writeChat).toHaveBeenCalledTimes(2) // "stuck in A" + B's rename

    await act(async () => { vi.advanceTimersByTime(1) })
    await flush()
    expect(listChats).toHaveBeenCalledWith("/A")
    await vi.waitFor(() => expect(Object.keys(useStore.getState().chats)).toHaveLength(2))
    expect(useStore.getState().chats.a.title).toBe("chat a")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("didn't settle"))
    // Hydration itself writes nothing.
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(writeChat).toHaveBeenCalledTimes(2)

    // The hung write finally settles: store untouched, no extra ops.
    const chatsBefore = useStore.getState().chats
    ops[0].resolve()
    await flush()
    expect(useStore.getState().chats).toBe(chatsBefore)
    expect(writeChat).toHaveBeenCalledTimes(2)
    expect(deleteChat).not.toHaveBeenCalled()

    // Edits after hydration persist to A again, queued behind nothing stale.
    await rename("a", "edited in A")
    expect(writeChat).toHaveBeenLastCalledWith("/A", "a", expect.objectContaining({ title: "edited in A" }))
    warn.mockRestore()
  })

  it("a settle within the timeout hydrates immediately and does not warn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    renderHook(() => useChatPersistence())
    await openVault("/A")
    await rename("b", "in A")
    await act(async () => { useStore.setState({ rootPath: "/B" }) })
    await vi.waitFor(() => expect(readChat).toHaveBeenCalledWith("/B", "b"))
    await flush()
    listChats.mockClear()
    await act(async () => { useStore.setState({ rootPath: "/A" }) })
    await flush()
    ops[0].resolve()
    await flush()
    expect(listChats).toHaveBeenCalledWith("/A")
    await act(async () => { vi.advanceTimersByTime(SETTLE_WAIT_TIMEOUT_MS * 2) })
    expect(listChats).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})
