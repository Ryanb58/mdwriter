// @vitest-environment jsdom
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
      writeChat: vi.fn(async () => {}),
      deleteChat: vi.fn(async () => {}),
    },
  }
})

import { ipc } from "../../../lib/ipc"
import { EMPTY_USAGE, useStore, type Chat } from "../../../lib/store"
import { useChatPersistence } from "../useChatPersistence"

const listChats = vi.mocked(ipc.listChats)
const readChat = vi.mocked(ipc.readChat)
const writeChat = vi.mocked(ipc.writeChat)
const deleteChat = vi.mocked(ipc.deleteChat)

function diskChat(id: string, updatedAt: number): Chat {
  return {
    id,
    title: `chat ${id}`,
    agent: "claude-code",
    messages: [{ id: `${id}-m1`, role: "user", text: "hi" } as unknown as Chat["messages"][number]],
    systemPrompt: "",
    usage: { ...EMPTY_USAGE },
    createdAt: 1,
    updatedAt,
  }
}

const DISK: Record<string, Chat> = {
  a: diskChat("a", 100),
  b: diskChat("b", 200),
  c: diskChat("c", 300),
}

async function openVault(path = "/vault") {
  await act(async () => {
    useStore.setState({ rootPath: path })
  })
  // Hydration is async (list + N reads). Wait until it lands.
  await vi.waitFor(() => {
    expect(Object.keys(useStore.getState().chats)).toHaveLength(3)
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  listChats.mockReset()
  readChat.mockReset()
  writeChat.mockClear()
  deleteChat.mockClear()
  listChats.mockImplementation(async () =>
    Object.values(DISK).map((c) => ({ id: c.id, title: c.title, createdAt: 1, updatedAt: c.updatedAt })) as never,
  )
  readChat.mockImplementation(async (_root: string, id: string) =>
    JSON.parse(JSON.stringify(DISK[id])),
  )
  useStore.setState({ rootPath: null, chats: {}, activeChatId: null, aiMessages: [] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe("useChatPersistence", () => {
  it("opening a vault writes zero chat files (and deletes none)", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    await act(async () => {
      vi.advanceTimersByTime(5_000)
    })
    expect(writeChat).not.toHaveBeenCalled()
    expect(deleteChat).not.toHaveBeenCalled()
  })

  it("switching vaults doesn't delete the old vault's chats inside the new one", async () => {
    renderHook(() => useChatPersistence())
    await openVault("/vault-1")
    await act(async () => {
      useStore.setState({ rootPath: "/vault-2" })
    })
    await vi.waitFor(() => expect(readChat).toHaveBeenCalledWith("/vault-2", "a"))
    await act(async () => {
      await Promise.resolve()
      vi.advanceTimersByTime(5_000)
    })
    expect(deleteChat).not.toHaveBeenCalled()
    expect(writeChat).not.toHaveBeenCalled()
  })

  it("a changed chat is written exactly once after the debounce; others untouched", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    const stringify = vi.spyOn(JSON, "stringify")
    // A burst of updates (e.g. a streaming turn) to chat "b".
    act(() => {
      for (let i = 0; i < 20; i++) useStore.getState().renameChat("b", `renamed ${i}`)
    })
    // Serialization is deferred into the debounce: nothing stringified yet.
    expect(stringify).not.toHaveBeenCalled()
    expect(writeChat).not.toHaveBeenCalled()
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    expect(writeChat).toHaveBeenCalledTimes(1)
    expect(writeChat).toHaveBeenCalledWith(
      "/vault",
      "b",
      expect.objectContaining({ id: "b", title: "renamed 19" }),
    )
    // One stringify for the one dirty chat — not one per chat per event.
    expect(stringify).toHaveBeenCalledTimes(1)
    stringify.mockRestore()
  })

  it("skips the write when the debounced content equals what's on disk", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    act(() => {
      // New object identity, identical content.
      const chat = useStore.getState().chats.a
      useStore.setState({ chats: { ...useStore.getState().chats, a: { ...chat } } })
    })
    await act(async () => {
      vi.advanceTimersByTime(1_000)
    })
    expect(writeChat).not.toHaveBeenCalled()
  })

  it("deleting a chat still deletes its file", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    act(() => {
      useStore.getState().deleteChat("c")
    })
    expect(deleteChat).toHaveBeenCalledTimes(1)
    expect(deleteChat).toHaveBeenCalledWith("/vault", "c")
    await act(async () => {
      vi.advanceTimersByTime(1_000)
    })
    expect(writeChat).not.toHaveBeenCalled()
  })

  it("a newly created chat is written once", async () => {
    renderHook(() => useChatPersistence())
    await openVault()
    let id = ""
    act(() => {
      id = useStore.getState().createChat({ activate: true })
    })
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    expect(writeChat).toHaveBeenCalledTimes(1)
    expect(writeChat.mock.calls[0][1]).toBe(id)
  })

  // F-AI-1: setRoot swaps rootPath immediately but the old vault's chats stay
  // in memory until the new vault hydrates. An edit to an old-vault chat in
  // that window (e.g. a still-streaming agent turn) must not be written into
  // the new vault's .mdwriter/chats/.
  it("an old-vault chat edited while the new vault hydrates is not written into the new vault", async () => {
    renderHook(() => useChatPersistence())
    await openVault("/A")
    let release!: () => void
    listChats.mockImplementationOnce(
      () => new Promise((r) => { release = () => r([] as never) }),
    )
    await act(async () => {
      useStore.setState({ rootPath: "/B" })
    })
    // A streaming token lands in vault A's chat "b" before B has hydrated.
    act(() => {
      useStore.getState().renameChat("b", "edited during hydration")
    })
    await act(async () => {
      release()
      await Promise.resolve()
      await Promise.resolve()
    })
    await vi.waitFor(() => expect(Object.keys(useStore.getState().chats)).toHaveLength(0))
    await act(async () => {
      vi.advanceTimersByTime(5_000)
    })
    expect(writeChat.mock.calls.filter((c) => c[0] === "/B")).toEqual([])
    expect(deleteChat).not.toHaveBeenCalled()
  })

  it("a pending edit from the old vault is not flushed into the new vault", async () => {
    renderHook(() => useChatPersistence())
    await openVault("/A")
    act(() => {
      useStore.getState().renameChat("b", "edit in A")
    })
    await act(async () => {
      useStore.setState({ rootPath: "/B" })
    })
    await act(async () => {
      vi.advanceTimersByTime(5_000)
    })
    expect(writeChat.mock.calls.map((c) => c[0])).not.toContain("/B")
  })

  it("after the new vault hydrates, edits are persisted to it normally", async () => {
    renderHook(() => useChatPersistence())
    await openVault("/A")
    await act(async () => {
      useStore.setState({ rootPath: "/B" })
    })
    await vi.waitFor(() => expect(readChat).toHaveBeenCalledWith("/B", "c"))
    await act(async () => {
      await Promise.resolve()
    })
    act(() => {
      useStore.getState().renameChat("c", "edit in B")
    })
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    expect(writeChat).toHaveBeenCalledTimes(1)
    expect(writeChat).toHaveBeenCalledWith("/B", "c", expect.objectContaining({ title: "edit in B" }))
  })
})
