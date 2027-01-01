import { useEffect, useMemo, useRef, useState } from "react"
import { CaretDown, CaretUp, X } from "@phosphor-icons/react"
import { useShallow } from "zustand/react/shallow"
import { getBody } from "../../lib/doc"
import { useStore, type PendingScroll, type RawFindTarget } from "../../lib/store"
import { findRanges, wrapIndex } from "./findInText"
import { markFindTarget, useFindState } from "./findState"

const QUERY_DEBOUNCE_MS = 150

/** In-note Find uses exact ranges from whichever editor is currently visible. */
export function FindBar() {
  const open = useFindState((state) => state.open)
  const setOpen = useFindState((state) => state.setOpen)
  const [query, setQuery] = useState("")
  const inputRef = useRef<HTMLInputElement>(null)
  // Monotonic across open/close cycles so a reopened bar never reuses ids.
  const requestId = useRef(0)
  const hasDoc = useStore((state) => state.openDoc !== null)

  // Cmd/Ctrl+F opens or re-focuses the bar without pulling focus into either
  // editor. Editor-specific target handling also leaves this input focused.
  // This listener stays mounted while the match logic below does not.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return
      if (event.key !== "f" && event.key !== "F") return
      if (event.defaultPrevented || event.isComposing || !useStore.getState().openDoc) return
      if (document.querySelector('[aria-modal="true"]')) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA") &&
        !target.closest("[data-find-bar]")
      ) {
        return
      }
      event.preventDefault()
      setOpen(true)
      requestAnimationFrame(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [setOpen])

  // FindBar normally stays mounted, but a surrounding editor teardown should
  // not leave an exact decoration alive in session state, nor leave the
  // shared flag claiming Find is open.
  useEffect(() => () => {
    clearExactFindTarget()
    useFindState.getState().setOpen(false)
  }, [])

  // Match computation and its subscription to the text only exist while
  // the bar is visible.
  if (!open || !hasDoc) return null

  return (
    <OpenFindBar
      query={query}
      setQuery={setQuery}
      inputRef={inputRef}
      requestId={requestId}
      onClose={() => setOpen(false)}
    />
  )
}

function OpenFindBar({
  query,
  setQuery,
  inputRef,
  requestId,
  onClose,
}: {
  query: string
  setQuery: (query: string) => void
  inputRef: React.RefObject<HTMLInputElement | null>
  requestId: React.MutableRefObject<number>
  onClose: () => void
}) {
  const [idx, setIdx] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const hasJumped = useRef(false)

  const doc = useStore(useShallow((state) => state.openDoc
    ? { path: state.openDoc.path, text: state.openDoc.text }
    : null))
  const docRev = useStore((state) => state.docRev)
  const editorMode = useStore((state) => state.editorMode)
  const setPendingScroll = useStore((state) => state.setPendingScroll)

  const text = doc?.text ?? ""
  const searchText = editorMode === "raw" ? text : getBody(text)
  const matches = useMemo(
    () => findRanges(searchText.replace(/\r\n?/g, "\n"), query),
    [searchText, query],
  )
  const total = matches.length
  const displayIdx = Math.min(idx, Math.max(0, total - 1))

  function targetAt(index: number): RawFindTarget | null {
    const match = matches[index]
    return doc && match
      ? { kind: "find-raw", path: doc.path, ...match, requestId: ++requestId.current }
      : null
  }

  function jump(nextIdx: number) {
    if (!doc || !query || total === 0) return
    const next = wrapIndex(nextIdx, total)
    const target = targetAt(next)
    if (!target) return
    setIdx(next)
    hasJumped.current = true
    publishTarget(target, true)
  }
  // Explicit navigation (query debounce, Enter/arrows, next/prev) scrolls the
  // match into view; a geometry refresh after a document edit must not yank
  // the viewport back to it (4.C3). Intent is recorded before publishing so
  // the editor reading the target sees the matching flag.
  function publishTarget(target: RawFindTarget, scroll: boolean) {
    markFindTarget(target.requestId, scroll)
    setPendingScroll(target)
  }
  const jumpRef = useRef(jump)
  jumpRef.current = jump

  // A new query, document revision, or mode starts at the first match.
  // The short delay keeps typing responsive.
  useEffect(() => {
    setIdx(0)
    hasJumped.current = false
    clearExactFindTarget()
    if (!query) return
    const timer = window.setTimeout(() => {
      if (!hasJumped.current) jumpRef.current(0)
    }, QUERY_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [query, docRev, editorMode])

  // Local edits can remove earlier matches or shift the active exact range.
  // Clamp derived state and refresh only after this query has already jumped.
  useEffect(() => {
    if (!query || !hasJumped.current) return
    if (total === 0) {
      setIdx(0)
      clearExactFindTarget()
      return
    }
    const next = Math.min(idx, total - 1)
    if (next !== idx) setIdx(next)
    const desired = targetAt(next)
    if (!desired) return
    const current = useStore.getState().pendingScroll
    if (!sameExactTarget(current, desired)) {
      publishTarget(desired, false)
    }
  }, [matches, total, idx, query, doc?.path])

  function close() {
    const pane = rootRef.current?.parentElement
    clearExactFindTarget()
    onClose()
    requestAnimationFrame(() => {
      pane?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus()
    })
  }

  function onInputKey(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === "Enter") {
      event.preventDefault()
      const step = event.shiftKey ? -1 : 1
      jump(hasJumped.current ? displayIdx + step : event.shiftKey ? total - 1 : 0)
    } else if (event.key === "ArrowDown") {
      event.preventDefault()
      jump(hasJumped.current ? displayIdx + 1 : displayIdx)
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      jump(hasJumped.current ? displayIdx - 1 : total - 1)
    } else if (event.key === "Escape") {
      event.preventDefault()
      close()
    }
  }

  if (!doc) return null

  return (
    <div
      ref={rootRef}
      data-find-bar
      className="absolute top-2 right-4 z-10 flex max-w-[calc(100%-2rem)] items-center gap-1 rounded-md border border-border bg-elevated px-2 py-1 text-[12px] shadow-sm"
    >
      <input
        ref={inputRef}
        autoFocus
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onInputKey}
        placeholder="Find in note"
        aria-label="Find in note"
        className="w-40 min-w-0 bg-transparent outline-none rounded-sm text-text placeholder:text-text-subtle focus-visible:ring-1 focus-visible:ring-accent"
      />
      <span role="status" className="text-text-subtle tabular-nums min-w-[3ch] text-right flex-none">
        {query ? (total === 0 ? "0" : `${displayIdx + 1}/${total}`) : ""}
      </span>
      <button
        type="button"
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => jump(displayIdx - 1)}
        disabled={total === 0}
        aria-label="Previous match"
        title="Previous match (⇧↩)"
        className="p-0.5 rounded text-text-subtle hover:text-text hover:bg-surface disabled:opacity-40 disabled:hover:bg-transparent transition-colors flex-none"
      >
        <CaretUp size={12} weight="bold" />
      </button>
      <button
        type="button"
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => jump(hasJumped.current ? displayIdx + 1 : 0)}
        disabled={total === 0}
        aria-label="Next match"
        title="Next match (↩)"
        className="p-0.5 rounded text-text-subtle hover:text-text hover:bg-surface disabled:opacity-40 disabled:hover:bg-transparent transition-colors flex-none"
      >
        <CaretDown size={12} weight="bold" />
      </button>
      <button
        type="button"
        onClick={close}
        aria-label="Close find"
        title="Close (esc)"
        className="p-0.5 rounded text-text-subtle hover:text-text hover:bg-surface transition-colors flex-none"
      >
        <X size={12} weight="bold" />
      </button>
    </div>
  )
}

function clearExactFindTarget() {
  const pending = useStore.getState().pendingScroll
  if (pending?.kind === "find-raw") {
    useStore.getState().setPendingScroll(null)
  }
}

function sameExactTarget(left: PendingScroll | null, right: RawFindTarget): boolean {
  return left?.kind === "find-raw" && left.path === right.path
    && left.from === right.from && left.to === right.to
}
