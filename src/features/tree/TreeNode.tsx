import { memo, useCallback, useEffect, useRef, useState } from "react"
import {
  CaretRight, CaretDown, FileText, Folder, FolderOpen,
  FilePlus, FolderPlus, PencilSimple, TrashSimple, Copy,
  PushPinSimple, PushPinSimpleSlash,
} from "@phosphor-icons/react"
import type { TreeNode as TN } from "../../lib/ipc"
import { useStore } from "../../lib/store"
import { errorText, showToast } from "../../lib/toast"
import { useTreeActions } from "./useTreeActions"
import { TreeContextMenu, type ContextActionGroup } from "./TreeContextMenu"
import { fileExtension, isMarkdown, parent, relativeTo } from "../../lib/paths"
import { handleRowClick } from "./selection"
import { useRowDnd } from "./useTreeDnd"
import { loadDirectory } from "./treeLoader"
import { confirmAndTrash } from "./confirmTrash"

function reportError(what: string) {
  return (error: unknown) =>
    showToast(`Couldn't ${what}: ${errorText(error)}`, { kind: "error" })
}

/** Returns an error message when `name` can't be a single path segment. */
function validateName(name: string): string | null {
  if (name === "." || name === "..") return `"${name}" is not a valid name`
  if (/[/\\]/.test(name)) return "Names can't contain / or \\"
  return null
}

function focusTreeItem(from: HTMLElement, pick: (items: HTMLElement[], i: number) => HTMLElement | undefined) {
  const tree = from.closest('[role="tree"]')
  if (!tree) return
  const items = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]'))
  pick(items, items.indexOf(from))?.focus()
}

/**
 * Path of a row that should take keyboard focus when it (re)mounts: a
 * committed rename re-keys the row under its new path, so the old row (and
 * the focus it held) unmounts once the tree refreshes.
 */
let focusOnMountPath: string | null = null

function focusIsLost(): boolean {
  const active = document.activeElement
  return !active || active === document.body
}

function findTreeItem(scope: ParentNode, path: string): HTMLElement | null {
  for (const el of scope.querySelectorAll<HTMLElement>('[role="treeitem"][data-path]')) {
    if (el.dataset.path === path) return el
  }
  return null
}

function TreeNodeViewImpl({
  node, depth = 0, tabFallback = false,
}: { node: TN; depth?: number; tabFallback?: boolean }) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [draftName, setDraftName] = useState(node.name)
  // Guards the commit/blur/escape triple-fire: exactly one outcome per rename.
  const renameSettled = useRef(true)
  const rowRef = useRef<HTMLDivElement>(null)
  // Set when the rename input ends via the keyboard (Enter/Escape) so focus
  // returns to the row instead of dropping to <body>. A blur-commit (the user
  // clicked elsewhere) must not steal focus back.
  const refocusRowAfterRename = useRef(false)
  // Per-row boolean selectors: a selection/expansion change elsewhere must not
  // re-render this row (see the render-count test).
  const isAnchor = useStore((s) => s.selectedPath === node.path)
  const inSelection = useStore((s) => s.selectedPaths.has(node.path))
  const expanded = useStore((s) => s.expandedFolders.has(node.path))
  const renameRequested = useStore((s) => s.renamingPath === node.path)
  const loading = useStore((s) => s.loadingFolders.has(node.path))
  const loadError = useStore((s) => s.folderLoadErrors[node.path] ?? null)
  const isDir = node.kind === "dir"
  const canPin = !isDir && isMarkdown(node.path)
  const pinned = useStore((s) => canPin && s.pinnedPaths.includes(node.path))
  const actions = useTreeActions()
  const dnd = useRowDnd(node)

  // A create, move or rename can expand a folder without a row click.
  // Its new path may have only a lazy placeholder in the parent listing.
  useEffect(() => {
    if (node.kind === "dir" && expanded && !node.loaded && !loading && !loadError) {
      void loadDirectory(node.path)
    }
  }, [node, expanded, loading, loadError])

  // Strip .md/.markdown from display and rename-input; extension is re-appended in useTreeActions.rename
  const displayName = !isDir && /\.(md|markdown)$/i.test(node.name)
    ? node.name.replace(/\.(md|markdown)$/i, "")
    : node.name

  const startRename = useCallback(() => {
    renameSettled.current = false
    setDraftName(displayName)
    setRenaming(true)
  }, [displayName])

  // Global F2 — when this row is the selected file, the keyboard handler in
  // useTreeShortcuts sets `renamingPath` to its path; we react to that here.
  useEffect(() => {
    if (renameRequested && !renaming) {
      startRename()
      useStore.getState().setRenamingPath(null)
    }
  }, [renameRequested, renaming, startRename])

  useEffect(() => {
    if (renaming || !refocusRowAfterRename.current) return
    refocusRowAfterRename.current = false
    if (focusIsLost()) rowRef.current?.focus()
  }, [renaming])

  useEffect(() => {
    if (focusOnMountPath !== node.path) return
    focusOnMountPath = null
    if (focusIsLost()) rowRef.current?.focus()
  }, [node.path])

  function commitRename() {
    if (renameSettled.current) return
    renameSettled.current = true
    setRenaming(false)
    const name = draftName.trim()
    if (!name || name === displayName) return
    const invalid = validateName(name)
    if (invalid) {
      showToast(`Couldn't rename: ${invalid}`, { kind: "error" })
      return
    }
    const restoreFocus = refocusRowAfterRename.current
    const scope: ParentNode = rowRef.current?.closest('[role="tree"]') ?? document
    actions.rename(node.path, name).then(
      (newPath) => {
        if (!restoreFocus || typeof newPath !== "string") return
        const row = findTreeItem(scope, newPath)
        if (row) {
          if (focusIsLost()) row.focus()
        } else {
          // Not rendered yet: the row focuses itself when it mounts.
          focusOnMountPath = newPath
        }
      },
      (error) =>
        showToast(`Couldn't rename "${displayName}": ${errorText(error)}`, { kind: "error" }),
    )
  }

  function cancelRename() {
    renameSettled.current = true
    setRenaming(false)
  }

  const parentDir = isDir ? node.path : parent(node.path)
  const closeMenu = useCallback(() => setMenu(null), [])

  // Only built while the menu is open — closed rows pay nothing for it.
  function buildMenuGroups(): ContextActionGroup[] {
    const { selectedPaths, rootPath } = useStore.getState()
    const multi = selectedPaths.size > 1 && selectedPaths.has(node.path)
    return [
      ...(isDir
        ? [[
            {
              label: "New file",
              onClick: () => { actions.newFile(parentDir).catch(reportError("create file")) },
              icon: <FilePlus size={14} />,
            },
            {
              label: "New folder",
              onClick: () => { actions.newFolder(parentDir).catch(reportError("create folder")) },
              icon: <FolderPlus size={14} />,
            },
          ]]
        : []),
      [
        ...(canPin
          ? [{
              label: pinned ? "Unpin file" : "Pin file",
              onClick: () => useStore.getState().togglePinnedPath(node.path),
              icon: pinned ? <PushPinSimpleSlash size={14} /> : <PushPinSimple size={14} />,
            }]
          : []),
        {
          label: "Copy path",
          onClick: () => {
            navigator.clipboard.writeText(node.path).catch(console.error)
          },
          icon: <Copy size={14} />,
        },
        {
          label: "Copy relative path",
          onClick: () => {
            const rel = rootPath ? relativeTo(rootPath, node.path) : node.path
            navigator.clipboard.writeText(rel).catch(console.error)
          },
          icon: <Copy size={14} />,
        },
      ],
      [
        {
          label: "Rename",
          onClick: startRename,
          icon: <PencilSimple size={14} />,
          shortcut: "F2",
        },
      ],
      [
        {
          label: multi ? `Move ${selectedPaths.size} items to Trash` : "Move to Trash",
          onClick: () => { void confirmAndTrash(multi ? Array.from(selectedPaths) : [node.path]) },
          icon: <TrashSimple size={14} />,
          shortcut: "⌫",
          danger: true,
        },
      ],
    ]
  }

  function activate(mods: { meta: boolean; shift: boolean }) {
    // Plain click on a folder both replaces the selection (matching the
    // file-click contract) and toggles expansion. Modifier clicks defer
    // to handleRowClick so cmd/shift behavior stays consistent.
    handleRowClick(node.path, mods)
    if (isDir && !mods.meta && !mods.shift) {
      const opening = !expanded
      useStore.getState().toggleFolderExpanded(node.path, opening)
    }
  }

  function onRowKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.target !== e.currentTarget) return // rename input / pin button own their keys
    const el = e.currentTarget
    switch (e.key) {
      case "Enter":
      case " ":
        e.preventDefault()
        activate({ meta: e.metaKey || e.ctrlKey, shift: e.shiftKey })
        break
      case "ArrowDown":
        e.preventDefault()
        focusTreeItem(el, (items, i) => items[i + 1])
        break
      case "ArrowUp":
        e.preventDefault()
        focusTreeItem(el, (items, i) => items[i - 1])
        break
      case "Home":
        e.preventDefault()
        focusTreeItem(el, (items) => items[0])
        break
      case "End":
        e.preventDefault()
        focusTreeItem(el, (items) => items[items.length - 1])
        break
      case "ArrowRight":
        if (!isDir) break
        e.preventDefault()
        if (!expanded) {
          useStore.getState().toggleFolderExpanded(node.path, true)
        } else {
          focusTreeItem(el, (items, i) => {
            const next = items[i + 1]
            return Number(next?.getAttribute("aria-level")) === depth + 2 ? next : undefined
          })
        }
        break
      case "ArrowLeft":
        e.preventDefault()
        if (isDir && expanded) {
          useStore.getState().toggleFolderExpanded(node.path, false)
        } else {
          // Parent row: nearest previous item at a shallower level.
          focusTreeItem(el, (items, i) => {
            const level = Number(el.getAttribute("aria-level"))
            for (let j = i - 1; j >= 0; j--) {
              if (Number(items[j].getAttribute("aria-level")) < level) return items[j]
            }
            return undefined
          })
        }
        break
      case "ContextMenu":
      case "F10":
        if (e.key === "F10" && !e.shiftKey) break
        e.preventDefault()
        {
          const r = el.getBoundingClientRect()
          setMenu({ x: r.left + 24, y: r.bottom })
        }
        break
    }
  }

  // Visual nesting via per-row guide lines + indent
  const indent = depth * 12
  const fileSelected = !isDir && inSelection
  const dirSelected = isDir && inSelection

  return (
    <div role="none">
      <div
        ref={rowRef}
        role="treeitem"
        data-path={node.path}
        aria-level={depth + 1}
        aria-expanded={isDir ? expanded : undefined}
        aria-selected={inSelection}
        tabIndex={isAnchor || tabFallback ? 0 : -1}
        onKeyDown={onRowKeyDown}
        className={[
          "outline-none focus-visible:ring-1 focus-visible:ring-accent",
          "group relative flex items-center gap-1.5 px-2 py-[3px] rounded-md cursor-pointer select-none",
          "transition-[color,background-color,opacity] duration-150",
          fileSelected || dirSelected
            ? "bg-accent-soft text-text"
            : "hover:bg-elevated text-text-muted hover:text-text",
          dnd.isDropTarget ? "ring-1 ring-accent" : "",
          dnd.isDragging ? "opacity-50" : "",
        ].join(" ")}
        style={{ paddingLeft: 8 + indent }}
        draggable={!renaming}
        onDragStart={dnd.onDragStart}
        onDragEnd={dnd.onDragEnd}
        onDragOver={dnd.onDragOver}
        onDragLeave={dnd.onDragLeave}
        onDrop={dnd.onDrop}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }) }}
        onClick={(e) => activate({ meta: e.metaKey || e.ctrlKey, shift: e.shiftKey })}
        onDoubleClick={(e) => {
          e.preventDefault()
          if (renaming) return
          startRename()
        }}
      >
        {isDir ? (
          expanded
            ? <CaretDown size={11} weight="bold" className="text-text-subtle flex-none" />
            : <CaretRight size={11} weight="bold" className="text-text-subtle flex-none" />
        ) : (
          <span className="w-[11px] flex-none" />
        )}
        {isDir
          ? (expanded ? <FolderOpen size={14} weight="duotone" className="text-text-subtle flex-none" /> : <Folder size={14} weight="duotone" className="text-text-subtle flex-none" />)
          : <FileText size={13} weight="regular" className="text-text-subtle flex-none" />}
        {renaming ? (
          <input
            autoFocus
            aria-label={isDir ? "Rename folder" : "Rename file"}
            onFocus={({ currentTarget: input }) => {
              const suffix = isDir || isMarkdown(node.name) ? "" : fileExtension(input.value)
              input.setSelectionRange(0, input.value.length - suffix.length)
            }}
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === "Enter") {
                refocusRowAfterRename.current = true
                commitRename()
              } else if (e.key === "Escape") {
                e.stopPropagation()
                refocusRowAfterRename.current = true
                cancelRename()
              }
            }}
            className="flex-1 min-w-0 bg-elevated border border-border-strong rounded px-1 py-px text-[13px]"
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span className={`min-w-0 flex-1 truncate ${isAnchor ? "font-medium" : ""}`} title={displayName}>{displayName}</span>
        )}
        {canPin && !renaming && (
          <button
            type="button"
            className={[
              "ml-auto flex-none rounded p-0.5 transition-colors",
              pinned
                ? "text-text-subtle opacity-100 hover:bg-elevated hover:text-text"
                : "text-text-subtle opacity-0 hover:bg-elevated hover:text-text group-hover:opacity-100 focus-visible:opacity-100",
            ].join(" ")}
            title={pinned ? "Unpin file" : "Pin file"}
            aria-label={pinned ? `Unpin ${displayName}` : `Pin ${displayName}`}
            onClick={(e) => {
              e.stopPropagation()
              useStore.getState().togglePinnedPath(node.path)
            }}
          >
            {pinned ? <PushPinSimpleSlash size={12} /> : <PushPinSimple size={12} />}
          </button>
        )}
      </div>
      {isDir && expanded && loading && (
        <div
          className="py-1 text-[11px] text-text-subtle"
          style={{ paddingLeft: 28 + indent }}
        >
          Loading…
        </div>
      )}
      {isDir && expanded && !loading && loadError && (
        <div
          className="flex items-center gap-2 py-1 text-[11px] text-danger"
          style={{ paddingLeft: 28 + indent }}
        >
          <span className="truncate">{loadError}</span>
          <button
            type="button"
            className="rounded px-1.5 py-0.5 text-text-muted hover:bg-elevated hover:text-text"
            onClick={() => { void loadDirectory(node.path) }}
          >
            Retry
          </button>
        </div>
      )}
      {isDir && expanded && (
        <div role="group">
          {(node as Extract<TN, { kind: "dir" }>).children.map((c) => (
            <TreeNodeView key={c.path} node={c} depth={depth + 1} />
          ))}
        </div>
      )}
      {menu && <TreeContextMenu x={menu.x} y={menu.y} groups={buildMenuGroups()} onClose={closeMenu} />}
    </div>
  )
}

export const TreeNodeView = memo(TreeNodeViewImpl)
