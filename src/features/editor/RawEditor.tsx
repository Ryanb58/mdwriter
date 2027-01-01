import { useEffect, useMemo, useRef, useState } from "react"
import { Annotation, EditorState, type Extension } from "@codemirror/state"
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view"
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands"
import { markdown } from "@codemirror/lang-markdown"
import { defaultHighlightStyle, HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { useRawImagePaste } from "./useRawImagePaste"
import { useLinkActivation } from "./useLinkActivation"
import { useLoadedVaultNotes, useOnDemandVaultNotes } from "../../lib/vaultNotes"
import { useStore } from "../../lib/store"
import { showToast } from "../../lib/toast"
import { headingCommitRelevant } from "./useAutoRename"
import { rawHeadingCommitted } from "./headingSync"
import { scrollViewToMatch } from "./scrollViewToMatch"
import { flashHighlight } from "./flashHighlight"
import {
  applyRawFindHighlight,
  rawFindHighlightField,
  rawFindHighlightTheme,
} from "./rawFindHighlight"
import {
  decorateLinks,
  rebuildLinkDecorations,
  wikilinkCompletion,
  type WikilinkCompletionState,
} from "./wikilinkCM"
import { RawWikilinkPopup } from "./RawWikilinkPopup"

/**
 * Raw-mode syntax colours (5.3-c). Built from `defaultHighlightStyle`'s own
 * tag list (its `specs` are public API) so no direct `@lezer/highlight`
 * dependency is needed, but every colour is swapped for an app theme
 * variable. Those variables are redefined per palette in App.css (`html.dark`,
 * `html.light`, and the prefers-color-scheme fallback), so one style is
 * readable in both themes:
 *   - headings / strong: bold, normal text colour (no underline — the
 *     default's underlined headings read as links in prose);
 *   - emphasis / strikethrough: font-style only, no colour change;
 *   - links: accent colour with an underline;
 *   - URLs, link labels, `---` rules, fenced-code info: accent colour;
 *   - link titles / quoted strings, escapes, HTML comments, meta and every
 *     other coloured token: muted text colour, so markup recedes behind
 *     prose instead of competing with it. Estimated from the palette's
 *     oklch lightness (Y ≈ L³), accent and muted are ≈4.6:1 or better
 *     against `--color-bg` in both palettes (light accent is the floor).
 */
const ACCENT_TAG_COLOR = "#219" // url / contentSeparator / labelName in defaultHighlightStyle
const rawHighlightStyle = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec) => {
    const next = { ...spec }
    if (next.textDecoration === "underline" && next.fontWeight === "bold") {
      // heading
      delete next.textDecoration
    } else if (next.textDecoration === "underline") {
      // link
      next.color = "var(--color-accent)"
    }
    if (typeof next.color === "string" && !next.color.startsWith("var(")) {
      next.color = next.color === ACCENT_TAG_COLOR
        ? "var(--color-accent)"
        : "var(--color-text-muted)"
    }
    return next
  }),
)

/**
 * The editor may take focus on mount / buffer swap only when no other
 * focus owner is active (4.S2). A watcher reload or AI "apply" bumps the
 * buffer while the user is typing in the AI composer, the Properties pane,
 * the find bar or a modal; stealing focus there loses their keystrokes.
 * Plain buttons (e.g. a tree row that just opened this note) don't count.
 */
export function editorMayTakeFocus(host: HTMLElement | null): boolean {
  const active = document.activeElement
  if (!active || active === document.body) return true
  if (host?.contains(active)) return true
  if (active.closest("[data-find-bar], [aria-modal='true'], [role='dialog']")) return false
  if (active instanceof HTMLElement && active.isContentEditable) return false
  return !(
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement
  )
}

/** Marks the full-buffer replacement that mirrors an external `value`. */
const externalSync = Annotation.define<boolean>()

export function RawEditor({
  value,
  onChange,
  docRev = 0,
}: {
  value: string
  onChange: (next: string) => void
  /**
   * Buffer identity. A change means "this is a different buffer" (file
   * switch, accepted external reload): the view is kept but its state is
   * replaced, which resets undo history without a remount (4.S17).
   */
  docRev?: number
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const [trigger, setTrigger] = useState<WikilinkCompletionState | null>(null)
  const loadedNotes = useLoadedVaultNotes()
  const completeNotes = useOnDemandVaultNotes(trigger !== null)
  // Hold the live note list in a ref so the CM decoration callback —
  // which lives outside React and doesn't re-run on prop changes — can
  // always reach the current vault when resolving links.
  const notesRef = useRef(loadedNotes)
  notesRef.current = loadedNotes
  // The note list the decorations were last built against; lets the
  // rebuild effect skip the mount run (the view just built them) (1B8).
  const decoratedNotesRef = useRef(loadedNotes)
  // Latest onChange, read by the CM listener so a new callback identity
  // never requires rebuilding the editor (1B7).
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  // The last text this editor emitted or was synced to. When `value`
  // comes back equal to it, the view already holds that text and the
  // O(n) `doc.toString()` comparison can be skipped (1B7).
  const lastSyncedRef = useRef(value)
  const docRevRef = useRef(docRev)
  const extensionsRef = useRef<Extension[] | null>(null)
  // Path of the note the current buffer belongs to (tracks renames too).
  const openPath = useStore((s) => s.openDoc?.path ?? null)
  const lastPathRef = useRef(openPath)

  // `wikilinkCompletion` returns both the extension and a `dismiss()`
  // entrypoint the popup calls on Esc; build them once per editor mount.
  const completion = useMemo(
    () => wikilinkCompletion((s) => setTrigger(s)),
    [],
  )

  useEffect(() => {
    if (!hostRef.current) return
    const extensions: Extension[] = [
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      markdown(),
      syntaxHighlighting(rawHighlightStyle),
      EditorView.lineWrapping,
      decorateLinks(() => notesRef.current),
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
  }, [])

  // A new buffer (file switch / accepted external reload): swap the state
  // on the existing view instead of remounting. Fresh state = fresh undo
  // history, so ⌘Z can never cross into the previous buffer. Plugins are
  // destroyed and rebuilt by `setState`; listeners live in the extension
  // list, so nothing is added to the view.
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
    // Same note reloaded from disk → keep the reading position; a
    // different note starts at the top like a fresh open.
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

  // Declared after the docRev effect on purpose: effects run in order, so
  // the reset above still sees the path the old buffer belonged to.
  useEffect(() => {
    lastPathRef.current = openPath
  }, [openPath])

  // Sync external value changes that keep the same buffer identity.
  useEffect(() => {
    const v = viewRef.current
    if (!v) return
    // Our own keystroke echoing back through the store: nothing to do,
    // and no second O(n) flatten of the document.
    if (value === lastSyncedRef.current) return
    lastSyncedRef.current = value
    if (v.state.doc.toString() !== value) {
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: value },
        annotations: externalSync.of(true),
      })
    }
  }, [value])

  // Whenever the vault note list changes, ask the decoration plugin to
  // recompute so resolved↔broken styling stays accurate without a doc
  // edit. The ref above keeps the resolver's view of `notes` fresh too.
  useEffect(() => {
    const v = viewRef.current
    if (!v) return
    if (decoratedNotesRef.current === loadedNotes) return
    decoratedNotesRef.current = loadedNotes
    v.dispatch({ effects: rebuildLinkDecorations.of() })
  }, [loadedNotes])

  useRawImagePaste(viewRef)
  useLinkActivation(hostRef)
  usePendingScroll(viewRef)
  useConsumePendingCursorAtEnd(viewRef, value, hostRef)

  return (
    <>
      <div ref={hostRef} className="h-full overflow-auto" />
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

/**
 * Auto-rename "title is done" signal for raw mode: the cursor has moved past
 * the first H1 line. Skipped (cheap) for every note auto-rename can't act on.
 */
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

function findLineElement(view: EditorView, pos: number): HTMLElement | null {
  let n: Node | null = view.domAtPos(pos).node
  while (n) {
    if (n instanceof HTMLElement && n.classList.contains("cm-line")) return n
    n = n.parentNode
  }
  return null
}

/**
 * When the active doc was just created via the "new file" tree action,
 * createNewFile flagged its path in `pendingCursorAtEnd`. Move the
 * caret to the end of the buffer and focus, so the user's first
 * keystroke types into the seeded `# ` heading instead of in front of it.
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
    // Defer one frame so the value-sync dispatch above has settled into
    // the view's doc — otherwise the position we set is for the prior
    // doc and the next dispatch overrides it.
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

export function usePendingScroll(viewRef: React.RefObject<EditorView | null>, frontmatterLines = 0) {
  const pending = useStore((s) => s.pendingScroll)
  const setPending = useStore((s) => s.setPendingScroll)
  const openPath = useStore((s) => s.openDoc?.path ?? null)
  const activeRequest = useRef<number | null>(null)

  useEffect(() => {
    const view = viewRef.current
    if (!pending || !openPath || pending.path !== openPath) {
      if (view && activeRequest.current !== null) applyRawFindHighlight(view, null)
      activeRequest.current = null
      return
    }
    // Defer a frame so the value-sync effect upstream has applied the new
    // file's content before we walk the doc for the match.
    const raf = requestAnimationFrame(() => {
      const view = viewRef.current
      if (!view) return
      if (pending.kind === "find-raw") {
        activeRequest.current = pending.requestId
        applyRawFindHighlight(view, { from: pending.from, to: pending.to })
        return
      }
      if (pending.kind !== "vault-reveal") return
      if (activeRequest.current !== null) {
        applyRawFindHighlight(view, null)
        activeRequest.current = null
      }
      if (pending.line <= frontmatterLines) {
        // The requested hit isn't rendered in block view. Let the user
        // choose source mode rather than jumping to unrelated body text.
        setPending(null)
        const rev = useStore.getState().docRev
        showToast("This match is in the note’s frontmatter.", {
          action: { label: "View source", onClick: () => {
            const state = useStore.getState()
            if (state.docRev !== rev || state.openDoc?.path !== openPath) return
            state.requestEditorMode("raw")
            state.setPendingScroll(pending)
          } },
        })
        return
      }
      const line = pending.line - frontmatterLines
      const pos = scrollViewToMatch(view, pending.matchText, pending.occurrence, line, {
        caseSensitive: pending.caseSensitive,
        preferLine: true,
      })
      if (pos) {
        const doc = view.state.doc
        requestAnimationFrame(() => {
          const v = viewRef.current
          if (!v || v.state.doc !== doc) return
          flashHighlight(findLineElement(v, pos.from))
        })
      }
      setPending(null)
    })
    return () => cancelAnimationFrame(raf)
  }, [pending, openPath, viewRef, setPending, frontmatterLines])
}
