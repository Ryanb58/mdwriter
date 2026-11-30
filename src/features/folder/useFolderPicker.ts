import { open } from "@tauri-apps/plugin-dialog"
import { ipc } from "../../lib/ipc"
import { useStore, treeOptionsFromSettings } from "../../lib/store"
import { revealPath } from "../tree/treeLoader"
import { beginOpenDocPathMutation } from "../../lib/writeDoc"
import { flushPendingBlockExports } from "../editor/blockEditorHydration"
import { pathIsWithin } from "../../lib/openDocumentPaths"
import {
  runFolderSwitchExclusive,
  runVaultListingExclusive,
} from "../../lib/vaultTransactions"

export function useFolderPicker() {
  const setRoot = useStore((s) => s.setRoot)
  const setTree = useStore((s) => s.setTree)
  const setRecent = useStore((s) => s.setRecent)

  return async function pickFolder() {
    const selected = await open({ directory: true, multiple: false })
    if (!selected || typeof selected !== "string") return
    await openFolder(selected, { setRoot, setTree, setRecent })
  }
}

export async function openFolder(
  path: string,
  deps: {
    setRoot: (p: string | null) => void
    setTree: (t: import("../../lib/ipc").TreeNode) => void
    setRecent: (l: string[]) => void
  },
) {
  // Reference behavior S1.5: a vault already open in another window focuses
  // that window instead of opening a second copy. Two windows on one vault
  // means two watchers and two autosave loops on the same files.
  const openElsewhere = await vaultWindow(path)
  if (openElsewhere) {
    await ipc.focusWindow(openElsewhere)
    return
  }
  return runFolderSwitchExclusive(() => openFolderExclusive(path, deps))
}

/**
 * Label of another window already holding `path`, or `null`.
 *
 * Swallows failures: browser-only dev has no Tauri to ask, and a lookup error
 * must not block opening a folder — the worst case is the pre-multi-window
 * behavior (a duplicate window).
 */
export async function vaultWindow(path: string): Promise<string | null> {
  try {
    return await ipc.findVaultWindow(path)
  } catch {
    return null
  }
}

async function openFolderExclusive(
  path: string,
  deps: {
    setRoot: (p: string | null) => void
    setTree: (t: import("../../lib/ipc").TreeNode) => void
    setRecent: (l: string[]) => void
  },
) {
  const before = useStore.getState()
  const oldRoot = before.rootPath
  const oldTreeRoot = before.tree?.path
  const oldDocPath = before.openDoc?.path
  const oldRoots: string[] = []
  const addOldRoot = (candidate: string | null | undefined) => {
    if (
      candidate &&
      !oldRoots.some((root) => pathIsWithin(candidate, root))
    ) {
      oldRoots.push(candidate)
    }
  }
  addOldRoot(oldRoot)
  // Legacy sessions may have stored a symlink path as rootPath while the
  // tree/open document use Rust's canonical paths. Guard both identities.
  addOldRoot(oldTreeRoot)
  addOldRoot(oldDocPath)
  const guard = await beginOpenDocPathMutation(oldRoots)
  let oldWatcherStopped = false
  let newWatcherStarted = false
  let committed = false
  let openedVaultPath = path
  const opts = treeOptionsFromSettings(useStore.getState().settings)

  try {
    await runVaultListingExclusive(async () => {
      // Write any dirty old-vault bytes while Rust's scope is still the old
      // vault, so the common case needs no scope re-establishing below.
      flushPendingBlockExports()
      const docBeforeStop = useStore.getState().openDoc
      if (
        docBeforeStop?.dirty &&
        oldRoots.some((root) => pathIsWithin(docBeforeStop.path, root))
      ) {
        await guard.flush(docBeforeStop.path)
      }
      if (oldRoot) {
        await ipc.stopWatcher()
        oldWatcherStopped = true
      }

      let tree: Awaited<ReturnType<typeof ipc.listTree>>
      while (true) {
        // `stopWatcher` clears Rust's active-vault scope, while `startWatcher`
        // deliberately does not restore it. Re-establish the old scope before
        // the final old-note flush, then make the new list the last authority.
        // Land keystrokes still sitting in the debounced block export FIRST:
        // they only mark the doc dirty when flushed, and deciding "clean" before
        // that would let guard.flush write them with no vault scope.
        flushPendingBlockExports()
        const currentDoc = useStore.getState().openDoc
        if (
          currentDoc &&
          oldRoots.some((root) => pathIsWithin(currentDoc.path, root))
        ) {
          // Only a dirty buffer has bytes to write, so only then does the old
          // vault's filesystem scope need re-establishing (a full listTree).
          if (oldRoot && currentDoc.dirty) await ipc.listTree(oldRoot, opts)
          await guard.flush(currentDoc.path)
        }

        tree = await ipc.listTree(path, opts)
        await ipc.startWatcher(tree.path)
        newWatcherStarted = true

        // The old editor remains usable while the async setup runs. If it was
        // edited after the final flush, tear down the provisional new watcher
        // and repeat the scope/flush/switch cycle. Once this check is clean, the
        // store commit below is synchronous, so no later old-path edit can land.
        flushPendingBlockExports()
        const latestDoc = useStore.getState().openDoc
        const hasLateOldEdit = Boolean(
          latestDoc?.dirty &&
          oldRoots.some((root) => pathIsWithin(latestDoc.path, root)),
        )
        if (!hasLateOldEdit) break

        await ipc.stopWatcher()
        newWatcherStarted = false
      }

      guard.discard(oldRoots)
      useStore.setState({
        rootPath: tree.path,
        tree,
        selectedPath: null,
        selectedPaths: new Set(),
        expandedFolders: new Set(),
        loadingFolders: new Set(),
        folderLoadErrors: {},
        openDoc: null,
        loadError: null,
        blockModeOverrides: {},
        pendingScroll: null,
        blockTextIndex: null,
        pendingCursorAtEnd: null,
        headingCommittedPath: null,
        editorSelection: null,
        renamingPath: null,
      })
      committed = true
      openedVaultPath = tree.path
    })
  } catch (error) {
    // Once the old watcher has been stopped, any setup/save failure restores
    // both Rust's filesystem scope (listTree) and the watcher before the guard
    // releases and old-vault editing resumes.
    await runVaultListingExclusive(async () => {
      if (!committed && oldWatcherStopped) {
        if (newWatcherStarted) {
          await ipc.stopWatcher().catch(() => {})
        }
        if (oldRoot) {
          let watcherRoot = oldRoot
          try {
            watcherRoot = (await ipc.listTree(oldRoot, opts)).path
          } catch (restoreError) {
            console.error("failed to restore previous vault scope", restoreError)
          }
          await ipc.startWatcher(watcherRoot).catch((restoreError) => {
            console.error("failed to restore previous vault watcher", restoreError)
          })
        }
      }
    })
    throw error
  } finally {
    guard.release()
  }

  // Post-open work is best-effort and should not delay the vault becoming
  // interactive. Restoration selects the saved note if its reveal succeeds.
  void restoreLastFile(openedVaultPath, path).catch(() => {})
  ipc.pushRecentFolder(path)
    .then(() => ipc.getRecentFolders())
    .then(deps.setRecent)
    .catch(() => {})
  // Seed AGENTS.md if missing so the AI agent has vault conventions on hand.
  ipc.ensureVaultAgentsMd(path).catch(() => {})
}

/**
 * Re-select the last file the user had open in this vault (if it still
 * exists) and expand its ancestor folders so the selection is visible.
 * Selection drives useOpenFile, which loads the doc from disk.
 */
async function restoreLastFile(vaultPath: string, legacyVaultPath?: string) {
  const s = useStore.getState()
  const saved = s.recentFilesByVault[vaultPath]?.[0]
    ?? (legacyVaultPath ? s.recentFilesByVault[legacyVaultPath]?.[0] : undefined)
  if (!saved) return
  const result = await revealPath(saved)
  if (result === "found" && useStore.getState().rootPath === vaultPath) {
    useStore.getState().setSelected(saved)
  }
}
