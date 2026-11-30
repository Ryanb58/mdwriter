import { useState, useEffect, useCallback, useRef } from "react"
import {
  familyForMode,
  isOverlayMode,
  type LayoutMode,
  type PanelFamily,
  type PanelSide,
  type PanelState,
} from "./constants"
import { LAYOUT_PANELS_KEY, loadLayoutEntry, saveLayoutEntry } from "./panelStorage"

type FamilyState = { left: PanelState; right: PanelState }
type PersistedState = { docked: FamilyState; overlay: FamilyState }

// Per-window: window B collapsing its sidebar must not collapse window A's.
const STORAGE_KEY = LAYOUT_PANELS_KEY

const DEFAULTS: PersistedState = {
  docked: { left: "open", right: "open" },
  overlay: { left: "closed", right: "closed" },
}

const FOCUS_HIDDEN: PersistedState = {
  docked: { left: "rail", right: "rail" },
  overlay: { left: "closed", right: "closed" },
}

function isValidDocked(s: unknown): s is "open" | "rail" {
  return s === "open" || s === "rail"
}
function isValidOverlay(s: unknown): s is "open" | "closed" {
  return s === "open" || s === "closed"
}

function loadState(): PersistedState {
  const p = loadLayoutEntry(STORAGE_KEY) as
    | { docked?: Partial<FamilyState>; overlay?: Partial<FamilyState> }
    | null
  if (!p) return DEFAULTS
  return {
    docked: {
      left: isValidDocked(p?.docked?.left) ? p.docked.left : DEFAULTS.docked.left,
      right: isValidDocked(p?.docked?.right) ? p.docked.right : DEFAULTS.docked.right,
    },
    overlay: {
      left: isValidOverlay(p?.overlay?.left) ? p.overlay.left : DEFAULTS.overlay.left,
      right: isValidOverlay(p?.overlay?.right) ? p.overlay.right : DEFAULTS.overlay.right,
    },
  }
}

function saveState(state: PersistedState) {
  saveLayoutEntry(STORAGE_KEY, state)
}

/**
 * Apply per-mode constraints to derive what each panel should actually
 * display, given a persisted state. The "most-recently-expanded wins" rule
 * decides which panel keeps its full-width state when both can't coexist.
 */
function derive(
  family: PanelFamily,
  mode: LayoutMode,
  persisted: PersistedState,
  lastExpanded: PanelSide | null,
): FamilyState {
  let { left, right } = persisted[family]

  // docked-tight: only one panel may be "open" at a time (the other rails).
  if (mode === "docked-tight" && left === "open" && right === "open") {
    if (lastExpanded === "right") left = "rail"
    else right = "rail"
  }

  // overlay/sheet: only one drawer may be open at a time (the other closes).
  if (isOverlayMode(mode) && left === "open" && right === "open") {
    if (lastExpanded === "right") left = "closed"
    else right = "closed"
  }

  return { left, right }
}

/** Map a state onto the vocabulary of a layout family: docked has no "closed"
 * (it is "rail"); overlay has no "rail" (it is "closed"). */
function normalizeFor(family: PanelFamily, state: PanelState): PanelState {
  if (state === "open") return state
  return family === "docked" ? "rail" : "closed"
}

export function usePanelStates(mode: LayoutMode, onExplicitOpen?: (side: PanelSide) => void) {
  const openCb = useRef(onExplicitOpen)
  openCb.current = onExplicitOpen
  const [persisted, setPersisted] = useState<PersistedState>(loadState)
  const [lastExpanded, setLastExpanded] = useState<PanelSide | null>(null)
  // Focus mode's pre-focus snapshot of BOTH families. Kept per family so a
  // breakpoint change while focused can never restore one family's states
  // into the other (overlay "open/closed" into the docked layout).
  const focusSnapshot = useRef<PersistedState | null>(null)

  // Skip the mount-time write (and StrictMode's replay): only persist changes.
  const lastSaved = useRef(persisted)
  useEffect(() => {
    if (lastSaved.current === persisted) return
    lastSaved.current = persisted
    saveState(persisted)
  }, [persisted])

  const family = familyForMode(mode)
  const derived = derive(family, mode, persisted, lastExpanded)

  const setPanelState = useCallback(
    (side: PanelSide, state: PanelState) => {
      if (state === "open") {
        setLastExpanded(side)
        openCb.current?.(side)
        // Explicitly opening a panel ends focus mode without restoring the
        // current family (that would override the user's choice); the other
        // family gets its pre-focus states back.
        const snap = focusSnapshot.current
        if (snap) {
          focusSnapshot.current = null
          const f = familyForMode(mode)
          setPersisted((p) => ({ ...snap, [f]: p[f] }))
        }
      }
      setPersisted((p) => {
        const f = familyForMode(mode)
        const other: PanelSide = side === "left" ? "right" : "left"
        const next = { ...p[f], [side]: normalizeFor(f, state) }
        // In overlay modes, opening one drawer auto-closes the other so the
        // persisted state stays consistent across reloads.
        if (state === "open" && isOverlayMode(mode) && next[other] === "open") {
          next[other] = "closed"
        }
        return { ...p, [f]: next }
      })
    },
    [mode],
  )

  const togglePanel = useCallback(
    (side: PanelSide) => {
      const current = side === "left" ? derived.left : derived.right
      if (isOverlayMode(mode)) {
        setPanelState(side, current === "open" ? "closed" : "open")
      } else {
        setPanelState(side, current === "open" ? "rail" : "open")
      }
    },
    [derived.left, derived.right, mode, setPanelState],
  )

  /** Focus mode on: stash both families and hide every panel in both, so a
   * breakpoint change while focused stays hidden too. Idempotent. */
  const enterFocus = useCallback(() => {
    setPersisted((p) => {
      if (!focusSnapshot.current) focusSnapshot.current = p
      return FOCUS_HIDDEN
    })
  }, [])

  /** Focus mode off: restore each family to exactly its pre-focus states. */
  const exitFocus = useCallback(() => {
    const snap = focusSnapshot.current
    focusSnapshot.current = null
    if (snap) setPersisted(snap)
  }, [])

  return {
    leftState: derived.left,
    rightState: derived.right,
    setPanelState,
    togglePanel,
    enterFocus,
    exitFocus,
  }
}
