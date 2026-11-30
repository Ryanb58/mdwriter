// Overlay sized to the target's bounding rect. Inline styles on the target
// itself are invisible in BlockNote's tree (descendants paint over the
// parent), so we draw a sibling overlay instead of touching editor DOM.
//
// The overlay lives inside the target's nearest positioned scroll container
// (the CodeMirror scroller / the BlockNote host), in that container's content
// coordinates, so it scrolls with the text it marks instead of floating at a
// fixed viewport spot while the user scrolls (5.3-h). Only when there is no
// such container does it fall back to <body>. Colors + animation come from
// `.search-flash-overlay` in App.css — light/dark variants are CSS-driven.
const FLASH_DURATION_MS = 1500

/** Briefly highlight `el` with a fading blue overlay. */
export function flashHighlight(el: HTMLElement | null | undefined) {
  if (!el) return
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return

  const overlay = document.createElement("div")
  overlay.className = "search-flash-overlay"
  const host = scrollHostFor(el)
  if (host) {
    const hostRect = host.getBoundingClientRect()
    const left = rect.left - hostRect.left - host.clientLeft + host.scrollLeft
    const top = rect.top - hostRect.top - host.clientTop + host.scrollTop
    overlay.style.left = `${left - 2}px`
    overlay.style.top = `${top - 2}px`
    host.appendChild(overlay)
  } else {
    overlay.style.left = `${rect.left + window.scrollX - 2}px`
    overlay.style.top = `${rect.top + window.scrollY - 2}px`
    document.body.appendChild(overlay)
  }
  overlay.style.width = `${rect.width + 4}px`
  overlay.style.height = `${rect.height + 4}px`

  const cleanup = () => overlay.remove()
  overlay.addEventListener("animationend", cleanup, { once: true })
  // Belt-and-suspenders: if `animationend` doesn't fire (interrupted, etc.)
  // remove the overlay anyway after the animation window.
  window.setTimeout(cleanup, FLASH_DURATION_MS + 200)
}

/**
 * Nearest ancestor that scrolls (overflow auto/scroll on either axis) and is
 * a containing block for an absolutely positioned child. A static scroller
 * would place the overlay relative to some outer element, so it doesn't
 * qualify and the search continues outward.
 */
function scrollHostFor(el: HTMLElement): HTMLElement | null {
  for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    const style = getComputedStyle(n)
    const scrolls = /(auto|scroll)/.test(`${style.overflowY} ${style.overflowX} ${style.overflow}`)
    if (scrolls && style.position !== "static") return n
  }
  return null
}
