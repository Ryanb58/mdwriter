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

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute("disabled") && el.offsetParent !== null,
  )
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

    const previouslyFocused = openerRef.current

    // Defer to allow the slide-in transition's first frame to land before
    // moving focus — avoids the first focusable element jumping into view.
    const focusTimer = window.setTimeout(() => {
      // Respect focus a child already claimed (autoFocus attribute).
      if (!autoFocusRef.current || root.contains(document.activeElement)) return
      focusableWithin(root)[0]?.focus()
    }, 0)

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!escapeRef.current) return
        e.preventDefault()
        escapeRef.current()
        return
      }
      if (e.key !== "Tab" || e.defaultPrevented) return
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

    document.addEventListener("keydown", onKeyDown)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener("keydown", onKeyDown)
      // Return focus to whatever triggered the overlay.
      if (previouslyFocused && previouslyFocused.isConnected) previouslyFocused.focus?.()
    }
  }, [active, ref])
}
