import { useEffect, useRef } from "react"
import { ipc } from "../../lib/ipc"
import { useStore, type OpenDoc } from "../../lib/store"
import { basename, parent, joinPath } from "../../lib/paths"
import { refreshDirectories } from "../tree/treeLoader"
import { noteSelfWrite } from "../watcher/useExternalChanges"
import { extractFirstH1, slugify } from "./headingSync"
import { beginOpenDocPathMutation } from "../../lib/writeDoc"
import { remapOpenDocumentPath } from "../../lib/openDocumentPaths"

const UNTITLED_PATTERN = /^untitled(\s+\d+)?\.(md|markdown)$/i

/**
 * Whether the block editor's "heading committed" signal can matter for
 * `path` (1B9). It is only consumed by auto-rename, which only acts on
 * `untitled*.md` files with `autoRenameFromH1` on — for every other note
 * the editor can skip the cursor lookup + document scan entirely.
 */
export function headingCommitRelevant(
  path: string | null | undefined,
  autoRenameFromH1: boolean = useStore.getState().settings.autoRenameFromH1,
): boolean {
  if (!path || !autoRenameFromH1) return false
  return UNTITLED_PATTERN.test(basename(path))
}

export { extractFirstH1, slugify }

/**
 * True for the one retriable `rename_path` failure: the target name is already
 * taken. The Rust command returns `AppError::Io("destination exists: …")`,
 * which crosses the IPC boundary as `{ kind: "Io", message: "destination
 * exists: …" }` (see `src-tauri/src/errors.rs`).
 */
function isDestinationExists(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false
  const { kind, message } = e as { kind?: unknown; message?: unknown }
  return kind === "Io" && typeof message === "string" && message.startsWith("destination exists:")
}

/**
 * Renames `fromPath` to `<slug><ext>` (or `<slug>-N<ext>` on collision) and points
 * editor/selection/pinned state that referenced the old path at the new one.
 * State for paths the rename doesn't touch is left alone, so this is safe to
 * call for a *previously* open doc after the user has already switched files.
 */
async function performRename(
  fromPath: string,
  slug: string,
  ext: string,
  inFlight: Set<string>,
  renamedAway: Set<string>,
): Promise<void> {
  if (inFlight.has(fromPath)) return
  inFlight.add(fromPath)
  const parentDir = parent(fromPath)
  try {
    const guard = await beginOpenDocPathMutation([fromPath])
    try {
      // Find a non-colliding path; rename_path errors on collision, so loop.
      for (let n = 1; n <= 200; n++) {
        const target = joinPath(parentDir, n === 1 ? `${slug}${ext}` : `${slug}-${n}${ext}`)
        if (target === fromPath) return
        try {
          noteSelfWrite(target)
          noteSelfWrite(fromPath)
          await ipc.renamePath(fromPath, target)
          // Record the move *before* the state change that re-renders, so the
          // leave-fallback effect doesn't try to rename the now-gone source.
          renamedAway.add(fromPath)
          guard.remap(fromPath, target)
          remapOpenDocumentPath(fromPath, target)
          await refreshDirectories([parentDir])
          return
        } catch (e) {
          // Only a name collision is retriable — try the next suffix. Any other
          // error (permissions, missing source, …) must surface, not spin 200×.
          if (isDestinationExists(e)) continue
          throw e
        }
      }
    } finally {
      guard.release()
    }
  } finally {
    inFlight.delete(fromPath)
  }
}

function extOf(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot) : ".md"
}

type Baseline = { path: string; rev: number; h1: string | null }

/**
 * Auto-names an "untitled*.md" file, once, from its first H1.
 *
 * Both triggers are gated on `settings.autoRenameFromH1`, and both require
 * that the H1 was actually edited since this document was opened (so opening
 * a file, an external reload, or editing the body never renames anything):
 *
 * 1. **Committed heading** - once an auto-save settles and the editor reports
 *    the cursor has moved past the heading (`headingCommittedPath`, published
 *    by both the block and raw editors). Text alone is never a commit signal:
 *    a blank paragraph below the heading must not let a half-typed "2026-06"
 *    be grabbed while the cursor is still on it.
 *
 * 2. **Leaving the note** - switching files (or closing the editor) with an
 *    edited H1 that never got committed. The path-mutation guard flushes any
 *    pending write before the rename.
 *
 * After the first rename the file is no longer untitled; further H1 changes
 * are applied explicitly through the breadcrumb sync button.
 */
export function useAutoRename() {
  const doc = useStore((s) => s.openDoc)
  const docRev = useStore((s) => s.docRev)
  const settings = useStore((s) => s.settings)
  const headingCommittedPath = useStore((s) => s.headingCommittedPath)
  // Rename attempts in flight, keyed by source path (see performRename).
  const inFlight = useRef<Set<string>>(new Set())
  // Paths we just renamed away from, so the leave effect can tell "user
  // switched files" from "we renamed this doc".
  const renamedAway = useRef<Set<string>>(new Set())
  const prevDoc = useRef<OpenDoc | null>(null)
  // The H1 as it was when this document (revision) was opened.
  const baseline = useRef<Baseline | null>(null)

  // Effect order matters: leave reads the old baseline before it is replaced.

  // Trigger 2: the note we just left may have an edited, uncommitted H1.
  useEffect(() => {
    const prev = prevDoc.current
    prevDoc.current = doc ?? null
    if (!prev) return
    if (prev.path === doc?.path) return // same doc, just an edit
    maybeRenameOnLeave(prev, baseline.current, inFlight.current, renamedAway.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.path, doc?.text])

  // Re-baseline whenever a different document, or a replaced revision of the
  // same one, becomes current.
  useEffect(() => {
    if (!doc) {
      baseline.current = null
      return
    }
    const b = baseline.current
    if (b && b.path === doc.path && b.rev === docRev) return
    baseline.current = { path: doc.path, rev: docRev, h1: extractFirstH1(doc.text) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.path, docRev])

  // Trigger 1: rename the active doc once its edited H1 is committed and saved.
  useEffect(() => {
    if (!settings.autoRenameFromH1) return
    if (!doc) return
    if (doc.dirty) return // wait for the save to settle
    if (!doc.savedAt) return // never saved -> not eligible
    if (!UNTITLED_PATTERN.test(basename(doc.path))) return
    if (headingCommittedPath !== doc.path) return
    const target = editedSlug(doc.text, baseline.current, doc.path)
    if (!target) return

    performRename(doc.path, target, extOf(doc.path), inFlight.current, renamedAway.current).catch((e) =>
      console.error("auto-rename failed", e),
    )
  }, [doc?.path, doc?.dirty, doc?.savedAt, doc?.text, headingCommittedPath, settings.autoRenameFromH1])

  // On unmount, treat the last-open note as left.
  useEffect(() => {
    return () => {
      const prev = prevDoc.current
      if (prev) maybeRenameOnLeave(prev, baseline.current, inFlight.current, renamedAway.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}

/** Slug for `text`'s H1, only if that H1 differs from the opened baseline. */
function editedSlug(text: string, baseline: Baseline | null, path: string): string | null {
  if (!baseline || baseline.path !== path) return null
  const h1 = extractFirstH1(text)
  if (!h1 || h1 === baseline.h1) return null
  return slugify(h1) || null
}

function maybeRenameOnLeave(
  prev: OpenDoc,
  baseline: Baseline | null,
  inFlight: Set<string>,
  renamedAway: Set<string>,
): void {
  if (renamedAway.has(prev.path)) {
    renamedAway.delete(prev.path)
    return
  }
  if (!useStore.getState().settings.autoRenameFromH1) return
  if (!UNTITLED_PATTERN.test(basename(prev.path))) return
  const slug = editedSlug(prev.text, baseline, prev.path)
  if (!slug) return

  performRename(prev.path, slug, extOf(prev.path), inFlight, renamedAway).catch((e) =>
    console.error("auto-rename (on leave) failed", e),
  )
}
