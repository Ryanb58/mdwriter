import { useCallback, useEffect, useRef } from "react"
import { useDndStore } from "./dndStore"

const EDGE_PX = 36 // size of the auto-scroll zone at each edge
const MAX_SPEED = 14 // pixels per animation frame at the very edge

/**
 * Autoscroll the tree's scroll container when the cursor enters the
 * top/bottom edge zone during a drag. The scroll rate ramps from 0 at
 * the inner boundary of the zone to MAX_SPEED at the outer edge.
 *
 * Returns a ref to attach to the scrollable element plus an
 * `onDragOver` handler that *must* be attached as `onDragOverCapture`
 * so the per-row handlers (which call `stopPropagation` to keep the
 * drop-target highlight scoped) can't block this from firing, and an
 * `onDragLeave` for the same element.
 *
 * The rAF loop stops when: the drag ends in the store, the pointer leaves the
 * container, the drag leaves the window (an external drag never fires
 * `dragend` on us), or the component unmounts.
 */
export function useDragScroll() {
  const ref = useRef<HTMLDivElement | null>(null)
  const rafRef = useRef<number | null>(null)
  const speedRef = useRef(0)
  const active = useDndStore((s) => s.active)

  const stop = useCallback(() => {
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    speedRef.current = 0
  }, [])

  // When a drag ends (drop or dragend → end()), stop scrolling.
  useEffect(() => {
    if (!active) stop()
  }, [active, stop])

  // Unmount safety net.
  useEffect(() => stop, [stop])

  // A drag that leaves the window (relatedTarget === null) or ends/drops
  // anywhere stops the loop, even when no event reaches the container.
  useEffect(() => {
    if (!active) return
    function onWindowDragLeave(e: DragEvent) {
      if (e.relatedTarget === null) stop()
    }
    window.addEventListener("dragleave", onWindowDragLeave)
    window.addEventListener("dragend", stop)
    window.addEventListener("drop", stop)
    return () => {
      window.removeEventListener("dragleave", onWindowDragLeave)
      window.removeEventListener("dragend", stop)
      window.removeEventListener("drop", stop)
    }
  }, [active, stop])

  function tick() {
    const el = ref.current
    if (!el || speedRef.current === 0) {
      rafRef.current = null
      return
    }
    el.scrollTop += speedRef.current
    rafRef.current = requestAnimationFrame(tick)
  }

  function onDragOver(e: React.DragEvent) {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const y = e.clientY

    let speed = 0
    if (y < rect.top + EDGE_PX) {
      const dist = Math.max(0, y - rect.top)
      const t = 1 - dist / EDGE_PX
      speed = -Math.ceil(t * MAX_SPEED)
    } else if (y > rect.bottom - EDGE_PX) {
      const dist = Math.max(0, rect.bottom - y)
      const t = 1 - dist / EDGE_PX
      speed = Math.ceil(t * MAX_SPEED)
    }
    speedRef.current = speed
    if (speed !== 0 && rafRef.current == null) {
      rafRef.current = requestAnimationFrame(tick)
    }
  }

  function onDragLeave(e: React.DragEvent) {
    const el = ref.current
    const next = e.relatedTarget
    // Moving between children of the container is not leaving it.
    if (el && next instanceof Node && el.contains(next)) return
    stop()
  }

  return { ref, onDragOver, onDragLeave }
}
