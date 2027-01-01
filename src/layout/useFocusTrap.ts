import { useEffect, useRef, type RefObject } from "react"

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])',
].join(",")

function isTabbable(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled")) return false
  // Negative tabindex removes an element from the Tab order even when the
  // selector matched it by tag (`button`, `input`, contenteditable, ...).
  const tabindex = el.getAttribute("tabindex")
  if (tabindex !== null && tabindex.trim() !== "" && Number(tabindex) < 0) return false
  // Inert subtrees (e.g. a SidePanel's rail while its drawer is open) can't
  // take focus; treating them as the first/last stop breaks the wrap.
  if (el.closest("[inert]")) return false
  return el.offsetParent !== null
}

export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isTabbable)
}

type TrapEntry = {
  root: HTMLElement
  escapeRef: RefObject<(() => void) | undefined>
  /** Where focus returns when this trap deactivates. */
  opener: HTMLElement | null
}

/**
 * Active traps, bottom → top. Only the topmost trap handles Tab and Escape:
 * a modal opened over an overlay drawer owns the keyboard until it closes,
 * and one Escape closes one layer.
 */
const stack: TrapEntry[] = []

/** Workspace shortcuts can run over a responsive drawer, but shouldn't
 * change the document or open a second dialog behind a modal. */
export function hasBlockingDialog(owner?: HTMLElement | null): boolean {
  const modals = document.querySelectorAll('[aria-modal="true"]:not(.layout-panel)')
  return Array.from(modals).some((modal) => modal !== owner)
}

function topTrap(): TrapEntry | undefined {
  return stack[stack.length - 1]
}

function onDocumentKeyDown(e: KeyboardEvent) {
  if (e.isComposing) return
  // Drop layers whose root left the DOM without unmounting the hook, so a
  // stale entry can never swallow Tab/Escape for the live layers.
  for (let i = stack.length - 1; i >= 0; i--) {
    if (!stack[i].root.isConnected) stack.splice(i, 1)
  }
  if (stack.length === 0) document.removeEventListener("keydown", onDocumentKeyDown)
  const top = topTrap()
  if (!top) return
  if (e.key === "Escape") {
    // Something inside the layer already handled this Escape (a property
    // edit, slash/wikilink popover, FindBar, context menu): it closed that
    // inner thing, not the whole layer.
    if (e.defaultPrevented) return
    // A top layer without onEscape (e.g. it handles Escape itself, or must
    // not be dismissed by it) still shields the layers beneath it.
    const onEscape = top.escapeRef.current
    if (!onEscape) return
    e.preventDefault()
    onEscape()
    return
  }
  if (e.key !== "Tab" || e.defaultPrevented) return
  const root = top.root
  const focusables = focusableWithin(root)
  if (focusables.length === 0) {
    e.preventDefault()
    return
  }
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  const current = document.activeElement as HTMLElement | null
  const outside = !current || !root.contains(current)
  if (outside || focusables.length === 1) {
    e.preventDefault()
    ;(e.shiftKey ? last : first).focus()
  } else if (e.shiftKey && current === first) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && current === last) {
    e.preventDefault()
    first.focus()
  }
}

function pushTrap(entry: TrapEntry) {
  // A trap nested inside the new one's root (it activated in the same commit:
  // child effects run first) belongs above it.
  const nestedAt = stack.findIndex((t) => entry.root !== t.root && entry.root.contains(t.root))
  if (nestedAt === -1) stack.push(entry)
  else stack.splice(nestedAt, 0, entry)
  if (stack.length === 1) document.addEventListener("keydown", onDocumentKeyDown)
}

function popTrap(entry: TrapEntry) {
  const i = stack.indexOf(entry)
  if (i === -1) return
  const wasTop = i === stack.length - 1
  stack.splice(i, 1)
  if (stack.length === 0) document.removeEventListener("keydown", onDocumentKeyDown)

  if (!wasTop) {
    // A lower layer went away underneath the top one: don't touch focus. If
    // the layer above was opened from inside it, hand over our opener so the
    // chain still unwinds somewhere sensible.
    const above = stack[i]
    if (above && (!above.opener || entry.root.contains(above.opener))) above.opener = entry.opener
    return
  }

  const opener = entry.opener
  if (opener && opener.isConnected && !opener.closest("[inert]")) {
    opener.focus?.()
    if (document.activeElement === opener) return
  }
  // Opener is gone: keep focus within the layer that is now on top rather
  // than letting it fall to <body> behind a still-open modal.
  const next = topTrap()
  if (next && !next.root.contains(document.activeElement)) focusableWithin(next.root)[0]?.focus()
}

/**
 * Traps Tab focus inside `ref` while `active` is true.
 *
 * When activated, focus moves to the first focusable element (unless
 * `autoFocus` is false — for hosts whose children manage initial focus). On
 * deactivation, focus returns to whichever element had focus before
 * activation. Escape calls `onEscape` (callers wire this up to close the
 * overlay).
 *
 * Traps stack: only the most recently activated trap handles Tab/Escape, so a
 * dialog over an overlay drawer keeps focus and Escape closes one layer at a
 * time. A trap that deactivates while another is above it leaves focus alone.
 *
 * `onEscape` is kept in a ref so an unstable callback identity never re-runs
 * the effect: a host re-render must not steal or restore focus.
 */
export function useFocusTrap(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  onEscape?: () => void,
  options?: { autoFocus?: boolean },
) {
  const escapeRef = useRef(onEscape)
  escapeRef.current = onEscape
  const autoFocus = options?.autoFocus ?? true
  const autoFocusRef = useRef(autoFocus)
  autoFocusRef.current = autoFocus

  // Capture the opener during the render that activates the trap: children
  // with `autoFocus` take focus at commit, before any effect runs, so reading
  // activeElement inside the effect would record the dialog's own button.
  const openerRef = useRef<HTMLElement | null>(null)
  const wasActive = useRef(false)
  if (active && !wasActive.current) {
    openerRef.current = (typeof document !== "undefined" ? document.activeElement : null) as HTMLElement | null
  }
  wasActive.current = active

  useEffect(() => {
    if (!active) return
    const root = ref.current
    if (!root) return

    const entry: TrapEntry = { root, escapeRef, opener: openerRef.current }
    pushTrap(entry)

    // Defer to allow the slide-in transition's first frame to land before
    // moving focus — avoids the first focusable element jumping into view.
    const focusTimer = window.setTimeout(() => {
      // Respect focus a child already claimed (autoFocus attribute), and
      // never pull focus out of a layer stacked above this one.
      if (!autoFocusRef.current || topTrap() !== entry || root.contains(document.activeElement)) return
      focusableWithin(root)[0]?.focus()
    }, 0)

    return () => {
      window.clearTimeout(focusTimer)
      popTrap(entry)
    }
  }, [active, ref])
}
