// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { EMPTY_USAGE, useStore, type Chat } from "../../../lib/store"
import { SystemPromptModal } from "../SystemPromptModal"

function chat(id: string, systemPrompt: string): Chat {
  return {
    id,
    title: id,
    agent: "claude-code",
    messages: [],
    systemPrompt,
    usage: { ...EMPTY_USAGE },
    createdAt: 1,
    updatedAt: 1,
  }
}

beforeEach(() => {
  useStore.setState({ chats: { a: chat("a", "prompt A"), b: chat("b", "prompt B") } })
})

describe("SystemPromptModal", () => {
  it("resets the draft when the chat changes, so Save can't cross-write", () => {
    const onClose = vi.fn()
    const { rerender } = render(<SystemPromptModal chatId="a" onClose={onClose} />)
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(ta.value).toBe("prompt A")
    fireEvent.change(ta, { target: { value: "edited A" } })
    rerender(<SystemPromptModal chatId="b" onClose={onClose} />)
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("prompt B")
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(useStore.getState().chats.b.systemPrompt).toBe("prompt B")
    expect(useStore.getState().chats.a.systemPrompt).toBe("prompt A")
  })

  it("every button is type=button", () => {
    render(<SystemPromptModal chatId="a" onClose={() => {}} />)
    for (const b of screen.getAllByRole("button")) expect(b).toHaveAttribute("type", "button")
  })
})
