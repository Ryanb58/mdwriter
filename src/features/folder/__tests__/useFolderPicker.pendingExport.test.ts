import { beforeEach, describe, expect, it, vi } from "vitest"

const harness = vi.hoisted(() => ({
  listTree: vi.fn(),
  listDirectory: vi.fn(),
  startWatcher: vi.fn(),
  stopWatcher: vi.fn(),
  pushRecentFolder: vi.fn(),
  getRecentFolders: vi.fn(),
  ensureVaultAgentsMd: vi.fn(),
  findVaultWindow: vi.fn(),
  focusWindow: vi.fn(),
  begin: vi.fn(),
  flush: vi.fn(),
  remap: vi.fn(),
  discard: vi.fn(),
  release: vi.fn(),
}))

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }))

vi.mock("../../../lib/ipc", () => ({
  ipc: {
    listTree: harness.listTree,
    listDirectory: harness.listDirectory,
    startWatcher: harness.startWatcher,
    stopWatcher: harness.stopWatcher,
    pushRecentFolder: harness.pushRecentFolder,
    getRecentFolders: harness.getRecentFolders,
    ensureVaultAgentsMd: harness.ensureVaultAgentsMd,
    findVaultWindow: harness.findVaultWindow,
    focusWindow: harness.focusWindow,
  },
}))

vi.mock("../../../lib/writeDoc", () => ({
  beginOpenDocPathMutation: harness.begin,
}))

import { useStore } from "../../../lib/store"
import { openFolder } from "../useFolderPicker"

const oldTree = {
  kind: "dir" as const,
  name: "old",
  path: "/old",
  loaded: true,
  children: [{ kind: "file" as const, name: "draft.md", path: "/old/draft.md" }],
}

const newTree = {
  kind: "dir" as const,
  name: "new",
  path: "/new",
  loaded: true,
  children: [
    {
      kind: "dir" as const,
      name: "notes",
      path: "/new/notes",
      loaded: false,
      children: [],
    },
  ],
}

const notesListing = {
  kind: "dir" as const,
  name: "notes",
  path: "/new/notes",
  loaded: true,
  children: [{ kind: "file" as const, name: "last.md", path: "/new/notes/last.md" }],
}

function deps() {
  const state = useStore.getState()
  return {
    setRoot: state.setRoot,
    setTree: state.setTree,
    setRecent: state.setRecent,
  }
}

describe("openFolder flushes pending block exports before deciding the doc is clean", () => {
  beforeEach(() => {
    harness.listTree.mockReset()
    harness.listTree.mockImplementation(async (listedPath: string) =>
      listedPath === "/old" ? oldTree : newTree)
    harness.listDirectory.mockReset()
    harness.listDirectory.mockResolvedValue(notesListing)
    harness.startWatcher.mockReset()
    harness.startWatcher.mockResolvedValue(undefined)
    harness.stopWatcher.mockReset()
    harness.stopWatcher.mockResolvedValue(undefined)
    harness.pushRecentFolder.mockReset()
    harness.pushRecentFolder.mockResolvedValue(undefined)
    harness.getRecentFolders.mockReset()
    harness.getRecentFolders.mockResolvedValue(["/new", "/old"])
    harness.ensureVaultAgentsMd.mockReset()
    harness.ensureVaultAgentsMd.mockResolvedValue(undefined)
    harness.findVaultWindow.mockReset()
    harness.findVaultWindow.mockResolvedValue(null)
    harness.focusWindow.mockReset()
    harness.focusWindow.mockResolvedValue(undefined)
    harness.begin.mockReset()
    harness.flush.mockReset()
    harness.flush.mockResolvedValue(undefined)
    harness.remap.mockReset()
    harness.discard.mockReset()
    harness.release.mockReset()
    harness.begin.mockResolvedValue({
      flush: harness.flush,
      remap: harness.remap,
      discard: harness.discard,
      release: harness.release,
    })

    useStore.setState({
      rootPath: "/old",
      tree: oldTree,
      selectedPath: "/old/draft.md",
      selectedPaths: new Set(["/old/draft.md"]),
      expandedFolders: new Set(["/old"]),
      openDoc: null,
      loadError: null,
      blockModeOverrides: { "/old/draft.md": "fingerprint" },
      pendingScroll: null,
      blockTextIndex: null,
      pendingCursorAtEnd: null,
      headingCommittedPath: null,
      editorSelection: null,
      renamingPath: null,
      recentFilesByVault: {
        "/new": ["/new/notes/last.md"],
      },
    })
    useStore.getState().openAnalyzedDocument("/old/draft.md", "draft", "disk")
    useStore.setState({
      blockTextIndex: {
        path: "/old/draft.md",
        docKey: "/old/draft.md#1",
        blocks: [],
      },
    })
  })

  it("keystrokes pending in the block export (store clean) are written with the old scope re-established", async () => {
    const { registerPendingExportFlush, flushPendingBlockExports } = await import("../../editor/blockEditorHydration")
    let activeVault: string | null = "/old"
    harness.listTree.mockImplementation(async (p: string) => { activeVault = p; return p === "/old" ? oldTree : newTree })
    let unregister: (() => void) | null = null
    harness.stopWatcher.mockImplementation(async () => {
      activeVault = null
      // user typed during the async switch; the export is still debounced
      unregister = registerPendingExportFlush(() => {
        useStore.getState().patchOpenDoc({ text: "draft + typed", dirty: true, saveStatus: "dirty" } as never)
        unregister?.()
      })
    })
    const scopeAtWrite: (string | null)[] = []
    harness.flush.mockImplementation(async () => {
      flushPendingBlockExports() // what the real guard.flush does (captureCurrent)
      if (useStore.getState().openDoc?.dirty) {
        scopeAtWrite.push(activeVault)
        useStore.getState().patchOpenDoc({ dirty: false, saveStatus: "clean" } as never)
      }
    })
    await openFolder("/new", deps()).catch(() => {})
    expect(scopeAtWrite).toEqual(["/old"])
    expect(useStore.getState().rootPath).toBe("/new")
  })

  it("a doc already dirty is written before stopWatcher clears the old scope", async () => {
    const { registerPendingExportFlush } = await import("../../editor/blockEditorHydration")
    let activeVault: string | null = "/old"
    harness.listTree.mockImplementation(async (p: string) => { activeVault = p; return p === "/old" ? oldTree : newTree })
    harness.stopWatcher.mockImplementation(async () => { activeVault = null })
    // Keystrokes still debounced in the block export when the switch starts.
    const unregister = registerPendingExportFlush(() => {
      useStore.getState().patchOpenDoc({ text: "draft + typed", dirty: true, saveStatus: "dirty" } as never)
      unregister()
    })
    const scopeAtWrite: (string | null)[] = []
    harness.flush.mockImplementation(async () => {
      if (useStore.getState().openDoc?.dirty) {
        scopeAtWrite.push(activeVault)
        useStore.getState().patchOpenDoc({ dirty: false, saveStatus: "clean" } as never)
      }
    })
    await openFolder("/new", deps())
    expect(scopeAtWrite).toEqual(["/old"])
    expect(harness.listTree).not.toHaveBeenCalledWith("/old", expect.anything())
    expect(useStore.getState().rootPath).toBe("/new")
  })
})
