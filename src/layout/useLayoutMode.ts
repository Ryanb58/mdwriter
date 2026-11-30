import { useState, useLayoutEffect, useRef } from "react"
import { modeFromWidth, type LayoutMode } from "./constants"

/**
 * Observes a layout root element and reports the current layout mode based
 * on its rendered width. Observing the root (not window) is important so the
 * shell works correctly inside another resizable container.
 */
export function useLayoutMode() {
  const ref = useRef<HTMLDivElement | null>(null)
  const [mode, setMode] = useState<LayoutMode>(() =>
    typeof window !== "undefined" ? modeFromWidth(window.innerWidth) : "docked-wide",
  )
  // Seed from the window so the first paint isn't a 0-wide shell; the layout
  // effect below replaces it with the real root width before the browser paints.
  const [width, setWidth] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 0))

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    const apply = (w: number) => {
      setWidth(w)
      setMode((prev) => {
        const next = modeFromWidth(w)
        return prev === next ? prev : next
      })
    }

    // jsdom / a not-yet-laid-out element reports 0; keep the window seed then.
    if (el.clientWidth > 0) apply(el.clientWidth)

    const observer = new ResizeObserver(([entry]) => {
      apply(entry.contentRect.width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return { mode, width, ref }
}
