import { useEffect, useMemo, useRef, useState } from "react"
import { Annotation, EditorState, type Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { readText } from "@tauri-apps/plugin-clipboard-manager"
import { useRawImagePaste } from "./useRawImagePaste"
import { useLinkActivation } from "./useLinkActivation"
import { useLoadedVaultNotes, useOnDemandVaultNotes } from "../../lib/vaultNotes"
import { useStore } from "../../lib/store"
import { errorText, showToast } from "../../lib/toast"
import { headingCommitRelevant } from "./useAutoRename"
import { rawHeadingCommitted } from "./headingSync"
import {
  rawFindHighlightField,
  rawFindHighlightTheme,
} from "./rawFindHighlight"
import { rebuildLinkDecorations, wikilinkCompletion, type WikilinkCompletionState } from "./wikilinkCM"
import { RawWikilinkPopup } from "./RawWikilinkPopup"
import { editorMayTakeFocus, usePendingScroll } from "./RawEditor"
import { prosemarkExtensions } from "./prosemarkExtensions"

/** Marks the full-buffer replacement that mirrors an external `value`. */
const externalSync = Annotation.define<boolean>()

export function ProsemarkEditor({
  value,
  onChange,
  docRev = 0,
  frontmatterLines = 0,
}: {
  value: string
  onChange: (next: string) => void
  /**
   * Buffer identity. A change means "this is a different buffer" (file
   * switch, accepted external reload): the view is kept but its state is
   * replaced, which resets undo history without a remount.
   */
  docRev?: number
  /** Lines of frontmatter stripped from `value`, to map vault-search line numbers. */
  frontmatterLines?: number
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const [trigger, setTrigger] = useState<WikilinkCompletionState | null>(null)
  const loadedNotes = useLoadedVaultNotes()
  const completeNotes = useOnDemandVaultNotes(trigger !== null)
  const notesRef = useRef(loadedNotes)
  notesRef.current = loadedNotes
  const decoratedNotesRef = useRef(loadedNotes)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const lastSyncedRef = useRef(value)
  const docRevRef = useRef(docRev)
  const extensionsRef = useRef<Extension[] | null>(null)
  const openPath = useStore((s) => s.openDoc?.path ?? null)
  const lastPathRef = useRef(openPath)

  const completion = useMemo(() => wikilinkCompletion((s) => setTrigger(s)), [])

  useEffect(() => {
    if (!hostRef.current) return
    const extensions: Extension[] = [
      prosemarkExtensions(() => notesRef.current),
      completion.extension,
      rawFindHighlightField,
      rawFindHighlightTheme,
      EditorView.theme({ "&": { height: "100%" } }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          const fromSync = u.transactions.some((tr) => tr.annotation(externalSync))
          if (!fromSync) {
            const next = u.state.doc.toString()
            lastSyncedRef.current = next
            onChangeRef.current(next)
          }
        }
        if (u.selectionSet || u.docChanged) {
          reportSelection(u.view)
          publishRawHeadingCommit(u.view)
        }
      }),
    ]
    extensionsRef.current = extensions
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({ doc: value, extensions }),
    })
    viewRef.current = view
    const host = hostRef.current
    const focusFrame = requestAnimationFrame(() => {
      if (editorMayTakeFocus(host)) view.focus()
    })
    return () => {
      cancelAnimationFrame(focusFrame)
      view.destroy()
      viewRef.current = null
      extensionsRef.current = null
      useStore.getState().setEditorSelection(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A new buffer: swap the state on the existing view (fresh undo history,
  // no remount flash), keeping the reading position when it's the same note.
  useEffect(() => {
    if (docRevRef.current === docRev) return
    docRevRef.current = docRev
    const view = viewRef.current
    const extensions = extensionsRef.current
    if (!view || !extensions) return
    const prevPath = lastPathRef.current
    const nextPath = openPath
    const scrollTop = view.scrollDOM.scrollTop
    view.setState(EditorState.create({ doc: value, extensions }))
    lastSyncedRef.current = value
    decoratedNotesRef.current = notesRef.current
    view.scrollDOM.scrollTop = prevPath === nextPath ? scrollTop : 0
    useStore.getState().setEditorSelection(null)
    const host = hostRef.current
    const frame = requestAnimationFrame(() => {
      if (viewRef.current === view && editorMayTakeFocus(host)) view.focus()
    })
    return () => cancelAnimationFrame(frame)
    // `value` is read at the moment the buffer identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docRev])

  // Declared after the docRev effect on purpose: it must still see the path
  // the old buffer belonged to.
  useEffect(() => {
    lastPathRef.current = openPath
  }, [openPath])

  useEffect(() => {
    const v = viewRef.current
    if (!v) return
    if (value === lastSyncedRef.current) return
    lastSyncedRef.current = value
    if (v.state.doc.toString() !== value) {
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: value },
        annotations: externalSync.of(true),
      })
    }
  }, [value])

  useEffect(() => {
    const v = viewRef.current
    if (!v) return
    if (decoratedNotesRef.current === loadedNotes) return
    decoratedNotesRef.current = loadedNotes
    v.dispatch({ effects: rebuildLinkDecorations.of() })
  }, [loadedNotes])

  useRawImagePaste(viewRef)
  useLinkActivation(hostRef)
  usePlainTextPaste(viewRef, hostRef)
  usePendingScroll(viewRef, frontmatterLines)
  useConsumePendingCursorAtEnd(viewRef, value, hostRef)

  return (
    <>
      <div ref={hostRef} className="prosemark-editor relative h-full overflow-auto" />
      <RawWikilinkPopup
        state={trigger}
        notes={completeNotes.notes}
        status={completeNotes.status}
        viewRef={viewRef}
        onDismiss={completion.dismiss}
      />
    </>
  )
}

function publishRawHeadingCommit(view: EditorView) {
  const state = useStore.getState()
  const path = state.openDoc?.path ?? null
  if (!path || !headingCommitRelevant(path)) return
  const committed = rawHeadingCommitted(view.state.doc.toString(), view.state.selection.main.head)
  state.setHeadingCommittedPath(committed ? path : null)
}

function reportSelection(view: EditorView) {
  const { from, to } = view.state.selection.main
  const text = from === to ? "" : view.state.sliceDoc(from, to)
  const { openDoc, setEditorSelection } = useStore.getState()
  setEditorSelection(text ? { text, sourcePath: openDoc?.path ?? null } : null)
}

/**
 * Cmd/Ctrl+Shift+V → paste without formatting. WKWebView doesn't always
 * fire a native paste event for this shortcut, so read the clipboard text
 * ourselves and insert it verbatim at the selection.
 */
function usePlainTextPaste(
  viewRef: React.RefObject<EditorView | null>,
  hostRef: React.RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    async function onKeyDown(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return
      if (e.key !== "v" && e.key !== "V") return
      const target = e.target as Element | null
      if (target?.closest?.("input, textarea")) return
      e.preventDefault()
      e.stopPropagation()
      const view = viewRef.current
      if (!view) return
      const { docRev } = useStore.getState()
      try {
        const text = await readText()
        if (!text || viewRef.current !== view || useStore.getState().docRev !== docRev) return
        view.dispatch({
          // CodeMirror measures CRLF as a single character.
          ...view.state.replaceSelection(text),
          scrollIntoView: true,
          userEvent: "input.paste",
        })
      } catch (err) {
        console.error("[plain paste] failed:", err)
        showToast(`Couldn't paste as plain text: ${errorText(err)}`, { kind: "error" })
      }
    }
    host.addEventListener("keydown", onKeyDown, true)
    return () => host.removeEventListener("keydown", onKeyDown, true)
  }, [viewRef, hostRef])
}

/**
 * A freshly created note is seeded with `# `; move the caret to the end and
 * focus so the first keystroke types into the heading.
 */
function useConsumePendingCursorAtEnd(
  viewRef: React.RefObject<EditorView | null>,
  value: string,
  hostRef: React.RefObject<HTMLDivElement | null>,
) {
  const pending = useStore((s) => s.pendingCursorAtEnd)
  const openPath = useStore((s) => s.openDoc?.path ?? null)
  const clear = useStore((s) => s.setPendingCursorAtEnd)

  useEffect(() => {
    if (!pending || !openPath || pending !== openPath) return
    const raf = requestAnimationFrame(() => {
      const view = viewRef.current
      if (!view) return
      const len = view.state.doc.length
      view.dispatch({ selection: { anchor: len } })
      if (editorMayTakeFocus(hostRef.current)) view.focus()
      clear(null)
    })
    return () => cancelAnimationFrame(raf)
  }, [pending, openPath, value, viewRef, clear, hostRef])
}
