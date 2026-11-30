// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      startAiSession: vi.fn(async () => {}),
      stopAiSession: vi.fn(async () => {}),
      listSkills: vi.fn(async () => []),
    },
  }
})

// Non-memo counting stand-ins: each render of these means its parent row
// (AssistantBlock / UserBlock) rendered.
const renders = { markdown: new Map<string, number>(), tool: new Map<string, number>(), actions: new Map<number, number>() }
const bump = <K,>(m: Map<K, number>, k: K) => m.set(k, (m.get(k) ?? 0) + 1)

vi.mock("../MarkdownView", () => ({
  MarkdownView: ({ text }: { text: string }) => {
    bump(renders.markdown, text.split(" ")[0])
    return <div data-testid="md">{text}</div>
  },
}))
vi.mock("../ToolActionCard", () => ({
  ToolActionCard: ({ tool }: { tool: { id: string } }) => {
    bump(renders.tool, tool.id)
    return <div>tool {tool.id}</div>
  },
}))
vi.mock("../MessageActions", () => ({
  MessageActions: ({ messageIdx }: { messageIdx: number }) => {
    bump(renders.actions, messageIdx)
    return null
  },
}))

import { useStore, type AiMessage, type Chat } from "../../../lib/store"
import { ChatView } from "../ChatView"
import { handleStreamEvent, sendPrompt } from "../useAiSession"

let frameQueue: Map<number, FrameRequestCallback>
let nextFrame = 1
function runFrames() {
  act(() => {
    while (frameQueue.size) {
      const cbs = [...frameQueue.values()]
      frameQueue.clear()
      cbs.forEach((cb) => cb(0))
    }
  })
}

function seed(messages: AiMessage[]) {
  const chat: Chat = {
    id: "a",
    title: "a",
    agent: "claude-code",
    messages,
    systemPrompt: "",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
  useStore.setState({
    rootPath: "/vault",
    chats: { a: chat },
    activeChatId: "a",
    aiMessages: messages,
    aiRunning: false,
    editorSelection: null,
    openDoc: null,
    selectedPath: null,
    pendingPermissions: {},
    pendingPermissionOrder: [],
  })
}

const history: AiMessage[] = [
  { role: "user", text: "q1" },
  {
    role: "assistant",
    text: "old1 answer",
    finished: true,
    tools: [{ id: "old-tool", name: "Read", input: {}, output: "x", isError: false, finished: true }],
  },
  { role: "user", text: "q2" },
  { role: "assistant", text: "old2 answer", finished: true, tools: [] },
]

beforeEach(() => {
  renders.markdown.clear()
  renders.tool.clear()
  renders.actions.clear()
  frameQueue = new Map()
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrame++
    frameQueue.set(id, cb)
    return id
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frameQueue.delete(id) })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("ChatView memoization (1E1)", () => {
  it("does not re-render historical messages while the last one streams", async () => {
    seed(history)
    render(<ChatView />)
    await screen.findByText("old2 answer")

    await act(async () => { await sendPrompt("q3") })
    act(() => {
      handleStreamEvent({ kind: "tool-start", id: "new-tool", name: "Bash", input: { command: "ls" } })
    })
    runFrames()
    await screen.findByText("tool new-tool")

    const before = {
      old1: renders.markdown.get("old1"),
      old2: renders.markdown.get("old2"),
      oldTool: renders.tool.get("old-tool"),
      q1: renders.actions.get(0),
      newTool: renders.tool.get("new-tool")!,
    }
    expect(before.old1).toBeGreaterThan(0)

    for (let i = 0; i < 10; i++) {
      act(() => { handleStreamEvent({ kind: "text", text: `streaming${i} ` }) })
      runFrames()
    }
    await screen.findByText(/streaming9/)

    expect(renders.markdown.get("old1")).toBe(before.old1)
    expect(renders.markdown.get("old2")).toBe(before.old2)
    expect(renders.tool.get("old-tool")).toBe(before.oldTool)
    expect(renders.actions.get(0)).toBe(before.q1)
    // The streaming block itself did re-render.
    expect(renders.tool.get("new-tool")!).toBeGreaterThan(before.newTool)

    act(() => { handleStreamEvent({ kind: "done", usage: null }) })
  })
})

describe("ChatView auto-scroll (4.C9)", () => {
  function mockScroller(el: HTMLElement, init: { scrollHeight: number; clientHeight: number }) {
    const box = { scrollHeight: init.scrollHeight, clientHeight: init.clientHeight, scrollTop: 0 }
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => box.scrollHeight })
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => box.clientHeight })
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => box.scrollTop,
      set: (v: number) => { box.scrollTop = Math.min(v, box.scrollHeight - box.clientHeight) },
    })
    return box
  }

  async function setup() {
    seed(history)
    const { container } = render(<ChatView />)
    await screen.findByText("old2 answer")
    const el = container.firstElementChild as HTMLElement
    const box = mockScroller(el, { scrollHeight: 1000, clientHeight: 200 })
    box.scrollTop = 800
    fireEvent.scroll(el)
    runFrames()
    return { el, box }
  }

  it("follows a streamed chunk taller than the 80px threshold", async () => {
    const { box } = await setup()
    // A 500px chunk lands; the old "measure after growth" check saw 500px
    // from the bottom and refused to scroll.
    box.scrollHeight = 1500
    act(() => {
      useStore.getState().patchLastAssistantMessage((m) => ({ ...m, text: m.text + " big" }), "a")
    })
    expect(box.scrollTop).toBe(800) // waits for layout (next frame)
    runFrames()
    expect(box.scrollTop).toBe(1300)
  })

  it("stays put when the user has scrolled up", async () => {
    const { el, box } = await setup()
    box.scrollTop = 100
    fireEvent.scroll(el)
    box.scrollHeight = 1500
    act(() => {
      useStore.getState().patchLastAssistantMessage((m) => ({ ...m, text: m.text + " more" }), "a")
    })
    runFrames()
    expect(box.scrollTop).toBe(100)
  })

  it("snaps to the bottom when the user sends, even if scrolled up", async () => {
    const { el, box } = await setup()
    box.scrollTop = 100
    fireEvent.scroll(el)
    box.scrollHeight = 1200
    await act(async () => { await sendPrompt("new question") })
    runFrames()
    expect(box.scrollTop).toBe(1000)
    act(() => { handleStreamEvent({ kind: "done", usage: null }) })
  })
})
