import { useEffect } from "react"
import { listenForThisWindow } from "../../lib/windowEvents"
import { ipc } from "../../lib/ipc"
import { useStore } from "../../lib/store"
import { cancelQueuedOpenDocSave } from "../../lib/writeDoc"
import { runVaultListingExclusive } from "../../lib/vaultTransactions"
import { parent } from "../../lib/paths"
import { refreshDirectories } from "../tree/treeLoader"
import { flushPendingBlockExports } from "../editor/blockEditorHydration"

type VaultEvent = { paths: string[] }

const RECENT_WRITE_WINDOW_MS = 1000
const recentSelfWrites = new Map<string, number>()

function pruneSelfWrites(now: number) {
  for (const [path, at] of recentSelfWrites) {
    if (now - at > RECENT_WRITE_WINDOW_MS) recentSelfWrites.delete(path)
  }
}

export function noteSelfWrite(path: string) {
  const now = Date.now()
  // Entries past the window can never suppress anything; drop them so the map
  // stays bounded by writes-per-second instead of growing for the session.
  pruneSelfWrites(now)
  recentSelfWrites.set(path, now)
}

/** Test hook: number of tracked self-writes. */
export function selfWriteCount(): number {
  return recentSelfWrites.size
}

/**
 * Handle a debounced batch of vault changes from the Rust watcher. Exported
 * for tests; the production listener forwards `e.payload.paths` directly.
 *
 * Two independent decisions are made here:
 *
 * - Tree refresh: skipped when every path in the batch is within our
 *   self-write window, since `recentSelfWrites` is populated immediately
 *   before each frontend-initiated write. This is purely an optimisation.
 *
 * - Open-doc reload: deliberately NOT gated by the self-write window.
 *   The window can false-positive when an external write lands within a
 *   second of an autosave — dropping the event then meant the editor would
 *   keep its stale buffer and the next autosave would clobber the external
 *   change on disk. Instead, we always re-read the file when the open path
 *   is in the batch and only bail when the bytes match what's already in
 *   the buffer (true echo or no-op write).
 *
 * Known semantic edge: if the user typed in the last ~500ms before an
 * external write lands AND the doc was clean at the moment the watcher
 * event arrived (i.e. the autosave already flushed those bytes), the
 * external write wins. The user's typed bytes are flushed first (Phase 8
 * autosave debounce), then the external reload replaces them. Dirty-in-
 * memory edits are preserved (see the `doc.dirty` guard below); only the
 * narrow already-saved-then-superseded race loses bytes, and the same
 * race existed pre-refactor.
 */
export async function handleVaultChange(paths: string[]): Promise<void> {
  await runVaultListingExclusive(async () => {
    const root = useStore.getState().rootPath
    if (!root) return

    const nonSelfPaths = paths.filter((p) => {
      const at = recentSelfWrites.get(p)
      return !at || (Date.now() - at) > RECENT_WRITE_WINDOW_MS
    })

    if (nonSelfPaths.length > 0) {
      try {
        await refreshDirectories(nonSelfPaths.map(parent))
        if (useStore.getState().rootPath !== root) return
      } catch (_err) { /* root went away */ }
    }

    // BlockEditor debounces its markdown export; keystrokes from the last
    // ~200ms are not in the store yet, so the doc would look clean. Flush so
    // they mark it dirty before we decide whether to reload.
    flushPendingBlockExports()
    const doc = useStore.getState().openDoc
    if (!doc || !paths.includes(doc.path)) return

    if (doc.dirty) {
      console.warn(`External change to dirty file ${doc.path} — keeping local edits`)
      return
    }

    try {
      const snapshot = await ipc.readFile(doc.path)
      // The read crosses an async boundary. The user may have typed, switched
      // files, or otherwise replaced the buffer while Rust was reading. Only
      // apply the result to the same unchanged, still-clean document snapshot.
      // Flush again: typing during the read must also win over the reload.
      flushPendingBlockExports()
      const current = useStore.getState().openDoc
      if (
        !current ||
        current.path !== doc.path ||
        current.dirty ||
        current.contentFingerprint !== doc.contentFingerprint
      ) {
        return
      }
      // Short-circuit on byte-identical content. This is what makes it safe
      // to bypass the self-write filter above: an autosave echo reads back as
      // bytes-equal to the buffer, while a real external edit doesn't. The
      // digest is a pure function of those bytes, so it already matches too.
      if (snapshot.text === current.text) return

      // Drop only queued-not-started work for this path. An active IPC write is
      // never cancelled (and cannot reach this branch because it keeps the
      // document dirty until it settles).
      cancelQueuedOpenDocSave(current.path)

      // S2.1: a clean receiver just reloads. Taking the new digest with the
      // text is what keeps this window's next save in-precondition instead of
      // conflicting against the write it just absorbed.
      const { openAnalyzedDocument } = useStore.getState()
      openAnalyzedDocument(current.path, snapshot.text, "external", snapshot.digest)
    } catch (_e) { /* file gone */ }
  })
}

let running: Promise<void> | null = null
let queued: Set<string> | null = null

/**
 * Serialise watcher batches. While one batch is being processed, later
 * batches are merged into a single queued one instead of each queueing its
 * own full refresh + file read behind the exclusive runner.
 */
export function enqueueVaultChange(paths: string[]): Promise<void> {
  if (running) {
    if (!queued) queued = new Set()
    for (const p of paths) queued.add(p)
    return running
  }
  const run = (async () => {
    try {
      await handleVaultChange(paths)
      while (queued) {
        const next = [...queued]
        queued = null
        await handleVaultChange(next)
      }
    } catch (err) {
      console.error(err)
    } finally {
      running = null
    }
  })()
  running = run
  return run
}

export function useExternalChanges() {
  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    // Labelled subscription: this window only hears about changes under the
    // vault *it* asked the Rust watcher to watch (reference behavior S1.3).
    listenForThisWindow<VaultEvent>("vault-changed", (e) => {
      void enqueueVaultChange(e.payload.paths)
    })
      .then((u) => {
        // The effect may have been cleaned up before listen() resolved (strict
        // mode / fast unmount); drop the listener instead of leaking it.
        if (cancelled) u()
        else unlisten = u
      })
      .catch((err) => console.error("vault-changed listen failed", err))
    return () => {
      cancelled = true
      unlisten?.()
      unlisten = null
    }
  }, [])
}
