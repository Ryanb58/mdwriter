import { useMemo } from "react"
import { useStore } from "../../lib/store"
import { errorText, showToast } from "../../lib/toast"
import { TreeNodeView } from "./TreeNode"
import { useTreeActions } from "./useTreeActions"
import { useRootDnd } from "./useTreeDnd"
import { useDragScroll } from "./useDragScroll"
import { targetParentDir } from "./targetDir"
import { visibleRows } from "./visibleRows"
import { FilePlus, FolderPlus } from "@phosphor-icons/react"
import { PinnedFiles } from "./PinnedFiles"

function reportFailure(what: string) {
  return (error: unknown) =>
    showToast(`Couldn't ${what}: ${errorText(error)}`, { kind: "error" })
}

/**
 * The only part of the pane that cares about `selectedPath` for *targeting*.
 * Kept separate from the row list so a selection change re-renders two small
 * buttons, not the list.
 */
function TreeHeader() {
  const tree = useStore((s) => s.tree)
  const rootPath = useStore((s) => s.rootPath)
  const selectedPath = useStore((s) => s.selectedPath)
  const actions = useTreeActions()
  const target = targetParentDir(tree, selectedPath, rootPath)
  const inSubfolder = !!target && target !== rootPath
  const fileTitle = inSubfolder ? "New file in selected folder" : "New file at root"
  const folderTitle = inSubfolder ? "New folder in selected folder" : "New folder at root"

  return (
    <div className="flex items-center justify-end gap-1 px-2 py-2">
      <button
        type="button"
        onClick={() => target && actions.newFile(target).catch(reportFailure("create file"))}
        className="p-1 rounded text-text-subtle hover:text-text hover:bg-elevated transition-colors"
        title={fileTitle}
        aria-label={fileTitle}
      >
        <FilePlus size={13} />
      </button>
      <button
        type="button"
        onClick={() => target && actions.newFolder(target).catch(reportFailure("create folder"))}
        className="p-1 rounded text-text-subtle hover:text-text hover:bg-elevated transition-colors"
        title={folderTitle}
        aria-label={folderTitle}
      >
        <FolderPlus size={13} />
      </button>
    </div>
  )
}

export function TreePane() {
  const tree = useStore((s) => s.tree)
  const expandedFolders = useStore((s) => s.expandedFolders)
  const selectedPath = useStore((s) => s.selectedPath)
  const rootDnd = useRootDnd()
  const dragScroll = useDragScroll()

  // Roving tabindex: the selected row is the tab stop. When the selection is
  // absent or hidden (collapsed ancestor, pinned-only), the first top-level
  // row takes over so the tree is always reachable by keyboard.
  const selectionVisible = useMemo(
    () =>
      selectedPath !== null &&
      visibleRows(tree, expandedFolders).some((r) => r.path === selectedPath),
    [tree, expandedFolders, selectedPath],
  )

  if (!tree) return null

  return (
    <div className="h-full flex flex-col">
      <TreeHeader />
      <PinnedFiles />
      <div
        ref={dragScroll.ref}
        role="tree"
        aria-label="Files"
        aria-multiselectable="true"
        className={[
          "flex-1 overflow-y-auto pb-1.5 px-1 text-[13px]",
          rootDnd.isDropTarget ? "outline outline-1 outline-accent -outline-offset-1 rounded-sm" : "",
        ].join(" ")}
        // Capture-phase so per-row stopPropagation doesn't suppress autoscroll.
        onDragOverCapture={dragScroll.onDragOver}
        onDragLeave={(e) => {
          dragScroll.onDragLeave(e)
          rootDnd.onDragLeave(e)
        }}
        onDragOver={rootDnd.onDragOver}
        onDrop={rootDnd.onDrop}
      >
        {tree.kind === "dir" && tree.children.map((c, i) => (
          <TreeNodeView key={c.path} node={c} tabFallback={i === 0 && !selectionVisible} />
        ))}
        {/* Empty-space drop region so drops below the last row hit the vault root */}
        <div className="h-12" aria-hidden="true" />
      </div>
    </div>
  )
}
