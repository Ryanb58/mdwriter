import { lazy, memo, Suspense, useCallback, useDeferredValue, useMemo, useRef, useState } from "react"
import { useStore } from "../../lib/store"
import { useOpenFile } from "./useOpenFile"
import { useAutoSave } from "./useAutoSave"
import { useEditorMode } from "./useEditorMode"
import { useAutoRename } from "./useAutoRename"
import { deriveH1SyncTarget } from "./headingSync"
import { renameOpenDoc, RenameOpenDocError } from "./renameOpenDoc"
import { revealPath, loadDirectory } from "../tree/treeLoader"
import { findNode } from "../tree/findNode"
import { errorText, showToast } from "../../lib/toast"
import { buildBreadcrumbTrail, type BreadcrumbFolder } from "./breadcrumbTrail"
import { countWords, findFrontmatterEnd, getBody, setBody } from "../../lib/doc"
import { TextAa, Code, NotePencil, FolderOpen, MagnifyingGlass, ArrowsClockwise } from "@phosphor-icons/react"
import { openPalette } from "../palette/openPalette"
import { createNewFile } from "../tree/useTreeActions"
import { targetParentDir } from "../tree/targetDir"
import { FindBar } from "./FindBar"
import { MarkdownCompatibilityBanner, notifyBlockViewBlocked } from "./MarkdownCompatibilityBanner"
import { DocumentLoadState } from "./DocumentLoadState"
import { documentRenderKey } from "./documentRenderKey"

// The block editor pulls in BlockNote + ProseMirror (its own vendor chunks),
// and the raw editor pulls in CodeMirror. Both load lazily so they stay out
// of the first-paint critical path. `useEditorPreload` (called from App)
// warms the *preferred* editor's chunk when the browser is idle once a vault
// is open; the other editor still loads on demand when the user switches.
//
// Memoized (1B5): the editors only need to re-render when their own props
// change, not whenever the pane does. Their callbacks below are stable.
const BlockEditor = lazy(() =>
  import("./BlockEditor").then((m) => ({ default: memo(m.BlockEditor) })),
)

const RawEditor = lazy(() =>
  import("./RawEditor").then((m) => ({ default: memo(m.RawEditor) })),
)

export function EditorPane() {
  const { retry } = useOpenFile()
  useAutoSave()
  useAutoRename()
  const { requestMode } = useEditorMode()
  // Narrow selectors (1B5): the pane itself depends on the document's
  // identity, never its text, so typing does not re-render it. The text
  // consumers (word count, editor hosts) subscribe on their own below.
  const docPath = useStore((s) => s.openDoc?.path ?? null)
  const docRev = useStore((s) => s.docRev)
  const editorView = useStore((s) => s.editorMode)
  const loadError = useStore((s) => s.loadError)
  const rootPath = useStore((s) => s.rootPath)
  const focusMode = useStore((s) => s.focusMode)

  if (loadError) {
    return (
      <div className="flex h-full flex-col bg-bg">
        <DocumentLoadState error={loadError} onRetry={retry} />
      </div>
    )
  }

  if (docPath === null) return <EmptyEditorState />

  // Breadcrumb: vault name → ...subdirs → filename. Subdir segments are
  // clickable — they reveal the folder in the tree sidebar.
  const { vaultName, folders, fileName } = buildBreadcrumbTrail(rootPath, docPath)

  // Switch to a target mode without toggling. Both modes are pure views
  // over the same `doc.text` — toggling is just a renderer swap, no
  // parse/serialize round-trip happens here.
  function setBlock() {
    if (requestMode("block") === "blocked") notifyBlockViewBlocked()
  }
  function setRaw() { requestMode("raw") }

  return (
    <div className="flex flex-col h-full bg-bg">
      <div className="flex items-center justify-between border-b border-border px-5 py-2.5">
        <div className="flex items-baseline gap-2 min-w-0">
          <FolderBreadcrumb vaultName={vaultName} folders={folders} />
          <EditableFileName key={docPath} path={docPath} fileName={fileName} />
          <SyncFileNameButton key={`sync:${docPath}`} path={docPath} fileName={fileName} />
        </div>
        <div className="flex items-center gap-3 flex-none">
          <WordCount />
          <ModeSegmented mode={editorView} onBlock={setBlock} onRaw={setRaw} />
        </div>
      </div>
      <MarkdownCompatibilityBanner />
      <div
        className={[
          // `relative` anchors the absolutely-positioned find bar (⌘F).
          "flex-1 overflow-hidden relative",
          // Focus mode: panels are hidden (LayoutShell), so center the text
          // column at a comfortable reading measure instead of full-bleed.
          focusMode ? "w-full max-w-[44rem] mx-auto" : "",
        ].join(" ")}
      >
        <FindBar />
        {editorView === "block" ? (
          // Empty fallback (not a spinner): the chunk is usually warm by the
          // time a doc opens, so any flash would just be visual noise.
          <Suspense fallback={<div className="h-full" />}>
            <BlockEditorHost key={docRev} docRev={docRev} />
          </Suspense>
        ) : (
          <Suspense fallback={<div className="p-4 text-text-subtle text-sm">Loading raw editor…</div>}>
            {/* Not keyed on docRev (4.S17): RawEditor keeps its CodeMirror
                view and swaps in a fresh state (fresh undo history) when
                docRev changes, so a reload doesn't flash a blank frame. */}
            <RawEditorHost docRev={docRev} />
          </Suspense>
        )}
      </div>
    </div>
  )
}

/**
 * Word count of the body, off the typing path: subscribes to the text by
 * itself (so the pane doesn't), counts at deferred priority, and counts in
 * place from the end of the frontmatter without slicing or splitting.
 */
function WordCount() {
  const text = useStore((s) => s.openDoc?.text ?? "")
  const deferred = useDeferredValue(text)
  const words = useMemo(() => countWords(deferred, findFrontmatterEnd(deferred)), [deferred])
  return <span className="text-[11px] text-text-subtle">{words} words</span>
}

/**
 * Feeds the block editor. `initialMarkdown` only matters when the editor
 * (re)initializes — BlockEditor ignores later changes for the same `docKey` —
 * so the body this editor itself just emitted is not passed back down. That
 * keeps the memoized editor's props stable while typing; any *other* change
 * to the body (an external write that did not bump `docRev`) still flows
 * through exactly as before.
 */
function BlockEditorHost({ docRev }: { docRev: number }) {
  const text = useStore((s) => s.openDoc?.text ?? "")
  const body = getBody(text)
  const emitted = useRef<string | null>(null)
  const shown = useRef(body)
  if (body !== shown.current && body !== emitted.current) shown.current = body

  const onChangeMarkdown = useCallback((next: string) => {
    const state = useStore.getState()
    const cur = state.openDoc
    // BlockNote's markdown export is asynchronous. If this editor
    // was replaced while it awaited serialization, its result
    // belongs to the previous buffer and must not touch the newly
    // opened note. Renames intentionally keep the same revision.
    if (!cur || state.docRev !== docRev) return
    // Idempotent emit guard: BlockNote re-fires onChange after
    // its own renders even when the resulting markdown is
    // byte-identical. Suppress the patch entirely so we don't
    // mark the doc dirty and trigger a no-op save loop.
    if (getBody(cur.text) === next) return
    emitted.current = next
    state.editOpenDoc(setBody(cur.text, next))
  }, [docRev])

  const docKey = useMemo(() => documentRenderKey(docRev), [docRev])
  return (
    <BlockEditor
      docKey={docKey}
      initialMarkdown={shown.current}
      onChangeMarkdown={onChangeMarkdown}
    />
  )
}

/** Feeds the raw editor the live text; `editOpenDoc` is a stable store action. */
function RawEditorHost({ docRev }: { docRev: number }) {
  const text = useStore((s) => s.openDoc?.text ?? "")
  const editOpenDoc = useStore((s) => s.editOpenDoc)
  return <RawEditor value={text} onChange={editOpenDoc} docRev={docRev} />
}

function EmptyEditorState() {
  const tree = useStore((s) => s.tree)
  const selectedPath = useStore((s) => s.selectedPath)
  const rootPath = useStore((s) => s.rootPath)

  async function newNote() {
    const target = targetParentDir(tree, selectedPath, rootPath)
    if (!target) return
    try {
      await createNewFile(target)
    } catch (e) {
      console.error("new note failed", e)
    }
  }

  return (
    <div className="flex h-full items-center justify-center bg-bg">
      <div className="w-full max-w-2xl px-8">
        <p className="text-[12px] text-text-subtle text-center mb-6">
          Nothing open. Pick where to start.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <QuickAction
            icon={<NotePencil size={20} />}
            label="New note"
            hint="⌘N"
            onClick={newNote}
          />
          <QuickAction
            icon={<FolderOpen size={20} />}
            label="Open recent"
            hint="⌘P"
            onClick={() => openPalette("file")}
          />
          <QuickAction
            icon={<MagnifyingGlass size={20} />}
            label="Search"
            hint="⌘⇧F"
            onClick={() => openPalette("search")}
          />
        </div>
      </div>
    </div>
  )
}

function QuickAction({
  icon, label, hint, onClick,
}: {
  icon: React.ReactNode
  label: string
  hint: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex flex-col items-start gap-3 rounded-lg border border-border bg-surface px-4 py-4 text-left transition-colors hover:border-border-strong hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <span className="text-text-subtle group-hover:text-text transition-colors">{icon}</span>
      <span className="flex items-baseline justify-between w-full gap-2">
        <span className="text-[13px] font-medium text-text">{label}</span>
        <kbd className="font-mono text-[10px] text-text-subtle border border-border rounded px-1.5 py-0.5 group-hover:border-border-strong">
          {hint}
        </kbd>
      </span>
    </button>
  )
}

function FolderBreadcrumb({
  vaultName, folders,
}: { vaultName: string; folders: BreadcrumbFolder[] }) {
  if (!vaultName && folders.length === 0) return null

  function revealInTree(index: number) {
    const target = folders[index]
    if (!target) return
    void revealFolderInTree(target.path).catch((e) =>
      console.error("breadcrumb reveal failed", e),
    )
  }

  return (
    <span className="text-[12px] text-text-subtle truncate min-w-0">
      {vaultName && <span>{vaultName}</span>}
      {vaultName && folders.length > 0 && <span aria-hidden> / </span>}
      {folders.map((seg, i) => (
        <span key={seg.path}>
          <button
            type="button"
            onClick={() => revealInTree(i)}
            title={`Reveal "${seg.name}" in sidebar`}
            className="hover:text-text hover:underline rounded"
          >
            {seg.name}
          </button>
          {i < folders.length - 1 && <span aria-hidden> / </span>}
        </span>
      ))}
      <span aria-hidden> /</span>
    </span>
  )
}

/**
 * Reveal a folder from the breadcrumb (4.S7). The tree is lazy, so the
 * ancestors (and the folder itself) may not be loaded yet: `revealPath`
 * loads and expands every ancestor, then we load + expand the folder and
 * select it. Bails if the vault changed while a listing was in flight.
 */
export async function revealFolderInTree(path: string): Promise<void> {
  const root = useStore.getState().rootPath
  if (!root) return
  const result = await revealPath(path)
  // `revealPath` reports "missing" for directories (it looks for a file);
  // only "stale" means the vault moved under us.
  if (result === "stale" || useStore.getState().rootPath !== root) return
  const node = findNode(useStore.getState().tree, path)
  if (node?.kind !== "dir") return
  if (!node.loaded) {
    const loaded = await loadDirectory(path)
    if (loaded === "stale" || useStore.getState().rootPath !== root) return
  }
  const { toggleFolderExpanded, setSelected } = useStore.getState()
  toggleFolderExpanded(path, true)
  setSelected(path)
}

/**
 * Inline rename of the open note. Callers key it on the doc path, so a
 * file switch mid-edit discards the draft instead of carrying it over; the
 * path captured when editing began is also re-checked at commit, so a blur
 * that lands after the switch can never rename the newly opened note (4.S6).
 */
/**
 * Explicit "rename the file to match the H1" action. Only shown when the
 * first `# H1` slugs to something other than the current filename; notes with
 * no H1 never show it. Subscribes to the target string itself, so typing only
 * re-renders this button when the target actually changes.
 */
export function SyncFileNameButton({ path, fileName }: { path: string; fileName: string }) {
  const target = useStore((s) =>
    s.openDoc?.path === path ? (deriveH1SyncTarget(s.openDoc.text, fileName)?.fileName ?? null) : null,
  )
  const [busy, setBusy] = useState(false)
  if (!target) return null

  async function sync() {
    if (busy || !target) return
    setBusy(true)
    try {
      await renameOpenDoc(target)
    } catch (e) {
      if (e instanceof RenameOpenDocError && e.reason === "unchanged") return
      const exists = e instanceof RenameOpenDocError && /destination exists/i.test(e.message)
      showToast(
        exists
          ? `Couldn't rename: "${target}" already exists`
          : `Couldn't rename: ${e instanceof RenameOpenDocError ? e.message : errorText(e)}`,
        { kind: "error" },
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="group relative flex-none self-center">
      <button
        type="button"
        onClick={() => void sync()}
        disabled={busy}
        aria-label={`Rename file to match the heading: ${target}`}
        className="text-text-subtle hover:text-text hover:bg-elevated focus-visible:text-text rounded p-0.5 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
      >
        <ArrowsClockwise size={13} />
      </button>
      <span
        role="tooltip"
        className="pointer-events-none absolute left-0 top-full z-50 mt-1.5 hidden whitespace-nowrap rounded-md border border-border-strong bg-elevated px-2.5 py-1.5 text-[11px] leading-snug text-text shadow-lg group-hover:block group-focus-within:block"
      >
        <span className="block font-medium">Rename file to match the heading</span>
        <span className="block font-mono text-text-subtle">{target}</span>
      </span>
    </span>
  )
}

export function EditableFileName({ fileName, path }: { fileName: string; path: string }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  // Guards against the Enter → unmount → blur double commit, and against a
  // second commit while the first rename is still in flight.
  const committing = useRef(false)
  const editingPath = useRef<string | null>(null)
  const dotIdx = fileName.lastIndexOf(".")
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName
  const ext = dotIdx > 0 ? fileName.slice(dotIdx) : ""

  function begin() {
    if (committing.current) return
    editingPath.current = path
    setDraft(stem)
    setEditing(true)
  }

  function cancel() {
    editingPath.current = null
    setEditing(false)
  }

  async function commit() {
    const startedFor = editingPath.current
    if (committing.current || startedFor === null) return
    editingPath.current = null
    const trimmed = draft.trim()
    setEditing(false)
    if (!trimmed || trimmed === stem) return
    // The note changed under the input (switch, external move): drop it.
    if (useStore.getState().openDoc?.path !== startedFor) return
    committing.current = true
    try {
      await renameOpenDoc(trimmed)
    } catch (e) {
      if (e instanceof RenameOpenDocError && e.reason === "unchanged") return
      console.error("breadcrumb rename failed", e)
      showToast(`Couldn't rename: ${e instanceof RenameOpenDocError ? e.message : errorText(e)}`, {
        kind: "error",
      })
    } finally {
      committing.current = false
    }
  }

  if (editing) {
    return (
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); void commit() }
          if (e.key === "Escape") { e.preventDefault(); cancel() }
        }}
        onClick={(e) => e.stopPropagation()}
        aria-label="Rename file"
        title={fileName}
        className="text-[14px] font-medium text-text bg-elevated border border-border-strong rounded px-1 -mx-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent min-w-0"
        // Grow with the draft but never past the header row.
        style={{ width: `${Math.max(draft.length + 1, 4)}ch`, maxWidth: "100%" }}
      />
    )
  }

  return (
    <button
      type="button"
      onClick={begin}
      title={ext ? `Rename (${ext.slice(1)})` : "Rename"}
      className="text-[14px] font-medium text-text truncate cursor-text hover:bg-elevated rounded px-1 -mx-1 text-left"
    >
      {stem}
    </button>
  )
}

function ModeSegmented({
  mode, onBlock, onRaw,
}: { mode: "block" | "raw"; onBlock: () => void; onRaw: () => void }) {
  return (
    <div className="inline-flex rounded-md border border-border bg-surface p-0.5" role="tablist">
      <SegBtn
        active={mode === "block"}
        onClick={onBlock}
        title="Block view (⌘E)"
        ariaLabel="Block view"
      >
        <TextAa size={13} weight="bold" />
      </SegBtn>
      <SegBtn
        active={mode === "raw"}
        onClick={onRaw}
        title="Raw markdown (⌘E)"
        ariaLabel="Raw markdown"
      >
        <Code size={13} weight="bold" />
      </SegBtn>
    </div>
  )
}

function SegBtn({
  active, onClick, title, ariaLabel, children,
}: {
  active: boolean
  onClick: () => void
  title: string
  ariaLabel: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={ariaLabel}
      onClick={onClick}
      title={title}
      className={[
        "flex items-center justify-center w-7 h-6 rounded transition-colors",
        active
          ? "bg-accent text-accent-fg"
          : "text-text-subtle hover:text-text hover:bg-elevated",
      ].join(" ")}
    >
      {children}
    </button>
  )
}
