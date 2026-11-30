import { StateEffect, StateField } from "@codemirror/state"
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view"
import { findTargetShouldScroll } from "./findState"

export type RawFindRange = { from: number; to: number }

/**
 * `scroll` overrides the recorded Find intent. When omitted, the intent the
 * FindBar recorded for the latest published target decides: explicit
 * navigation scrolls, a refresh after a document edit does not.
 */
export type RawFindHighlightRequest = RawFindRange & { scroll?: boolean }

/** A null payload clears the active in-note Find decoration. */
export const setRawFindHighlight = StateEffect.define<RawFindRange | null>()

export const rawFindHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(highlights, transaction) {
    let next = highlights.map(transaction.changes)
    for (const effect of transaction.effects) {
      if (!effect.is(setRawFindHighlight)) continue
      const range = effect.value
      next = isValidRange(range, transaction.newDoc.length)
        ? Decoration.set([
            Decoration.mark({ class: "cm-find-match-exact" }).range(range.from, range.to),
          ])
        : Decoration.none
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field),
})

export const rawFindHighlightTheme = EditorView.baseTheme({
  ".cm-find-match-exact": {
    backgroundColor: "var(--color-accent-soft)",
    boxShadow: "inset 0 -2px 0 var(--color-accent)",
    borderRadius: "2px",
  },
})

/**
 * Apply one exact source range without touching CodeMirror's selection or
 * focus. The browser scroll effect is part of the same transaction.
 */
export function applyRawFindHighlight(
  view: EditorView,
  range: RawFindHighlightRequest | null,
): void {
  const valid = isValidRange(range, view.state.doc.length) ? range : null
  if (!valid) {
    view.dispatch({ effects: setRawFindHighlight.of(null) })
    return
  }
  const highlight = setRawFindHighlight.of({ from: valid.from, to: valid.to })
  const scroll = valid.scroll ?? findTargetShouldScroll()
  view.dispatch({
    effects: scroll
      ? [highlight, EditorView.scrollIntoView(valid.from, { y: "center" })]
      : [highlight],
  })
}

function isValidRange(
  range: RawFindRange | null,
  documentLength: number,
): range is RawFindRange {
  return Boolean(
    range &&
    Number.isInteger(range.from) &&
    Number.isInteger(range.to) &&
    range.from >= 0 &&
    range.to > range.from &&
    range.to <= documentLength,
  )
}
