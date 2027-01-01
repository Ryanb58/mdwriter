// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const notesState = vi.hoisted(() => ({
  value: { notes: [] as { name: string; path: string; rel: string; mtime?: number }[], status: "ready" as string, error: null },
}))

vi.mock("../../../lib/vaultNotes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/vaultNotes")>()),
  useOnDemandVaultNotes: () => notesState.value,
}))

vi.mock("../useAiSession", () => ({
  sendPrompt: vi.fn(),
  cancelSession: vi.fn(),
  vaultName: (p: string) => p,
}))

vi.mock("../../../lib/imagePaste", () => ({
  readClipboardImageAsPng: vi.fn(async () => null),
}))

vi.mock("../../../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/ipc")>()
  return {
    ...actual,
    ipc: { ...actual.ipc, writeImage: vi.fn(async () => {}), focusWindow: vi.fn() },
  }
})

import { ipc } from "../../../lib/ipc"
import { sendPrompt } from "../useAiSession"
import { useStore } from "../../../lib/store"
import { MessageInput, textRangeFor } from "../MessageInput"
import { readEditorState, renderTextToEditor, setCaretAtTextOffset } from "../composerDOM"

const writeImage = vi.mocked(ipc.writeImage)

function editor(): HTMLDivElement {
  return screen.getByRole("textbox", { name: "Message" }) as HTMLDivElement
}

/** Simulate the user producing `text` with the caret at its end. */
function typeInto(el: HTMLDivElement, text: string) {
  renderTextToEditor(el, text)
  el.focus()
  setCaretAtTextOffset(el, readEditorState(el).text.length)
  fireEvent.input(el)
}

beforeEach(() => {
  // jsdom doesn't implement scrollIntoView (the popover keeps the active row visible).
  Element.prototype.scrollIntoView = vi.fn()
  notesState.value = {
    notes: [{ name: "Alpha", path: "/vault/Alpha.md", rel: "Alpha.md", mtime: 1 }],
    status: "ready",
    error: null,
  }
  writeImage.mockReset()
  writeImage.mockResolvedValue(undefined)
  useStore.setState({
    rootPath: "/vault",
    aiRunning: false,
    aiBusy: null,
    pendingPermissionOrder: [],
    aiDraftRequest: null,
    aiSkillInsertRequest: null,
    editorSelection: null,
    openDoc: null,
  })
})

afterEach(() => {
  document.body.innerHTML = ""
})

describe("textRangeFor (4.C8)", () => {
  it("measures skill pills with the serializer, so offsets after them line up", () => {
    const root = document.createElement("div")
    document.body.appendChild(root)
    renderTextToEditor(root, "[[skill:critique]] see @al")
    const text = readEditorState(root).text
    const start = text.indexOf("@al")
    const range = textRangeFor(root, start, start + 3)!
    expect(range.toString()).toBe("@al")
  })
})

describe("MessageInput composer", () => {
  it("keeps the draft while Enter confirms an IME candidate", () => {
    vi.mocked(sendPrompt).mockClear()
    render(<MessageInput />)
    const el = editor()
    typeInto(el, "東京")
    fireEvent.keyDown(el, { key: "Enter", isComposing: true })
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(readEditorState(el).text).toBe("東京")
  })

  it("replaces an @ trigger that follows a skill pill at the right offsets (4.C8)", () => {
    render(<MessageInput />)
    const el = editor()
    typeInto(el, "[[skill:critique]] see @al")
    // Popover is up; Enter picks the highlighted note.
    expect(screen.getByRole("listbox", { name: "Reference a note" })).toBeInTheDocument()
    fireEvent.keyDown(el, { key: "Enter" })
    expect(readEditorState(el).text).toBe("[[skill:critique]] see [[Alpha]] ")
  })

  it("keeps text typed while an image paste is still being written (4.C8)", async () => {
    let finishWrite!: () => void
    writeImage.mockImplementation(() => new Promise<void>((r) => { finishWrite = r }))
    render(<MessageInput />)
    const el = editor()
    typeInto(el, "before")
    const file = { type: "image/png", arrayBuffer: async () => new ArrayBuffer(4) }
    await act(async () => {
      fireEvent.paste(el, {
        clipboardData: {
          items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
          files: [],
          types: ["Files"],
          getData: () => "",
        },
      })
    })
    expect(writeImage).toHaveBeenCalledTimes(1)
    // User keeps typing while the write is in flight.
    act(() => typeInto(el, "before and after"))
    await act(async () => {
      finishWrite()
    })
    const { text } = readEditorState(el)
    expect(text.startsWith("before and after\n![paste-")).toBe(true)
    expect(text).toContain("](.mdwriter/chat-attachments/paste-")
  })

  it("ignores a paste another handler already claimed (4.C6)", async () => {
    render(<MessageInput />)
    const el = editor()
    typeInto(el, "hello")
    const claim = (e: Event) => e.preventDefault()
    document.addEventListener("paste", claim, true)
    try {
      const file = { type: "image/png", arrayBuffer: async () => new ArrayBuffer(4) }
      await act(async () => {
        fireEvent.paste(el, {
          clipboardData: {
            items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
            files: [],
            types: ["Files"],
            getData: () => "pasted text",
          },
        })
      })
    } finally {
      document.removeEventListener("paste", claim, true)
    }
    expect(writeImage).not.toHaveBeenCalled()
    expect(readEditorState(el).text).toBe("hello")
  })

  it("Shift+Enter at the end leaves a zero-width sentinel <br> and serializes one newline", () => {
    render(<MessageInput />)
    const el = editor()
    typeInto(el, "one")
    fireEvent.keyDown(el, { key: "Enter", shiftKey: true })
    expect(el.querySelectorAll("br")).toHaveLength(2)
    expect(el.querySelectorAll("br[data-composer-sentinel]")).toHaveLength(1)
    expect(readEditorState(el)).toEqual({ text: "one\n", caret: 4 })
  })

  it("wires the composer to its popover with listbox/option ARIA", () => {
    render(<MessageInput />)
    const el = editor()
    typeInto(el, "see @")
    const list = screen.getByRole("listbox", { name: "Reference a note" })
    expect(el).toHaveAttribute("aria-controls", list.id)
    const option = screen.getByRole("option", { name: /Alpha/ })
    expect(option).toHaveAttribute("aria-selected", "true")
    expect(el).toHaveAttribute("aria-activedescendant", option.id)
  })

  it("shows a loading row instead of 'No matching notes.' while notes load", () => {
    notesState.value = { notes: [], status: "loading", error: null }
    render(<MessageInput />)
    typeInto(editor(), "see @")
    expect(screen.getByText("Loading notes…")).toBeInTheDocument()
    expect(screen.queryByText("No matching notes.")).toBeNull()
  })

  it("slash popover exposes options with aria-selected and arrow navigation", () => {
    render(<MessageInput />)
    const el = editor()
    typeInto(el, "/")
    const options = screen.getAllByRole("option")
    expect(options.length).toBeGreaterThan(1)
    expect(options[0]).toHaveAttribute("aria-selected", "true")
    fireEvent.keyDown(el, { key: "ArrowDown" })
    const after = screen.getAllByRole("option")
    expect(after[1]).toHaveAttribute("aria-selected", "true")
    expect(el).toHaveAttribute("aria-activedescendant", after[1].id)
  })

  it("all composer buttons are type=button", () => {
    render(<MessageInput />)
    for (const b of screen.getAllByRole("button")) expect(b).toHaveAttribute("type", "button")
  })
})
