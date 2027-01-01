import { useEffect } from "react"
import { hasBlockingDialog } from "../../layout/useFocusTrap"
import { useStore } from "../../lib/store"
import { usePromptStore } from "./dndPrompts"
import { createNewFile } from "./useTreeActions"
import { confirmAndTrash } from "./confirmTrash"
import { errorText, showToast } from "../../lib/toast"
import { collapseSelectionToAnchor } from "./selection"
import { targetParentDir } from "./targetDir"

/**
 * Global keyboard shortcuts for the file tree:
 *   - F2: rename the selected file
 *   - Delete / Backspace: move the selected file to trash (with an in-app confirm modal)
 *   - Cmd/Ctrl+N: create a new note (in the selected folder, or at root)
 *
 * The non-Cmd shortcuts (F2, Delete/Backspace, Escape) only fire when focus
 * is in the file tree itself or on <body> (nothing focused) — see
 * `isTreeScopedTarget`. A keypress in any other widget (the chat list, a
 * listbox, a modal) belongs to that widget: before this rule, Delete on a
 * highlighted chat also queued "Move <open note> to Trash" (RTC-1), and Escape
 * in a modal collapsed the tree's multi-selection instead of closing the
 * modal (RTC-3). Cmd+N works while typing, outside modal dialogs.
 */
export function useTreeShortcuts() {
  useEffect(() => {
    function isEditableTarget(t: EventTarget | null): boolean {
      if (!(t instanceof HTMLElement)) return false
      const tag = t.tagName
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
      if (t.isContentEditable) return true
      // CodeMirror renders inside contenteditable, but a parent
      // walk handles cases where focus is on a wrapping element.
      let el: HTMLElement | null = t
      while (el) {
        if (el.isContentEditable) return true
        el = el.parentElement
      }
      return false
    }

    /**
     * Focus is somewhere the tree's plain-key shortcuts may act on: a row in
     * the file tree (`role="tree"`, not its rename input), or nothing at all
     * (<body>) while no modal layer is open.
     */
    function isTreeScopedTarget(t: EventTarget | null): boolean {
      if (!(t instanceof Element)) return false
      if (t === document.body || t === document.documentElement) {
        return document.querySelector('[aria-modal="true"]') === null
      }
      if (isEditableTarget(t)) return false
      return t.closest('[role="tree"]') !== null
    }

    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return
      // Cmd/Ctrl+N runs before the editable-target gate so it works while
      // the editor is focused. Target dir follows the tree-selection rules
      // in `targetParentDir`: selected folder → that folder, selected file
      // → its parent, otherwise the vault root.
      const meta = e.metaKey || e.ctrlKey
      if (meta && !e.shiftKey && !e.altKey && (e.key === "n" || e.key === "N")) {
        if (hasBlockingDialog()) return
        const s = useStore.getState()
        const target = targetParentDir(s.tree, s.selectedPath, s.rootPath)
        if (target) {
          e.preventDefault()
          createNewFile(target).catch((error) =>
            showToast(`Couldn't create note: ${errorText(error)}`, { kind: "error" }))
        }
        return
      }

      // Another widget (chat list, picker, modal, rename input) already
      // handled this key, or it was pressed outside the tree.
      if (!isTreeScopedTarget(e.target)) return
      // A confirm / collision prompt is up: its keys are its own, and a second
      // request would replace the one the user is looking at.
      const prompts = usePromptStore.getState()
      if (prompts.confirm || prompts.collision) return

      // Esc collapses multi-selection back to a single-row selection.
      // Handle before the early-return on no-selection so it always works.
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (collapseSelectionToAnchor()) {
          e.preventDefault()
          return
        }
      }

      // Arrow keys move focus independently of the open note. Target the
      // focused row, matching the context menu's multi-select rules.
      const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[role="treeitem"]') : null
      const { selectedPath, selectedPaths } = useStore.getState()
      const sel = row?.dataset.path ?? selectedPath
      if (!sel) return
      // Avoid clobbering Cmd-/Ctrl- combos for the remaining shortcuts.
      if (e.metaKey || e.ctrlKey || e.altKey) return

      if (e.key === "F2") {
        e.preventDefault()
        useStore.getState().setRenamingPath(sel)
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault()
        const multi = selectedPaths.size > 1 && selectedPaths.has(sel)
        void confirmAndTrash(multi ? Array.from(selectedPaths) : [sel])
      }
    }

    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [])
}
