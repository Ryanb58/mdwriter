// @vitest-environment jsdom
import { StrictMode } from "react"
import { createElement } from "react"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const harness = vi.hoisted(() => {
  const storeState = {
    pendingScroll: null as null | {
      kind: "find-block" | "vault-reveal"
      path: string
      blockId?: string
      from?: number
      to?: number
      requestId?: number
      line?: number
      matchText?: string
      occurrence?: number
    },
    openDoc: null as null | { path: string },
    rootPath: "/vault" as string | null,
    selectedPath: "/vault/title.md" as string | null,
    editorMode: "block" as "block" | "raw",
    settings: { imagesLocation: "vault-assets", imageFilenameTemplate: "{date}" },
    blockTextIndex: null as null | { path: string; docKey: string; blocks: unknown[] },
    pendingCursorAtEnd: null,
    setPendingScroll: vi.fn(),
    setBlockTextIndex: vi.fn(),
    setPendingCursorAtEnd: vi.fn(),
    setEditorSelection: vi.fn(),
    setHeadingCommittedPath: vi.fn(),
  }
  const editor = {
    document: [{ id: "empty", type: "paragraph", content: [] }] as Array<{
      id: string
      type: string
      content: unknown[]
      children?: Array<{ id: string; type: string; content: unknown[] }>
    }>,
    tryParseMarkdownToBlocks: vi.fn(),
    replaceBlocks: vi.fn(),
    blocksToMarkdownLossy: vi.fn(),
    isFocused: vi.fn(() => true),
    getTextCursorPosition: vi.fn(() => undefined as undefined | { block: { id: string } }),
    setTextCursorPosition: vi.fn(),
    focus: vi.fn(),
    onSelectionChange: vi.fn(() => vi.fn()),
    getSelectedText: vi.fn(() => ""),
  }
  const findCleanup = vi.fn()
  const listeners = new Set<(state: typeof storeState, prev: typeof storeState) => void>()

  return {
    editor,
    listeners,
    setStoreState(patch: Partial<typeof storeState>) {
      const prev = { ...storeState }
      Object.assign(storeState, patch)
      for (const listener of [...listeners]) listener(storeState, prev)
    },
    suggestionMenus: {} as Record<string, {
      getItems: (query: string) => Promise<unknown[]>
      suggestionMenuComponent?: (props: Record<string, unknown>) => unknown
    }>,
    menuOpen: false,
    fetchVaultNotes: vi.fn(),
    readClipboardImageAsPng: vi.fn(),
    readText: vi.fn(),
    showToast: vi.fn(),
    onChange: null as null | (() => Promise<void> | void),
    storeState,
    findCleanup,
    highlightBlockFindTarget: vi.fn(() => ({
      exact: true,
      cleanup: findCleanup,
    })),
  }
})

vi.mock("@blocknote/react", () => ({
  useCreateBlockNote: () => harness.editor,
  SuggestionMenuController: (props: {
    triggerCharacter: string
    getItems: (query: string) => Promise<unknown[]>
    suggestionMenuComponent?: (props: Record<string, unknown>) => unknown
  }) => {
    harness.suggestionMenus[props.triggerCharacter] = props
    return harness.menuOpen && props.suggestionMenuComponent
      ? createElement(props.suggestionMenuComponent as never, { items: [] } as never)
      : null
  },
}))

vi.mock("../WikilinkSuggestionMenu", () => ({
  WikilinkSuggestionMenu: () => null,
}))

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  readText: harness.readText,
}))

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => path,
}))

vi.mock("../../../lib/imagePaste", () => ({
  saveImage: vi.fn(),
  guessMimeFromName: vi.fn(),
  readClipboardImageAsPng: harness.readClipboardImageAsPng,
  resolveAgainstDocDir: (_doc: string, rel: string) => rel,
}))

vi.mock("../../../lib/toast", () => ({
  showToast: harness.showToast,
  errorText: (err: unknown) => String(err),
}))

vi.mock("@blocknote/mantine", async () => {
  const React = await import("react")
  return {
    BlockNoteView: ({ onChange, children, editable }: { onChange: () => Promise<void>; children?: unknown; editable?: boolean }) => {
      harness.onChange = onChange
      return React.createElement(
        "div",
        { "data-id": "title", "data-testid": "bn-view", "data-editable": String(editable !== false) },
        "Title",
        React.createElement("input", { "aria-label": "Link URL" }),
        children as never,
      )
    },
  }
})

vi.mock("../../settings/useTheme", () => ({
  useResolvedTheme: () => "light",
}))

vi.mock("../../../lib/store", () => {
  const useStore = Object.assign(
    (selector: (state: typeof harness.storeState) => unknown) =>
      selector(harness.storeState),
    {
      getState: () => harness.storeState,
      subscribe: (listener: (state: typeof harness.storeState, prev: typeof harness.storeState) => void) => {
        harness.listeners.add(listener)
        return () => harness.listeners.delete(listener)
      },
    },
  )
  return { useStore }
})

vi.mock("../../../lib/vaultNotes", () => ({
  useLoadedVaultNotes: () => [],
  fetchVaultNotes: harness.fetchVaultNotes,
}))

vi.mock("../wikilinkInline", () => ({
  editorSchema: {},
  setWikilinkNotes: vi.fn(),
}))

vi.mock("../wikilinkRoundtrip", () => ({
  hydrateWikilinkBlocks: (blocks: unknown) => blocks,
  preprocessWikilinks: (markdown: string) => markdown,
  postprocessWikilinks: (markdown: string) => markdown,
}))

vi.mock("../useLinkActivation", () => ({
  useLinkActivation: vi.fn(),
}))

vi.mock("../MarkdownEditorUi", () => ({
  MarkdownFormattingToolbar: () => null,
  MarkdownSideMenu: () => null,
  isUnsupportedMarkdownShortcut: () => false,
}))

vi.mock("../markdownSlashMenu", () => ({
  filterMarkdownSlashMenuItems: () => [],
}))

vi.mock("../markdownTables", () => ({
  MarkdownTableHandles: () => null,
}))

vi.mock("../blockFindHighlight", () => ({
  highlightBlockFindTarget: harness.highlightBlockFindTarget,
}))

import { BlockEditor, createVaultNoteSessionCache } from "../BlockEditor"
import { flushPendingBlockExports } from "../blockEditorHydration"
import { markFindTarget, useFindState } from "../findState"

describe("BlockEditor initialization", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    harness.onChange = null
    harness.listeners.clear()
    harness.menuOpen = false
    harness.suggestionMenus = {}
    harness.fetchVaultNotes.mockResolvedValue([])
    harness.storeState.rootPath = "/vault"
    harness.storeState.selectedPath = "/vault/title.md"
    harness.storeState.editorMode = "block"
    useFindState.setState({ open: false, lastTarget: null })
    document.body.innerHTML = ""
    harness.storeState.pendingScroll = null
    harness.storeState.openDoc = { path: "/vault/title.md" }
    harness.storeState.blockTextIndex = null
    harness.storeState.setBlockTextIndex.mockImplementation((index) => {
      harness.storeState.blockTextIndex = index
    })
    harness.editor.document = [{ id: "empty", type: "paragraph", content: [] }]
    harness.editor.tryParseMarkdownToBlocks.mockResolvedValue([
      { id: "title", type: "heading", content: [{ type: "text", text: "Title" }] },
    ])
    harness.editor.blocksToMarkdownLossy.mockResolvedValue("# Title\n")
    harness.editor.isFocused.mockReturnValue(true)
    harness.editor.replaceBlocks.mockImplementation((_oldBlocks, newBlocks) => {
      harness.editor.document = newBlocks
      void harness.onChange?.()
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it("does not export hydration changes but emits the next user change", async () => {
    const onChangeMarkdown = vi.fn()

    render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={onChangeMarkdown}
        docKey="notes/title.md:1"
      />,
    )

    await waitFor(() => {
      expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(onChangeMarkdown).not.toHaveBeenCalled()
    expect(harness.editor.blocksToMarkdownLossy).not.toHaveBeenCalled()

    harness.editor.blocksToMarkdownLossy.mockResolvedValue("# Changed\n")
    await act(async () => {
      await harness.onChange?.()
    })

    // 1B2: the export is debounced, so it lands after the trailing delay.
    await waitFor(() => {
      expect(onChangeMarkdown).toHaveBeenCalledTimes(1)
    })
    expect(onChangeMarkdown).toHaveBeenCalledWith("# Changed\n")
  })

  it("skips the heading-commit publish unless auto-rename can use it (1B9)", async () => {
    // onChange is gated until hydration commits, so wait for it before firing.
    const renderEditor = () => {
      harness.editor.replaceBlocks.mockClear()
      const view = render(
        <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="k:1" />,
      )
      return view
    }
    const hydrated = () =>
      waitFor(() => expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1))
    const settings = harness.storeState.settings as Record<string, unknown>
    const publish = harness.storeState.setHeadingCommittedPath

    // Setting off, untitled file: irrelevant.
    settings.autoRenameFromH1 = false
    harness.storeState.openDoc = { path: "/vault/untitled.md" }
    let view = renderEditor()
    await hydrated()
    publish.mockClear()
    await act(async () => harness.onChange?.())
    expect(publish).not.toHaveBeenCalled()
    view.unmount()

    // Setting on, but a named file: irrelevant.
    settings.autoRenameFromH1 = true
    harness.storeState.openDoc = { path: "/vault/title.md" }
    view = renderEditor()
    await hydrated()
    publish.mockClear()
    await act(async () => harness.onChange?.())
    expect(publish).not.toHaveBeenCalled()
    view.unmount()

    // Setting on + untitled file: published as before.
    harness.storeState.openDoc = { path: "/vault/untitled 2.md" }
    view = renderEditor()
    await hydrated()
    publish.mockClear()
    await act(async () => harness.onChange?.())
    expect(publish).toHaveBeenCalledWith(null)
    view.unmount()
    delete settings.autoRenameFromH1
  })

  it("flushes the pending export before publishing the heading commit", async () => {
    const settings = harness.storeState.settings as Record<string, unknown>
    settings.autoRenameFromH1 = true
    harness.storeState.openDoc = { path: "/vault/untitled.md" }
    const order: string[] = []
    const onChangeMarkdown = vi.fn(() => {
      order.push("markdown")
    })
    try {
      render(
        <BlockEditor
          initialMarkdown="# "
          onChangeMarkdown={onChangeMarkdown}
          docKey="/vault/untitled.md#1"
        />,
      )
      await waitFor(() => {
        expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1)
      })
      await act(async () => Promise.resolve())
      onChangeMarkdown.mockClear()
      order.length = 0
      harness.storeState.setHeadingCommittedPath.mockClear()
      harness.storeState.setHeadingCommittedPath.mockImplementation((path: unknown) => {
        order.push(`commit:${String(path)}`)
      })

      // The user typed an H1, then pressed Enter: a second block exists and the
      // cursor sits on it, all within the 200ms export debounce window.
      harness.editor.document = [
        { id: "h", type: "heading", props: { level: 1 }, content: [{ type: "text", text: "Plan" }] },
        { id: "p", type: "paragraph", content: [] },
      ] as never
      harness.editor.getTextCursorPosition.mockReturnValue({ block: { id: "p" } })
      harness.editor.blocksToMarkdownLossy.mockReturnValue("# Plan\n")

      act(() => {
        void harness.onChange?.()
      })

      // Synchronously, well before the debounce timer could have fired.
      expect(order).toEqual(["markdown", "commit:/vault/untitled.md"])
      expect(onChangeMarkdown).toHaveBeenCalledWith("# Plan\n")
    } finally {
      harness.storeState.setHeadingCommittedPath.mockReset()
      harness.editor.getTextCursorPosition.mockReset()
      delete settings.autoRenameFromH1
    }
  })

  it("hydrates the note when Strict Mode replays mount effects", async () => {
    render(
      <StrictMode>
        <BlockEditor
          initialMarkdown="# Title"
          onChangeMarkdown={vi.fn()}
          docKey="notes/title.md:1"
        />
      </StrictMode>,
    )

    await waitFor(() => {
      expect(harness.editor.document[0]).toMatchObject({
        id: "title",
        type: "heading",
      })
    })
  })

  it("restores focus on the next animation frame after mounting", async () => {
    let focusFrame: FrameRequestCallback | null = null
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      focusFrame = callback
      return 1
    }))
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    harness.editor.isFocused.mockReturnValue(false)

    render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={vi.fn()}
        docKey="notes/title.md:1"
      />,
    )

    await waitFor(() => {
      expect(harness.editor.setTextCursorPosition).toHaveBeenCalledTimes(1)
    })
    expect(harness.editor.focus).not.toHaveBeenCalled()
    expect(focusFrame).not.toBeNull()

    act(() => focusFrame?.(0))

    expect(harness.editor.focus).toHaveBeenCalledTimes(1)
  })

  it("does not take cursor or focus from an open Find bar during hydration", async () => {
    harness.editor.isFocused.mockReturnValue(false)
    const find = render(<div data-find-bar><input aria-label="Find in note" /></div>)
    const input = find.getByRole("textbox", { name: "Find in note" })
    input.focus()

    render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={vi.fn()}
        docKey="notes/title.md:1"
      />,
    )
    await waitFor(() => {
      expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1)
    })

    expect(input).toHaveFocus()
    expect(harness.editor.setTextCursorPosition).not.toHaveBeenCalled()
    expect(harness.editor.focus).not.toHaveBeenCalled()
  })

  it("does not restore editor focus if Find receives focus before the frame", async () => {
    let focusFrame: FrameRequestCallback | null = null
    vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
      focusFrame = callback
      return 1
    }))
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
    harness.editor.isFocused.mockReturnValue(false)

    render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={vi.fn()}
        docKey="notes/title.md:1"
      />,
    )
    await waitFor(() => {
      expect(harness.editor.setTextCursorPosition).toHaveBeenCalledTimes(1)
    })
    expect(focusFrame).not.toBeNull()

    const find = render(<div data-find-bar><input aria-label="Find in note" /></div>)
    const input = find.getByRole("textbox", { name: "Find in note" })
    input.focus()
    act(() => focusFrame?.(0))

    expect(input).toHaveFocus()
    expect(harness.editor.focus).not.toHaveBeenCalled()
  })

  it("publishes rendered block text after hydration and user changes", async () => {
    harness.editor.tryParseMarkdownToBlocks.mockResolvedValue([
      {
        id: "title",
        type: "paragraph",
        content: [
          { type: "text", text: "Visible " },
          { type: "wikilink", props: { target: "Hidden", alias: "Alias" } },
        ],
        children: [{
          id: "child",
          type: "paragraph",
          content: [{ type: "text", text: "Nested" }],
        }],
      },
    ])
    // 1B6: the index is only published while Find is open.
    useFindState.setState({ open: true })
    const view = render(
      <BlockEditor
        initialMarkdown="Visible [[Hidden|Alias]]"
        onChangeMarkdown={vi.fn()}
        docKey="/vault/title.md#2"
      />,
    )

    await waitFor(() => {
      expect(harness.storeState.setBlockTextIndex).toHaveBeenCalledWith({
        path: "/vault/title.md",
        docKey: "/vault/title.md#2",
        blocks: [
          { blockId: "title", text: "Visible Alias" },
          { blockId: "child", text: "Nested" },
        ],
      })
    })

    harness.editor.document = [{
      id: "title",
      type: "paragraph",
      content: [{ type: "text", text: "Changed" }],
    }]
    harness.editor.blocksToMarkdownLossy.mockResolvedValue("Changed")
    await act(async () => harness.onChange?.())
    // Debounced while Find is open.
    await waitFor(() => {
      expect(harness.storeState.setBlockTextIndex).toHaveBeenLastCalledWith({
        path: "/vault/title.md",
        docKey: "/vault/title.md#2",
        blocks: [{ blockId: "title", text: "Changed" }],
      })
    })

    view.unmount()
    expect(harness.storeState.setBlockTextIndex).toHaveBeenLastCalledWith(null)
  })

  it("shows an exact block target without moving or consuming the editor selection", async () => {
    harness.storeState.pendingScroll = {
      kind: "find-block",
      path: "/vault/title.md",
      blockId: "title",
      from: 1,
      to: 4,
      requestId: 7,
    }

    render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={vi.fn()}
        docKey="/vault/title.md#2"
      />,
    )

    await waitFor(() => {
      expect(harness.highlightBlockFindTarget).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        { blockId: "title", from: 1, to: 4, scroll: true },
      )
    })
    expect(harness.editor.setTextCursorPosition).not.toHaveBeenCalled()
    expect(harness.storeState.setPendingScroll).not.toHaveBeenCalled()
  })

  it("clears the previous overlay immediately when the next block is missing", async () => {
    harness.storeState.pendingScroll = {
      kind: "find-block",
      path: "/vault/title.md",
      blockId: "title",
      from: 1,
      to: 4,
      requestId: 7,
    }
    const view = render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={vi.fn()}
        docKey="/vault/title.md#2"
      />,
    )
    await waitFor(() => {
      expect(harness.highlightBlockFindTarget).toHaveBeenCalledTimes(1)
    })
    expect(harness.findCleanup).not.toHaveBeenCalled()

    harness.storeState.pendingScroll = {
      kind: "find-block",
      path: "/vault/title.md",
      blockId: "not-rendered",
      from: 0,
      to: 3,
      requestId: 8,
    }
    view.rerender(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={vi.fn()}
        docKey="/vault/title.md#2"
      />,
    )
    await act(async () => Promise.resolve())

    expect(harness.findCleanup).toHaveBeenCalledTimes(1)
    expect(harness.highlightBlockFindTarget).toHaveBeenCalledTimes(1)
  })

  it("drops an asynchronous markdown export that finishes after unmount", async () => {
    const onChangeMarkdown = vi.fn()
    const view = render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={onChangeMarkdown}
        docKey="/vault/title.md#2"
      />,
    )
    await waitFor(() => {
      expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1)
    })
    onChangeMarkdown.mockClear()

    let resolveExport!: (markdown: string) => void
    const exportResult = new Promise<string>((resolve) => {
      resolveExport = resolve
    })
    harness.editor.blocksToMarkdownLossy.mockReturnValue(exportResult)
    await act(async () => {
      await harness.onChange?.()
    })
    // Debounced: nothing serialized yet. Unmount flushes the pending export,
    // which is then invalidated before its async result arrives.
    expect(harness.editor.blocksToMarkdownLossy).not.toHaveBeenCalled()

    view.unmount()
    expect(harness.editor.blocksToMarkdownLossy).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveExport("# Stale\n")
      await exportResult
    })

    expect(onChangeMarkdown).not.toHaveBeenCalled()
  })

  async function mountHydrated(onChangeMarkdown = vi.fn()) {
    const view = render(
      <BlockEditor
        initialMarkdown="# Title"
        onChangeMarkdown={onChangeMarkdown}
        docKey="/vault/title.md#2"
      />,
    )
    await waitFor(() => {
      expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1)
    })
    await act(async () => Promise.resolve())
    onChangeMarkdown.mockClear()
    harness.editor.blocksToMarkdownLossy.mockClear()
    const host = view.container.firstElementChild as HTMLElement
    return { view, host, onChangeMarkdown }
  }

  describe("debounced markdown export (1B2)", () => {
    it("debounces exports and keeps the final keystroke", async () => {
      const { onChangeMarkdown } = await mountHydrated()
      harness.editor.blocksToMarkdownLossy.mockImplementation(
        () => `${(harness.editor.document[0].content[0] as { text: string }).text}\n`,
      )
      for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
        harness.editor.document = [{ id: "p", type: "paragraph", content: [{ type: "text", text }] }]
        act(() => {
          void harness.onChange?.()
        })
      }
      expect(onChangeMarkdown).not.toHaveBeenCalled()
      expect(harness.editor.blocksToMarkdownLossy).not.toHaveBeenCalled()
      await waitFor(() => expect(onChangeMarkdown).toHaveBeenCalledTimes(1))
      expect(onChangeMarkdown).toHaveBeenCalledWith("Hello\n")
      expect(harness.editor.blocksToMarkdownLossy).toHaveBeenCalledTimes(1)
    })

    it("never lets an older export resolve over newer text", async () => {
      const { host, onChangeMarkdown } = await mountHydrated()
      const resolvers: Array<(md: string) => void> = []
      harness.editor.blocksToMarkdownLossy.mockImplementation(
        () => new Promise<string>((resolve) => resolvers.push(resolve)),
      )
      act(() => {
        void harness.onChange?.()
      })
      fireEvent.focusOut(host)
      act(() => {
        void harness.onChange?.()
      })
      fireEvent.focusOut(host)
      expect(resolvers).toHaveLength(2)

      await act(async () => {
        resolvers[1]("newer\n")
        await Promise.resolve()
      })
      await act(async () => {
        resolvers[0]("older\n")
        await Promise.resolve()
      })

      expect(onChangeMarkdown).toHaveBeenCalledTimes(1)
      expect(onChangeMarkdown).toHaveBeenLastCalledWith("newer\n")
    })

    it("flushes synchronously on blur", async () => {
      const { host, onChangeMarkdown } = await mountHydrated()
      harness.editor.blocksToMarkdownLossy.mockReturnValue("blurred\n")
      act(() => {
        void harness.onChange?.()
      })
      fireEvent.focusOut(host)
      expect(onChangeMarkdown).toHaveBeenCalledWith("blurred\n")
    })

    it("flushes synchronously on unmount", async () => {
      const { view, onChangeMarkdown } = await mountHydrated()
      harness.editor.blocksToMarkdownLossy.mockReturnValue("last key\n")
      act(() => {
        void harness.onChange?.()
      })
      view.unmount()
      expect(onChangeMarkdown).toHaveBeenCalledTimes(1)
      expect(onChangeMarkdown).toHaveBeenCalledWith("last key\n")
    })

    it("flushes when the editor mode or selected file changes", async () => {
      const { onChangeMarkdown } = await mountHydrated()
      harness.editor.blocksToMarkdownLossy.mockReturnValue("before raw\n")
      act(() => {
        void harness.onChange?.()
      })
      act(() => harness.setStoreState({ editorMode: "raw" }))
      expect(onChangeMarkdown).toHaveBeenLastCalledWith("before raw\n")

      harness.editor.blocksToMarkdownLossy.mockReturnValue("before nav\n")
      act(() => {
        void harness.onChange?.()
      })
      act(() => harness.setStoreState({ selectedPath: "/vault/other.md" }))
      expect(onChangeMarkdown).toHaveBeenLastCalledWith("before nav\n")
    })

    it("flushes through the save-flush registry", async () => {
      const { onChangeMarkdown } = await mountHydrated()
      harness.editor.blocksToMarkdownLossy.mockReturnValue("saved\n")
      act(() => {
        void harness.onChange?.()
      })
      flushPendingBlockExports()
      expect(onChangeMarkdown).toHaveBeenCalledWith("saved\n")
      // Nothing pending afterwards: a second flush is a no-op.
      flushPendingBlockExports()
      expect(harness.editor.blocksToMarkdownLossy).toHaveBeenCalledTimes(1)
    })
  })

  describe("Find index publishing (1B6)", () => {
    it("does not build the index while Find is closed and publishes once on open", async () => {
      await mountHydrated()
      expect(harness.storeState.setBlockTextIndex).not.toHaveBeenCalled()
      act(() => {
        void harness.onChange?.()
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(harness.storeState.setBlockTextIndex).not.toHaveBeenCalled()

      act(() => useFindState.getState().setOpen(true))
      expect(harness.storeState.setBlockTextIndex).toHaveBeenCalledTimes(1)
      expect(harness.storeState.setBlockTextIndex).toHaveBeenLastCalledWith(
        expect.objectContaining({ docKey: "/vault/title.md#2" }),
      )

      act(() => useFindState.getState().setOpen(false))
      expect(harness.storeState.setBlockTextIndex).toHaveBeenLastCalledWith(null)
    })

    it("does not scroll a block Find target refreshed after an edit (4.C3)", async () => {
      markFindTarget(9, false)
      harness.storeState.pendingScroll = {
        kind: "find-block",
        path: "/vault/title.md",
        blockId: "title",
        from: 1,
        to: 4,
        requestId: 9,
      }
      render(
        <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="/vault/title.md#2" />,
      )
      await waitFor(() => {
        expect(harness.highlightBlockFindTarget).toHaveBeenCalledWith(
          expect.any(HTMLElement),
          { blockId: "title", from: 1, to: 4, scroll: false },
        )
      })
    })
  })

  describe("paste and focus scoping", () => {
    function wkImagePaste(target: EventTarget) {
      const event = new Event("paste", { bubbles: true, cancelable: true })
      Object.defineProperty(event, "clipboardData", {
        value: { types: ["Files"], items: [], files: [] },
      })
      target.dispatchEvent(event)
      return event
    }

    it("ignores a paste aimed outside the editor host (4.C6)", async () => {
      const { host } = await mountHydrated()
      const composer = document.createElement("textarea")
      document.body.append(composer)

      const outside = wkImagePaste(composer)
      expect(outside.defaultPrevented).toBe(false)
      expect(harness.readClipboardImageAsPng).not.toHaveBeenCalled()

      harness.readClipboardImageAsPng.mockResolvedValue(null)
      const inside = wkImagePaste(host.querySelector("[data-id]")!)
      expect(inside.defaultPrevented).toBe(true)
      expect(harness.readClipboardImageAsPng).toHaveBeenCalledTimes(1)
    })

    it("does not auto-focus over an input that owns focus elsewhere (4.S2)", async () => {
      harness.editor.isFocused.mockReturnValue(false)
      const composer = document.createElement("textarea")
      document.body.append(composer)
      composer.focus()

      await mountHydrated()

      expect(composer).toHaveFocus()
      expect(harness.editor.setTextCursorPosition).not.toHaveBeenCalled()
      expect(harness.editor.focus).not.toHaveBeenCalled()
    })

    it("does not auto-focus over an open modal (4.S2)", async () => {
      harness.editor.isFocused.mockReturnValue(false)
      const modal = document.createElement("div")
      modal.setAttribute("aria-modal", "true")
      const button = document.createElement("button")
      modal.append(button)
      document.body.append(modal)
      button.focus()

      await mountHydrated()

      expect(button).toHaveFocus()
      expect(harness.editor.setTextCursorPosition).not.toHaveBeenCalled()
    })

    it("leaves Cmd+Shift+V alone inside an input and toasts clipboard failures (4.S3)", async () => {
      const { host } = await mountHydrated()
      const urlInput = host.querySelector("input")!
      const inInput = fireEvent.keyDown(urlInput, { key: "v", metaKey: true, shiftKey: true })
      expect(inInput).toBe(true) // not prevented
      expect(harness.readText).not.toHaveBeenCalled()

      harness.readText.mockRejectedValue(new Error("denied"))
      const inEditor = fireEvent.keyDown(host.querySelector("[data-id]")!, {
        key: "v",
        metaKey: true,
        shiftKey: true,
      })
      expect(inEditor).toBe(false)
      await waitFor(() => expect(harness.showToast).toHaveBeenCalledTimes(1))
      expect(harness.showToast.mock.calls[0][1]).toEqual({ kind: "error" })
    })
  })

  it("keeps the host hidden until hydration commits (4.S17)", async () => {
    let resolveParse!: (blocks: unknown[]) => void
    harness.editor.tryParseMarkdownToBlocks.mockReturnValue(
      new Promise((resolve) => {
        resolveParse = resolve
      }),
    )
    const view = render(
      <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="/vault/title.md#2" />,
    )
    const host = view.container.firstElementChild as HTMLElement
    expect(host.style.visibility).toBe("hidden")

    await act(async () => {
      resolveParse([{ id: "title", type: "heading", content: [{ type: "text", text: "Title" }] }])
    })
    await waitFor(() => expect(host.style.visibility).toBe(""))
    expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1)
  })

  it("reveals the host even when parsing fails (4.S17)", async () => {
    harness.editor.tryParseMarkdownToBlocks.mockRejectedValue(new Error("bad md"))
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const view = render(
      <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="/vault/title.md#2" />,
    )
    const host = view.container.firstElementChild as HTMLElement
    await waitFor(() => expect(host.style.visibility).toBe(""))
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("reveals the host without an unhandled rejection when replaceBlocks throws (4.S17)", async () => {
    harness.editor.replaceBlocks.mockImplementation(() => {
      throw new Error("invalid block")
    })
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const onUnhandled = vi.fn()
    // The app tsconfig has no Node types; reach the test runner's process.
    const nodeProcess = (globalThis as unknown as {
      process: {
        on(event: "unhandledRejection", fn: (reason: unknown) => void): void
        off(event: "unhandledRejection", fn: (reason: unknown) => void): void
      }
    }).process
    nodeProcess.on("unhandledRejection", onUnhandled)
    const onChangeMarkdown = vi.fn()
    try {
      const view = render(
        <BlockEditor initialMarkdown="# Title" onChangeMarkdown={onChangeMarkdown} docKey="/vault/title.md#2" />,
      )
      const host = view.container.firstElementChild as HTMLElement
      await waitFor(() => expect(harness.editor.replaceBlocks).toHaveBeenCalled())
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50))
      })
      expect(host.style.visibility).toBe("")
      expect(onUnhandled).not.toHaveBeenCalled()
      expect(consoleError).toHaveBeenCalled()
      // Like a parse failure, the half-loaded editor must never export over
      // the file on a later change.
      harness.editor.blocksToMarkdownLossy.mockReturnValue("clobber\n")
      act(() => {
        void harness.onChange?.()
      })
      flushPendingBlockExports()
      expect(onChangeMarkdown).not.toHaveBeenCalled()
    } finally {
      nodeProcess.off("unhandledRejection", onUnhandled)
      consoleError.mockRestore()
    }
  })

  // S17-F1: after a failed hydration nothing typed is ever saved, so the user
  // must be told (once) and the editor locked instead of silently eating edits.
  describe("hydration failure feedback (S17-F1)", () => {
    const LOAD_FAILED = "Couldn't load this note in block mode — switch to raw to edit it."
    const editableAttr = (view: ReturnType<typeof render>) =>
      view.getByTestId("bn-view").getAttribute("data-editable")
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
      })

    it("toasts once and locks the editor when parsing fails", async () => {
      harness.editor.tryParseMarkdownToBlocks.mockRejectedValue(new Error("bad md"))
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        const view = render(
          <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="/vault/title.md#2" />,
        )
        await waitFor(() => expect(harness.showToast).toHaveBeenCalledTimes(1))
        await settle()
        expect(harness.showToast).toHaveBeenCalledTimes(1)
        expect(harness.showToast).toHaveBeenCalledWith(LOAD_FAILED, { kind: "error" })
        expect(editableAttr(view)).toBe("false")
      } finally {
        consoleError.mockRestore()
      }
    })

    it("toasts once and locks the editor when replaceBlocks throws, still never exporting", async () => {
      harness.editor.replaceBlocks.mockImplementation(() => {
        throw new Error("invalid block")
      })
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
      const onChangeMarkdown = vi.fn()
      try {
        const view = render(
          <BlockEditor initialMarkdown="# Title" onChangeMarkdown={onChangeMarkdown} docKey="/vault/title.md#2" />,
        )
        await waitFor(() => expect(harness.showToast).toHaveBeenCalledTimes(1))
        await settle()
        expect(harness.showToast).toHaveBeenCalledTimes(1)
        expect(harness.showToast).toHaveBeenCalledWith(LOAD_FAILED, { kind: "error" })
        expect(editableAttr(view)).toBe("false")
        act(() => {
          void harness.onChange?.()
        })
        flushPendingBlockExports()
        expect(onChangeMarkdown).not.toHaveBeenCalled()
      } finally {
        consoleError.mockRestore()
      }
    })

    it("does not toast and stays editable on a successful load", async () => {
      const view = render(
        <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="/vault/title.md#2" />,
      )
      await waitFor(() => expect(harness.editor.replaceBlocks).toHaveBeenCalledTimes(1))
      await settle()
      expect(harness.showToast).not.toHaveBeenCalled()
      expect(editableAttr(view)).toBe("true")
    })

    it("a later successful load of the next note unlocks the editor", async () => {
      harness.editor.tryParseMarkdownToBlocks.mockRejectedValueOnce(new Error("bad md"))
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        const view = render(
          <BlockEditor initialMarkdown="# Bad" onChangeMarkdown={vi.fn()} docKey="/vault/bad.md#1" />,
        )
        await waitFor(() => expect(editableAttr(view)).toBe("false"))
        view.rerender(
          <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="/vault/title.md#1" />,
        )
        await waitFor(() => expect(editableAttr(view)).toBe("true"))
        expect(harness.showToast).toHaveBeenCalledTimes(1)
      } finally {
        consoleError.mockRestore()
      }
    })
  })

  describe("[[ note fetch per popup session (1B8)", () => {
    it("fetches vault notes once while typing 13 characters", async () => {
      harness.fetchVaultNotes.mockResolvedValue([
        { name: "Alpha", rel: "Alpha.md" },
        { name: "Beta", rel: "b/Beta.md" },
      ])
      harness.menuOpen = true
      const { view } = await mountHydrated()
      const menu = harness.suggestionMenus["[["]
      const query = "abcdefghijklm"
      for (let i = 0; i <= query.length; i += 1) {
        await menu.getItems(query.slice(0, i))
      }
      expect(harness.fetchVaultNotes).toHaveBeenCalledTimes(1)

      // Closing the menu ends the session; the next popup fetches fresh notes.
      harness.menuOpen = false
      view.rerender(
        <BlockEditor initialMarkdown="# Title" onChangeMarkdown={vi.fn()} docKey="/vault/title.md#2" />,
      )
      await harness.suggestionMenus["[["].getItems("")
      expect(harness.fetchVaultNotes).toHaveBeenCalledTimes(2)
    })

    it("does not cache a failed fetch and refetches on vault change", async () => {
      const fetchNotes = vi.fn()
        .mockRejectedValueOnce(new Error("io"))
        .mockResolvedValue([])
      const cache = createVaultNoteSessionCache(fetchNotes)
      await expect(cache.get("/a")).rejects.toThrow("io")
      await cache.get("/a")
      await cache.get("/a")
      expect(fetchNotes).toHaveBeenCalledTimes(2)
      await cache.get("/b")
      expect(fetchNotes).toHaveBeenCalledTimes(3)
    })
  })
})
