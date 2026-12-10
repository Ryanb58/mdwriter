import { beforeEach, describe, expect, it } from "vitest"
import { persistedStorageForTests, useStore } from "../store"

describe("store persistence boundaries", () => {
  beforeEach(() => {
    useStore.setState({
      openDoc: null,
      editorMode: "block",
      preferredEditorMode: "block",
      loadError: null,
      selectedPath: null,
      rightPaneTab: "properties",
    })
    // Drop every scoped entry (and this window's write cache) *after* the
    // setState above, since persisting is what that setState does — otherwise
    // the fresh per-key entries would shadow the legacy blob under test.
    persistedStorageForTests.removeItem("mdwriter")
  })

  it("drops legacy editor session state while restoring allowed preferences", async () => {
    localStorage.setItem("mdwriter:store", JSON.stringify({
      state: {
        rightPaneTab: "ai",
        editorMode: "raw",
        preferredEditorMode: "raw",
        loadError: { path: "/vault/missing.md", message: "old error" },
        openDoc: { path: "/vault/stale.md", text: "stale bytes" },
        selectedPath: "/vault/stale.md",
      },
      version: 0,
    }))

    await useStore.persist.rehydrate()

    expect(useStore.getState()).toMatchObject({
      rightPaneTab: "ai",
      editorMode: "block",
      preferredEditorMode: "block",
      loadError: null,
      openDoc: null,
      selectedPath: null,
    })
  })

  it("never persists the active Find target", () => {
    useStore.setState({
      pendingScroll: {
        kind: "find-raw",
        path: "/vault/note.md",
        from: 0,
        to: 7,
        requestId: 1,
      },
    })

    const partialize = useStore.persist.getOptions().partialize
    const persisted = partialize?.(useStore.getState()) as Record<string, unknown>

    expect(persisted).not.toHaveProperty("pendingScroll")
  })
})
