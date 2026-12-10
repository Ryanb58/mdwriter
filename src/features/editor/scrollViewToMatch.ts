import { EditorView } from "@codemirror/view"
import { scrollViewToLine } from "./scrollViewToLine"
import { findRanges, type TextMatchOptions } from "./findInText"

/**
 * Walk the CM doc for the `occurrence`-th match of `needle`,
 * scroll it into view (centered), place the caret at its start, and return
 * the match's document range. The range is suitable for `view.coordsAtPos`
 * if the caller wants to draw a transient highlight.
 *
 * When no match exists (doc edited since the search ran), falls back to
 * scrolling `fallbackLine` and returns null.
 */
export function scrollViewToMatch(
  view: EditorView,
  needle: string,
  occurrence: number,
  fallbackLine: number,
  options?: TextMatchOptions,
): { from: number; to: number } | null {
  if (!needle) {
    scrollViewToLine(view, fallbackLine)
    return null
  }
  const target = Math.max(0, Math.floor(occurrence))
  // Same matcher as in-note Find (4.C4): ranges are in original-document
  // UTF-16 offsets even when lower-casing changes a character's length
  // (e.g. "İ" → "i̇"), so the caret/flash never lands shifted.
  const ranges = findRanges(view.state.doc.toString(), needle, options)
  const hit = ranges[target]
  if (hit) {
    jumpTo(view, hit.from)
    return hit
  }
  const lastPos = ranges.length > 0 ? ranges[ranges.length - 1] : null

  if (lastPos) {
    // Fewer matches than expected — settle on the last one rather than
    // dropping the user back at the top.
    jumpTo(view, lastPos.from)
    return lastPos
  }

  scrollViewToLine(view, fallbackLine)
  return null
}

function jumpTo(view: EditorView, pos: number) {
  view.dispatch({
    selection: { anchor: pos, head: pos },
    effects: EditorView.scrollIntoView(pos, { y: "center" }),
  })
  view.focus()
}
