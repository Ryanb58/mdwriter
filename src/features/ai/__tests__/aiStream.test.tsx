// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      detectAgents: vi.fn(async () => []),
      startAiSession: vi.fn(async () => {}),
      stopAiSession: vi.fn(async () => {}),
      listSkills: vi.fn(async () => []),
    },
  }
})

type Handler = (e: { payload: unknown }) => void
const handlers = new Map<string, Handler>()
vi.mock("../../../lib/windowEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/windowEvents")>()),
  listenForThisWindow: vi.fn(async (event: string, handler: Handler) => {
    handlers.set(event, handler)
    return () => { handlers.delete(event) }
  }),
  emitToThisWindow: vi.fn(async () => {}),
}))

import { ipc, type AiStreamEvent } from "../../../lib/ipc"
import { useStore, type AssistantMessage, type Chat } from "../../../lib/store"
import {
  cancelSession,
  getStreamingChatId,
  handleStreamEvent,
  sendPrompt,
  useAiSession,
} from "../useAiSession"

// Manual animation-frame queue so tests decide when a frame elapses.
let frameQueue: Map<number, FrameRequestCallback>
let nextFrame = 1
function runFrame() {
  const cbs = [...frameQueue.values()]
  frameQueue.clear()
  cbs.forEach((cb) => cb(performance.now()))
}

function chat(id: string, messages: Chat["messages"] = []): Chat {
  return {
    id,
    title: id,
    agent: "claude-code",
    messages,
    systemPrompt: "",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
}

function lastAssistant(chatId: string): AssistantMessage {
  const msgs = useStore.getState().chats[chatId].messages
  return msgs.findLast((m) => m.role === "assistant") as AssistantMessage
}

const ev = (e: AiStreamEvent) => handleStreamEvent(e)

beforeEach(() => {
  frameQueue = new Map()
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrame++
    frameQueue.set(id, cb)
    return id
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frameQueue.delete(id) })
  vi.mocked(ipc.stopAiSession).mockClear()
  useStore.setState({
    rootPath: "/vault",
    chats: { a: chat("a"), b: chat("b", [{ role: "user", text: "other" }]) },
    activeChatId: "a",
    aiMessages: [],
    aiRunning: false,
    aiBusy: null,
    editorSelection: null,
    openDoc: null,
    selectedPath: null,
    pendingPermissions: {},
    pendingPermissionOrder: [],
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("text delta coalescing (1E1)", () => {
  it("applies N text events in one frame as a single store update", async () => {
    await sendPrompt("hi")
    let updates = 0
    const unsub = useStore.subscribe(() => { updates++ })
    for (let i = 0; i < 25; i++) ev({ kind: "text", text: `t${i} ` })
    expect(updates).toBe(0)
    runFrame()
    unsub()
    expect(updates).toBe(1)
    expect(lastAssistant("a").text).toBe(Array.from({ length: 25 }, (_, i) => `t${i} `).join(""))
  })

  it("flushes buffered text before a tool-start so ordering is preserved", async () => {
    await sendPrompt("hi")
    ev({ kind: "text", text: "before " })
    ev({ kind: "tool-start", id: "t1", name: "Read", input: { file_path: "x.md" } })
    const m = lastAssistant("a")
    expect(m.text).toBe("before ")
    expect(m.tools.map((t) => t.id)).toEqual(["t1"])
    expect(frameQueue.size).toBe(0)
  })

  it("does not lose tail text when done arrives inside the same frame", async () => {
    await sendPrompt("hi")
    ev({ kind: "text", text: "tail" })
    ev({ kind: "done", usage: null })
    const m = lastAssistant("a")
    expect(m.text).toBe("tail")
    expect(m.finished).toBe(true)
    expect(useStore.getState().aiRunning).toBe(false)
  })

  it("flushes buffered text on stop", async () => {
    await sendPrompt("hi")
    ev({ kind: "text", text: "partial" })
    await cancelSession()
    const m = lastAssistant("a")
    expect(m.text).toBe("partial")
    expect(m.finished).toBe(true)
  })

  it("flushes buffered text when the listener unmounts", async () => {
    const { unmount } = renderHook(() => useAiSession())
    await waitFor(() => expect(handlers.has("ai-stream")).toBe(true))
    await sendPrompt("hi")
    handlers.get("ai-stream")!({ payload: { kind: "text", text: "late" } })
    unmount()
    expect(lastAssistant("a").text).toBe("late")
  })
})

describe("stream is pinned to the chat that started it (4.C5)", () => {
  it("keeps writing into the original chat after the user switches chats", async () => {
    await sendPrompt("hi")
    expect(getStreamingChatId()).toBe("a")
    ev({ kind: "text", text: "one " })
    runFrame()

    useStore.getState().setActiveChat("b")
    ev({ kind: "text", text: "two" })
    ev({ kind: "tool-start", id: "t1", name: "Bash", input: { command: "ls" } })
    ev({ kind: "done", usage: { input_tokens: 10, output_tokens: 5 } })

    const s = useStore.getState()
    expect(lastAssistant("a").text).toBe("one two")
    expect(lastAssistant("a").tools).toHaveLength(1)
    expect(lastAssistant("a").finished).toBe(true)
    expect(s.chats.a.usage.inputTokens).toBe(10)
    // Chat B and the visible mirror are untouched.
    expect(s.chats.b.messages).toEqual([{ role: "user", text: "other" }])
    expect(s.chats.b.usage.inputTokens).toBe(0)
    expect(s.aiMessages).toBe(s.chats.b.messages)
  })

  it("mirrors into aiMessages again once the user switches back", async () => {
    await sendPrompt("hi")
    useStore.getState().setActiveChat("b")
    ev({ kind: "text", text: "x" })
    runFrame()
    useStore.getState().setActiveChat("a")
    ev({ kind: "text", text: "y" })
    runFrame()
    const s = useStore.getState()
    expect(s.aiMessages).toBe(s.chats.a.messages)
    expect((s.aiMessages.at(-1) as AssistantMessage).text).toBe("xy")
  })

  it("drops events and stops the agent when the streaming chat is deleted", async () => {
    renderHook(() => useAiSession())
    await waitFor(() => expect(handlers.has("ai-stream")).toBe(true))
    await sendPrompt("hi")
    ev({ kind: "text", text: "buffered" })

    useStore.getState().deleteChat("a")

    expect(ipc.stopAiSession).toHaveBeenCalledTimes(1)
    expect(useStore.getState().aiRunning).toBe(false)
    ev({ kind: "text", text: "more" })
    ev({ kind: "tool-start", id: "t1", name: "Read", input: {} })
    ev({ kind: "done", usage: { input_tokens: 99 } })
    runFrame()

    const s = useStore.getState()
    expect(s.chats.a).toBeUndefined()
    expect(s.chats.b.messages).toEqual([{ role: "user", text: "other" }])
    expect(s.chats.b.usage.inputTokens).toBe(0)
    expect(s.aiMessages).toEqual(s.chats.b.messages)
  })

  it("deleting a different chat mid-stream does not interrupt the stream", async () => {
    renderHook(() => useAiSession())
    await waitFor(() => expect(handlers.has("ai-stream")).toBe(true))
    await sendPrompt("hi")
    useStore.getState().deleteChat("b")
    ev({ kind: "text", text: "ok" })
    runFrame()
    expect(ipc.stopAiSession).not.toHaveBeenCalled()
    expect(useStore.getState().aiRunning).toBe(true)
    expect(lastAssistant("a").text).toBe("ok")
  })

  it("cancel finalizes the pinned chat, not the active one", async () => {
    await sendPrompt("hi")
    useStore.getState().setActiveChat("b")
    await cancelSession()
    const s = useStore.getState()
    // Nothing streamed: the empty placeholder is removed from chat A only.
    expect(s.chats.a.messages).toEqual([{ role: "user", text: "hi" }])
    expect(s.chats.b.messages).toEqual([{ role: "user", text: "other" }])
  })
})
