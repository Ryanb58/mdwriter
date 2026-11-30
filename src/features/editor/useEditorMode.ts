import { useCallback, useEffect } from "react"
import { useStore, type EditorMode } from "../../lib/store"
import { notifyBlockViewBlocked } from "./MarkdownCompatibilityBanner"

export function useEditorMode() {
  const mode = useStore((s) => s.editorMode)
  const requestEditorMode = useStore((s) => s.requestEditorMode)

  // Pure view switch. The block editor binds to `getBody(doc.text)`
  // (body only); the raw editor binds to `doc.text` (full file). Both
  // are views over the same canonical buffer — toggling is just a
  // renderer swap, no parse/serialize round-trip.
  const requestMode = useCallback((nextMode: EditorMode) => {
    const doc = useStore.getState().openDoc
    if (!doc) return "changed" as const
    return requestEditorMode(nextMode)
  }, [requestEditorMode])

  const toggle = useCallback(() => {
    const state = useStore.getState()
    if (!state.openDoc) return "changed" as const
    const next = state.editorMode === "block" ? "raw" : "block"
    const result = requestEditorMode(next)
    if (next === "block" && result === "blocked") notifyBlockViewBlocked()
    return result
  }, [requestEditorMode])

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!isModeToggleShortcut(e, isMacPlatform())) return
      e.preventDefault()
      toggle()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [toggle])

  return { mode, requestMode, toggle }
}

/** macOS (and iPadOS) use ⌘ as the primary modifier; everyone else Ctrl. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "")
}

/**
 * ⌘E on macOS / Ctrl+E elsewhere, with no other modifier (4.S1). On macOS
 * Ctrl+E is the Emacs "end of line" binding every text field honours, so
 * it must pass through. Ignored when another handler already claimed the
 * event, and while a modal dialog is open (the toggle would swap the
 * editor behind it).
 */
export function isModeToggleShortcut(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented">,
  mac: boolean,
): boolean {
  if (e.defaultPrevented) return false
  if (e.key.toLowerCase() !== "e") return false
  if (e.shiftKey || e.altKey) return false
  const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  if (!primary) return false
  if (typeof document !== "undefined" && document.querySelector("[aria-modal='true']")) return false
  return true
}
