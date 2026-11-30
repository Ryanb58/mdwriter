import { create } from "zustand"

/**
 * Session-only in-note Find state shared by FindBar and the editors.
 *
 * `open` lets BlockEditor publish its rendered-text index only while Find is
 * visible (1B6). `lastTarget` records whether the most recent exact Find
 * target came from explicit navigation (scroll) or from a geometry refresh
 * after a document edit (no scroll, 4.C3). It lives here rather than on
 * `PendingScroll` so the store's target shape stays unchanged.
 */
type FindState = {
  open: boolean
  lastTarget: { requestId: number; scroll: boolean } | null
  setOpen(open: boolean): void
}

export const useFindState = create<FindState>((set) => ({
  open: false,
  lastTarget: null,
  setOpen: (open) => set((state) => (state.open === open ? state : { open })),
}))

/** Record the scroll intent of an exact Find target before publishing it. */
export function markFindTarget(requestId: number, scroll: boolean): void {
  useFindState.setState({ lastTarget: { requestId, scroll } })
}

/**
 * Whether an exact Find target should scroll its match into view. Targets
 * not produced through `markFindTarget` (or a missing request id, as from
 * the raw highlighter) fall back to the latest recorded intent, defaulting
 * to scrolling so unknown callers keep the old behavior.
 */
export function findTargetShouldScroll(requestId?: number): boolean {
  const last = useFindState.getState().lastTarget
  if (!last) return true
  if (requestId === undefined || requestId === last.requestId) return last.scroll
  return true
}

export function isFindOpen(): boolean {
  return useFindState.getState().open
}
