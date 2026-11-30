// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { SidePanel } from "../SidePanel"
import { SaveConflictDialog } from "../../features/editor/SaveConflictDialog"
import { ShortcutsModal } from "../../features/help/ShortcutsModal"
import { useStore } from "../../lib/store"

// Real components layered the way the app layers them: an overlay drawer
// (SidePanel trap) with a modal opened over it.

beforeAll(() => {
  // jsdom has no layout, so offsetParent is always null; the trap filters on it.
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return this.parentNode
    },
  })
})
afterEach(() => vi.useRealTimers())

async function flush() {
  await act(async () => {
    vi.advanceTimersByTime(5)
  })
}

describe("overlay SidePanel trap skips its inert rail", () => {
  it("Tab / Shift+Tab wrap within the drawer content, never onto the rail", async () => {
    vi.useFakeTimers()
    render(
      <SidePanel id="r" side="right" state="open" mode="overlay" ariaLabel="Sidebar" onRequestClose={() => {}} rail={<button>rail-btn</button>}>
        <button>c-first</button>
        <button>c-last</button>
      </SidePanel>,
    )
    await flush()
    expect(document.activeElement?.textContent).toBe("c-first")
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true })
    expect(document.activeElement?.textContent).toBe("c-last")
    fireEvent.keyDown(document.activeElement!, { key: "Tab" })
    expect(document.activeElement?.textContent).toBe("c-first")
  })
})

describe("modal over an overlay drawer", () => {
  beforeEach(() => useStore.setState({ openDoc: null, saveConflict: null }))

  it("SaveConflictDialog: Tab from Keep editing stays in the dialog; Escape doesn't close the drawer", async () => {
    vi.useFakeTimers()
    const closeDrawer = vi.fn()
    render(
      <>
        <SidePanel id="l" side="left" state="open" mode="overlay" ariaLabel="Files" onRequestClose={closeDrawer}>
          <button>tree-item</button>
        </SidePanel>
        <SaveConflictDialog />
      </>,
    )
    await flush()
    expect(document.activeElement?.textContent).toBe("tree-item")
    act(() =>
      useStore.getState().setSaveConflict({ path: "/v/n.md", expectedDigest: "a", actualDigest: "b", dismissed: false }),
    )
    await flush()
    expect(document.activeElement?.textContent).toBe("Keep editing")
    const dialog = screen.getByRole("dialog", { name: /save/i })
    for (let i = 0; i < 5; i++) {
      fireEvent.keyDown(document.activeElement!, { key: "Tab" })
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true })
    expect(dialog.contains(document.activeElement)).toBe(true)

    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    })
    expect(useStore.getState().saveConflict?.dismissed).toBe(true)
    expect(closeDrawer).not.toHaveBeenCalled()
  })

  it("ShortcutsModal: Tab stays in the modal; first Escape closes only the modal, second closes the drawer", async () => {
    vi.useFakeTimers()
    const closeDrawer = vi.fn()
    render(
      <>
        <SidePanel id="l" side="left" state="open" mode="overlay" ariaLabel="Files" onRequestClose={closeDrawer}>
          <button>tree-item</button>
          <button>tree-item-2</button>
        </SidePanel>
        <ShortcutsModal />
      </>,
    )
    await flush()
    const treeItem = screen.getByText("tree-item")
    expect(document.activeElement).toBe(treeItem)
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "/", ctrlKey: true })
    })
    await flush()
    const modal = screen.getByRole("dialog", { name: /keyboard shortcuts/i })
    expect(modal.contains(document.activeElement)).toBe(true)
    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(document.activeElement!, { key: "Tab" })
      expect(modal.contains(document.activeElement)).toBe(true)
    }

    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    })
    expect(screen.queryByRole("dialog", { name: /keyboard shortcuts/i })).toBeNull()
    expect(closeDrawer).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(treeItem)

    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    expect(closeDrawer).toHaveBeenCalledTimes(1)
  })
})
