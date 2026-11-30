import { useCallback, useEffect, useState } from "react"
import { ipc } from "../../lib/ipc"
import { useStore } from "../../lib/store"
import { flushOpenDocSave } from "../../lib/writeDoc"
import { errorText } from "../../lib/toast"
import { findNode } from "../tree/findNode"
import { flushPendingBlockExports } from "./blockEditorHydration"

export function useOpenFile() {
  const selectedPath = useStore((s) => s.selectedPath)
  const setOpenDoc = useStore((s) => s.setOpenDoc)
  const openAnalyzedDocument = useStore((s) => s.openAnalyzedDocument)
  const setLoadError = useStore((s) => s.setLoadError)
  const [retryToken, setRetryToken] = useState(0)

  const retry = useCallback(() => setRetryToken((value) => value + 1), [])

  useEffect(() => {
    const sourceDoc = useStore.getState().openDoc
    let sourcePath = sourceDoc?.path ?? null

    const currentError = useStore.getState().loadError
    if (currentError && currentError.path !== selectedPath) setLoadError(null)

    // Selection restoration after a rejected save lands here. The original
    // buffer is already open, so there is nothing to read or replace.
    if (selectedPath && selectedPath === sourcePath) return

    // If the selected row is a directory, leave the current openDoc alone —
    // tree selection (highlight) is independent of which file is open.
    const node = selectedPath
      ? findNode(useStore.getState().tree, selectedPath)
      : null
    if (node?.kind === "dir") return
    // Skip non-markdown paths: covers phantom tree entries (folder not yet
    // reflected) and visible non-markdown file nodes (PDFs, images, etc.).
    if (selectedPath && !/\.(md|markdown)$/i.test(selectedPath)) return

    if (!selectedPath && !sourcePath) {
      setOpenDoc(null)
      setLoadError(null)
      return
    }

    let cancelled = false

    const restoreSourceSelection = () => {
      const current = useStore.getState()
      if (cancelled || current.selectedPath !== selectedPath) return
      useStore.setState({
        selectedPath: sourcePath,
        selectedPaths: sourcePath ? new Set([sourcePath]) : new Set(),
        pendingCursorAtEnd: current.pendingCursorAtEnd === selectedPath
          ? null
          : current.pendingCursorAtEnd,
        pendingScroll: current.pendingScroll?.path === selectedPath
          ? null
          : current.pendingScroll,
      })
    }

    // Before the buffer is replaced (or closed) after an await, the user may
    // have typed into the old note — focus can stay in the block editor, e.g.
    // after a wikilink click. Pull any debounced block export into the store
    // FIRST (once the buffer is swapped, EditorPane's docRev guard drops it),
    // then decide on FRESH state and save those bytes while the old path is
    // still current. Repeat while each save's await lets newer keystrokes in;
    // stop if a save leaves the same text dirty (nothing more to do here).
    // Returns false when navigation must stop (cancelled, superseded, the
    // target is already open, or the save failed and selection was restored).
    let lastFlushedText: string | null = null
    const saveLatestSource = async (): Promise<boolean> => {
      while (true) {
        if (cancelled || useStore.getState().selectedPath !== selectedPath) return false
        flushPendingBlockExports()
        const current = useStore.getState().openDoc
        if (selectedPath && current?.path === selectedPath) return false
        if (!current?.dirty || current.text === lastFlushedText) return true
        sourcePath = current.path
        lastFlushedText = current.text
        try {
          await flushOpenDocSave(sourcePath)
        } catch {
          restoreSourceSelection()
          return false
        }
      }
    }

    ;(async () => {
      if (sourcePath) {
        try {
          // Await the coordinator before crossing the read boundary. This
          // serializes the old document's bytes ahead of any replacement and
          // prevents a later path from replacing its single queued snapshot.
          // (flushOpenDocSave also drains pending block exports; doing it here
          // keeps that guarantee local to the navigation decision.)
          flushPendingBlockExports()
          lastFlushedText = useStore.getState().openDoc?.text ?? null
          await flushOpenDocSave(sourcePath)
          // A concurrent rename can move the buffer while this navigation is
          // waiting at the coordinator barrier. Follow the live source path
          // for any later edit or failure restoration.
          sourcePath = useStore.getState().openDoc?.path ?? null
        } catch {
          restoreSourceSelection()
          return
        }
      }

      if (cancelled || useStore.getState().selectedPath !== selectedPath) return

      if (!selectedPath) {
        // Keystrokes may have landed while the save above was in flight.
        if (!(await saveLatestSource())) return
        setOpenDoc(null)
        setLoadError(null)
        return
      }

      try {
        const snapshot = await ipc.readFile(selectedPath)
        if (cancelled || useStore.getState().selectedPath !== selectedPath) return

        // The read can be slow enough for the user to type into the old note.
        if (!(await saveLatestSource())) return
        if (useStore.getState().openDoc?.path === selectedPath) return
        // The digest travels with the text: it is the precondition every save
        // of this buffer asserts against (S2.3).
        openAnalyzedDocument(selectedPath, snapshot.text, "disk", snapshot.digest)
      } catch (e) {
        if (cancelled) return
        setLoadError({
          path: selectedPath,
          message: errorText(e),
        })
      }
    })()
    return () => { cancelled = true }
  }, [openAnalyzedDocument, retryToken, selectedPath, setLoadError, setOpenDoc])

  return { retry }
}
