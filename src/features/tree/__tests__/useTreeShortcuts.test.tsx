// @vitest-environment jsdom
// Scope of the tree's document-level shortcuts (RTC-1, RTC-3): F2,
// Delete/Backspace and Escape act only when focus is in the file tree or on
// <body>, never when another widget (chat list, listbox, modal) has the key.
import { useRef } from "react"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EMPTY_USAGE, useStore, type Chat } from "../../../lib/store"
import { ChatList } from "../../ai/ChatList"
import { useFocusTrap } from "../../../layout/useFocusTrap"
import { DndModals } from "../DndModals"
import { requestConfirm, usePromptStore } from "../dndPrompts"
import { useTreeShortcuts } from "../useTreeShortcuts"

function chat(id: string, title: string, updatedAt: number): Chat {
  return { id, title, agent: "claude-code", messages: [], systemPrompt: "", usage: { ...EMPTY_USAGE }, createdAt: 1, updatedAt }
}

function Shortcuts() {
  useTreeShortcuts()
  return null
}

function Tree() {
  return (
    <div role="tree" aria-label="Files">
      <div role="treeitem" aria-selected="true" tabIndex={0} data-testid="row">Important.md</div>
    </div>
  )
}

function Modal({ onEscape }: { onEscape?: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, true, onEscape)
  return (
    <div ref={ref} role="dialog" aria-modal="true">
      <button type="button">Close</button>
    </div>
  )
}

const confirmTitle = () => usePromptStore.getState().confirm?.title

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  usePromptStore.setState({ confirm: null, collision: null })
  useStore.setState({
    rootPath: "/vault",
    selectedPath: "/vault/Important.md",
    selectedPaths: new Set(["/vault/Important.md"]),
    renamingPath: null,
    chats: { a: chat("a", "Alpha", 300), b: chat("b", "Beta", 200) },
    activeChatId: "a",
    aiMessages: [],
  } as never)
})

afterEach(() => {
  usePromptStore.setState({ confirm: null, collision: null })
})

describe("tree Delete/Backspace still works where it belongs", () => {
  it.each([
    ["/vault/Other.md", "Move 2 items to trash?"],
    ["/vault/Outside.md", 'Move "Outside.md" to trash?'],
  ])("uses the multi-selection only when it contains the focused row %s", (path, message) => {
    useStore.setState({ selectedPaths: new Set(["/vault/Important.md", "/vault/Other.md"]) })
    render(<><Shortcuts /><Tree /></>)
    const row = screen.getByTestId("row")
    row.dataset.path = path
    row.focus()
    fireEvent.keyDown(row, { key: "Delete" })
    expect(usePromptStore.getState().confirm?.message).toBe(message)
  })

  for (const key of ["Delete", "Backspace"]) {
    it(`${key} with focus on a tree row asks to trash the selection`, () => {
      render(<><Shortcuts /><Tree /></>)
      const row = screen.getByTestId("row")
      row.focus()
      fireEvent.keyDown(row, { key })
      expect(confirmTitle()).toBe("Move to Trash")
    })

    it(`${key} with nothing focused (<body>) asks to trash the selection`, () => {
      render(<><Shortcuts /><Tree /></>)
      fireEvent.keyDown(document.body, { key })
      expect(confirmTitle()).toBe("Move to Trash")
    })
  }

  it("F2 on a tree row starts renaming", () => {
    render(<><Shortcuts /><Tree /></>)
    const row = screen.getByTestId("row")
    fireEvent.keyDown(row, { key: "F2" })
    expect(useStore.getState().renamingPath).toBe("/vault/Important.md")
  })
})

describe("tree Delete/Backspace never fires from other widgets (RTC-1)", () => {
  for (const key of ["Delete", "Backspace"]) {
    it(`${key} on a highlighted chat never queues "Move to Trash"`, async () => {
      render(<><Shortcuts /><ChatList /></>)
      fireEvent.click(screen.getByRole("button", { name: /Alpha/ }))
      const list = screen.getByRole("listbox")
      list.focus()
      fireEvent.keyDown(list, { key: "ArrowDown" }) // highlight a chat row
      const seen: string[] = []
      const unsub = usePromptStore.subscribe((s) => { if (s.confirm) seen.push(s.confirm.title) })
      await act(async () => { fireEvent.keyDown(list, { key }) })
      unsub()
      expect(seen).not.toContain("Move to Trash")
      expect(confirmTitle()).toBe(key === "Delete" ? "Delete chat" : undefined)
    })
  }

  it("chat-delete confirm settles and Delete keeps working afterwards", async () => {
    render(<><Shortcuts /><ChatList /><DndModals /></>)
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }))
    const list = screen.getByRole("listbox")
    list.focus()
    fireEvent.keyDown(list, { key: "ArrowDown" })
    await act(async () => { fireEvent.keyDown(list, { key: "Delete" }) })
    const dialog = screen.getByRole("dialog")
    expect(dialog).toHaveTextContent("Delete chat")
    // Delete pressed again while the confirm is up must not replace it.
    const confirmBtn = within(dialog).getByRole("button", { name: "Delete" })
    await act(async () => { fireEvent.keyDown(confirmBtn, { key: "Delete" }) })
    expect(confirmTitle()).toBe("Delete chat")
    await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })) })
    expect(confirmTitle()).toBeUndefined()
    // `confirming` was released: Delete opens the prompt again.
    const list2 = screen.getByRole("listbox")
    await act(async () => { fireEvent.keyDown(list2, { key: "Delete" }) })
    expect(confirmTitle()).toBe("Delete chat")
  })

  for (const key of ["Delete", "Backspace"]) {
    it(`${key} inside a plain listbox that doesn't stop propagation is ignored`, () => {
      render(
        <>
          <Shortcuts />
          <div role="listbox" tabIndex={0} data-testid="lb" />
        </>,
      )
      const lb = screen.getByTestId("lb")
      lb.focus()
      fireEvent.keyDown(lb, { key })
      expect(confirmTitle()).toBeUndefined()
    })

    it(`${key} with focus in a modal never reaches the tree handler`, () => {
      render(<><Shortcuts /><Tree /><Modal /></>)
      const btn = screen.getByRole("button", { name: "Close" })
      btn.focus()
      fireEvent.keyDown(btn, { key })
      expect(confirmTitle()).toBeUndefined()
    })

    it(`${key} on <body> while a modal is open is ignored`, () => {
      render(<><Shortcuts /><Tree /><Modal /></>)
      ;(document.activeElement as HTMLElement | null)?.blur()
      fireEvent.keyDown(document.body, { key })
      expect(confirmTitle()).toBeUndefined()
    })

    it(`${key} already handled (defaultPrevented) is ignored`, () => {
      render(<><Shortcuts /><Tree /></>)
      const row = screen.getByTestId("row")
      const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      ev.preventDefault()
      row.dispatchEvent(ev)
      expect(confirmTitle()).toBeUndefined()
    })

    it(`${key} while another confirm is pending does not replace it`, () => {
      render(<><Shortcuts /><Tree /></>)
      void requestConfirm({ title: "Other", message: "m", confirmLabel: "OK", cancelLabel: "Cancel" })
      fireEvent.keyDown(document.body, { key })
      expect(confirmTitle()).toBe("Other")
    })
  }
})

describe("tree Escape (RTC-3)", () => {
  beforeEach(() => {
    useStore.setState({
      selectedPath: "/vault/a.md",
      selectedPaths: new Set(["/vault/a.md", "/vault/b.md"]),
    } as never)
  })

  it("first Escape in a modal closes the modal and leaves the tree selection alone", () => {
    const onEscape = vi.fn()
    render(<><Shortcuts /><Modal onEscape={onEscape} /></>)
    const btn = screen.getByRole("button", { name: "Close" })
    btn.focus()
    fireEvent.keyDown(btn, { key: "Escape" })
    expect(onEscape).toHaveBeenCalledTimes(1)
    expect(useStore.getState().selectedPaths.size).toBe(2)
  })

  it("Escape in the tree still collapses a multi-selection", () => {
    render(<><Shortcuts /><Tree /></>)
    const row = screen.getByTestId("row")
    row.focus()
    fireEvent.keyDown(row, { key: "Escape" })
    expect(useStore.getState().selectedPaths.size).toBe(1)
  })
})
