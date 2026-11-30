// @vitest-environment jsdom
import { Profiler } from "react"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { EMPTY_USAGE, useStore, type Chat } from "../../../lib/store"
import { ChatList } from "../ChatList"
import { DndModals } from "../../tree/DndModals"
import { usePromptStore } from "../../tree/dndPrompts"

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
  usePromptStore.setState({ confirm: null, collision: null })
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

  // F-AI-3: the keyboard shortcut must confirm before discarding a chat.
  function openMenuWithModals() {
    render(<DndModals />)
    return openMenu()
  }

  it("Delete asks for confirmation, then removes the highlighted chat", async () => {
    const { list } = openMenuWithModals()
    fireEvent.keyDown(list, { key: "End" })
    fireEvent.keyDown(list, { key: "Delete" })
    const dialog = await screen.findByRole("dialog")
    expect(dialog).toHaveTextContent('Delete "Gamma"?')
    expect(useStore.getState().chats.c).toBeDefined()
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }))
    })
    expect(useStore.getState().chats.c).toBeUndefined()
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole("listbox", { name: "Chats" }))
  })

  it("Escape in the confirmation cancels the delete", async () => {
    const { list } = openMenuWithModals()
    fireEvent.keyDown(list, { key: "End" })
    fireEvent.keyDown(list, { key: "Delete" })
    await screen.findByRole("dialog")
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    })
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(Object.keys(useStore.getState().chats).sort()).toEqual(["a", "b", "c"])
  })

  it("Cancel in the confirmation keeps the chat", async () => {
    const { list } = openMenuWithModals()
    fireEvent.keyDown(list, { key: "Delete" }) // highlighted: active chat Alpha
    const dialog = await screen.findByRole("dialog")
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    })
    expect(useStore.getState().chats.a).toBeDefined()
  })

  // CL-F1: the confirm dialog renders outside the dropdown, so a real mouse
  // click on it (mousedown first) used to count as an outside click: the menu
  // closed and focus fell to <body>.
  function mouseClick(el: HTMLElement) {
    fireEvent.mouseDown(el)
    fireEvent.mouseUp(el)
    fireEvent.click(el)
  }

  it.each([
    ["Delete", ["a", "b"]],
    ["Cancel", ["a", "b", "c"]],
  ])("a mouse click on %s in the confirmation keeps the menu open and focus in it", async (label, remaining) => {
    const { list } = openMenuWithModals()
    fireEvent.keyDown(list, { key: "End" })
    fireEvent.keyDown(list, { key: "Delete" })
    const dialog = await screen.findByRole("dialog")
    await act(async () => {
      mouseClick(within(dialog).getByRole("button", { name: label }))
    })
    expect(Object.keys(useStore.getState().chats).sort()).toEqual(remaining)
    expect(screen.queryByRole("dialog")).toBeNull()
    const listAfter = screen.getByRole("listbox", { name: "Chats" })
    expect(document.activeElement).toBe(listAfter)

    // Once the dialog is gone, an outside mousedown closes the menu again.
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole("listbox")).toBeNull()
  })

  it("Backspace is not a delete shortcut", () => {
    const { list } = openMenuWithModals()
    fireEvent.keyDown(list, { key: "Backspace" })
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(Object.keys(useStore.getState().chats)).toHaveLength(3)
  })
})
