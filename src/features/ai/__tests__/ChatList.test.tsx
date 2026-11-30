// @vitest-environment jsdom
import { Profiler } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { EMPTY_USAGE, useStore, type Chat } from "../../../lib/store"
import { ChatList } from "../ChatList"

function chat(id: string, title: string, updatedAt: number): Chat {
  return {
    id,
    title,
    agent: "claude-code",
    messages: [],
    systemPrompt: "",
    usage: { ...EMPTY_USAGE },
    createdAt: 1,
    updatedAt,
  }
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  useStore.setState({
    rootPath: "/vault",
    chats: {
      a: chat("a", "Alpha", 300),
      b: chat("b", "Beta", 200),
      c: chat("c", "Gamma", 100),
    },
    activeChatId: "a",
    aiMessages: [],
  })
})

function touch(id: string) {
  // What a streaming turn into a chat looks like to the store: a new chat object.
  const s = useStore.getState()
  useStore.setState({ chats: { ...s.chats, [id]: { ...s.chats[id], messages: [...s.chats[id].messages] } } })
}

describe("ChatList (4.S14)", () => {
  it("closed header does not re-render when a chat's contents change", () => {
    const onRender = vi.fn()
    render(
      <Profiler id="chatlist" onRender={onRender}>
        <ChatList />
      </Profiler>,
    )
    const baseline = onRender.mock.calls.length
    act(() => {
      for (let i = 0; i < 10; i++) {
        touch("b")
        touch("a")
      }
    })
    expect(onRender.mock.calls.length).toBe(baseline)
    expect(screen.queryByRole("listbox")).toBeNull()
  })

  it("closed header still follows the active chat's title", () => {
    render(<ChatList />)
    expect(screen.getByRole("button", { name: /Alpha/ })).toBeInTheDocument()
    act(() => useStore.getState().renameChat("a", "Renamed"))
    expect(screen.getByRole("button", { name: /Renamed/ })).toBeInTheDocument()
  })
})

describe("ChatList keyboard + ARIA (5.4-i)", () => {
  function openMenu() {
    render(<ChatList />)
    const trigger = screen.getByRole("button", { name: /Alpha/ })
    expect(trigger).toHaveAttribute("type", "button")
    expect(trigger).toHaveAttribute("aria-haspopup", "listbox")
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    const list = screen.getByRole("listbox", { name: "Chats" })
    return { trigger, list }
  }

  it("opens focused on the active chat, sorted by recency", () => {
    const { list } = openMenu()
    expect(document.activeElement).toBe(list)
    const options = screen.getAllByRole("option")
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("New chat"),
      expect.stringContaining("Alpha"),
      expect.stringContaining("Beta"),
      expect.stringContaining("Gamma"),
    ])
    expect(options[1]).toHaveAttribute("aria-selected", "true")
    expect(list).toHaveAttribute("aria-activedescendant", options[1].id)
  })

  it("arrow keys move the highlight and Enter opens the chat", () => {
    const { list, trigger } = openMenu()
    fireEvent.keyDown(list, { key: "ArrowDown" })
    expect(screen.getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true")
    fireEvent.keyDown(list, { key: "Enter" })
    expect(useStore.getState().activeChatId).toBe("b")
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it("ArrowUp wraps; Enter on 'New chat' creates one", () => {
    const { list } = openMenu()
    fireEvent.keyDown(list, { key: "ArrowUp" }) // Alpha -> New chat
    fireEvent.keyDown(list, { key: "ArrowUp" }) // wraps -> Gamma
    expect(screen.getAllByRole("option")[3]).toHaveAttribute("aria-selected", "true")
    fireEvent.keyDown(list, { key: "Home" })
    fireEvent.keyDown(list, { key: "Enter" })
    expect(Object.keys(useStore.getState().chats)).toHaveLength(4)
  })

  it("Escape closes and returns focus to the trigger", () => {
    const { list, trigger } = openMenu()
    fireEvent.keyDown(list, { key: "Escape" })
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it("Delete removes the highlighted chat", () => {
    const { list } = openMenu()
    fireEvent.keyDown(list, { key: "End" })
    fireEvent.keyDown(list, { key: "Delete" })
    expect(useStore.getState().chats.c).toBeUndefined()
  })
})
