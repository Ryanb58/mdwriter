import { useEffect, useRef, useState } from "react"
import { Warning } from "@phosphor-icons/react"
import { useStore } from "../../lib/store"
import { showToast } from "../../lib/toast"
import type { DocumentRisk } from "../../lib/documentAnalysis"

/** Module-level so the "no document" case is referentially stable (1B5). */
const NO_RISKS: readonly DocumentRisk[] = []

/** How long the banner stays emphasized after a refused Block-view switch. */
export const BLOCKED_NUDGE_MS = 2500

const blockedListeners = new Set<() => void>()

/**
 * Tell the user a switch to Block view was refused (5.3-j). Call it when
 * `requestEditorMode("block")` / `requestMode("block")` returns `"blocked"`:
 *
 *   if (requestMode("block") === "blocked") notifyBlockViewBlocked()
 *
 * A mounted banner reacts by emphasizing itself and focusing its override
 * button; with no banner on screen it falls back to a toast so the click is
 * never silently ignored. No store coupling — a plain module-level pub/sub,
 * like `lib/toast`.
 */
export function notifyBlockViewBlocked(): void {
  if (blockedListeners.size === 0) {
    showToast(
      "Block view is off for this note to protect its Markdown. Use “Edit in block mode anyway” to switch.",
    )
    return
  }
  for (const listener of blockedListeners) listener()
}

export function MarkdownCompatibilityBanner() {
  // The store keeps `markdownRisks`' identity while the risk set is unchanged,
  // so this re-renders only when the risks actually change, not per keystroke.
  const risks = useStore((state) => state.openDoc?.markdownRisks ?? NO_RISKS)
  const editorMode = useStore((state) => state.editorMode)
  const override = useStore((state) => state.overrideBlockModeForCurrentDoc)
  const [nudged, setNudged] = useState(0)
  const overrideButton = useRef<HTMLButtonElement>(null)

  const visible = risks.length > 0
  useEffect(() => {
    if (!visible) return
    const listener = () => setNudged((n) => n + 1)
    blockedListeners.add(listener)
    return () => {
      blockedListeners.delete(listener)
    }
  }, [visible])

  useEffect(() => {
    if (nudged === 0) return
    overrideButton.current?.focus()
    const timer = setTimeout(() => setNudged(0), BLOCKED_NUDGE_MS)
    return () => clearTimeout(timer)
  }, [nudged])

  if (!visible) return null

  const detected = `Detected ${risks.map((risk) => risk.label).join(", ")}.`
  const emphasized = nudged > 0 && editorMode === "raw"

  return (
    <div
      role="status"
      data-nudged={emphasized ? "true" : undefined}
      className={[
        "flex items-start justify-between gap-4 border-b border-border px-5 py-2.5 text-text transition-colors",
        emphasized ? "bg-warning/25 ring-2 ring-inset ring-warning" : "bg-warning/10",
      ].join(" ")}
    >
      <div className="flex min-w-0 items-start gap-2">
        <Warning size={15} className="mt-0.5 flex-none text-warning" />
        <div className="min-w-0 text-[12px] leading-relaxed">
          {editorMode === "raw" ? (
            <>
              <div className="font-medium">Raw mode protects this note&apos;s Markdown.</div>
              <div className="text-text-subtle">{detected}</div>
              {emphasized && (
                <div className="font-medium text-text">
                  Block view is off for this note. Use “Edit in block mode anyway” to switch.
                </div>
              )}
            </>
          ) : (
            // After an override the note is in Block view — say so, rather
            // than claiming raw mode is protecting it.
            <>
              <div className="font-medium">
                Editing in block mode. Saving may rewrite some of this note&apos;s Markdown.
              </div>
              <div className="text-text-subtle">
                {detected} Switch to raw (<span className="font-mono">⌘E</span>) to keep the source exactly as written.
              </div>
            </>
          )}
        </div>
      </div>
      {editorMode === "raw" && (
        <button
          ref={overrideButton}
          type="button"
          onClick={override}
          className="flex-none rounded border border-border-strong bg-surface px-2.5 py-1 text-[12px] font-medium text-text hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Edit in block mode anyway
        </button>
      )}
    </div>
  )
}
