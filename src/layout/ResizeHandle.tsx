import { useCallback, useEffect, useRef } from "react"
import type { PanelSide } from "./constants"

const KEY_STEP = 16
const KEY_STEP_LARGE = 64

type Drag = {
  startX: number
  start: number
  sign: 1 | -1
  last: number
  pointerId: number | null
  shell: HTMLElement | null
  target: HTMLElement
  onBlur: () => void
}

/**
 * Drag-to-resize separator.
 *
 * While dragging, only the shell's CSS variables are written (no React state,
 * no localStorage); `setWidth` — which re-renders the layout and persists —
 * runs once when the drag ends. Pointer capture routes the move/up events to
 * the handle itself, and every exit path (pointer up/cancel, lost capture,
 * window blur, unmount) funnels through `endDrag`, so the body cursor /
 * user-select overrides can never leak.
 */
export function ResizeHandle({
  side,
  startWidth,
  setWidth,
  min,
  max,
  onResizeStart,
  onResizeEnd,
}: {
  side: PanelSide
  startWidth: number
  setWidth: (w: number) => void
  min: number
  max: number
  onResizeStart: () => void
  onResizeEnd: () => void
}) {
  const dragRef = useRef<Drag | null>(null)
  // Latest callbacks, so the unmount cleanup / blur listener never call stale ones.
  const live = useRef({ setWidth, onResizeEnd })
  live.current = { setWidth, onResizeEnd }

  const endDrag = useCallback((commit: boolean) => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    document.body.style.userSelect = ""
    document.body.style.cursor = ""
    window.removeEventListener("blur", drag.onBlur)
    if (drag.pointerId !== null && drag.target.hasPointerCapture?.(drag.pointerId)) {
      try {
        drag.target.releasePointerCapture(drag.pointerId)
      } catch {
        // Already released.
      }
    }
    if (commit) live.current.setWidth(drag.last)
    live.current.onResizeEnd()
  }, [])

  // Unmounting mid-drag (panel collapsed, vault closed) must restore the body.
  // It commits the dragged width too: the CSS variables were written directly,
  // so React state has to catch up or the two would disagree.
  useEffect(() => () => endDrag(true), [endDrag])

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || dragRef.current) return
    e.preventDefault()
    const target = e.currentTarget
    const pointerId = typeof e.pointerId === "number" ? e.pointerId : null
    if (pointerId !== null) {
      try {
        target.setPointerCapture?.(pointerId)
      } catch {
        // Synthetic / already-gone pointer: window blur + unmount still clean up.
      }
    }
    const onBlur = () => endDrag(true)
    dragRef.current = {
      startX: e.clientX,
      start: startWidth,
      sign: side === "left" ? 1 : -1,
      last: startWidth,
      pointerId,
      shell: target.closest<HTMLElement>(".layout-shell"),
      target,
      onBlur,
    }
    window.addEventListener("blur", onBlur)
    onResizeStart()
    document.body.style.userSelect = "none"
    document.body.style.cursor = "col-resize"
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag) return
    const next = Math.max(min, Math.min(max, drag.start + drag.sign * (e.clientX - drag.startX)))
    if (next === drag.last) return
    drag.last = next
    const shell = drag.shell
    if (shell) {
      shell.style.setProperty(`--layout-${side}-panel`, `${next}px`)
      shell.style.setProperty(`--layout-${side}-grid`, `${next}px`)
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP
    // Arrow toward the panel's content edge grows it: right for the left
    // panel, left for the right panel.
    const grow = side === "left" ? "ArrowRight" : "ArrowLeft"
    const shrink = side === "left" ? "ArrowLeft" : "ArrowRight"
    let next: number
    if (e.key === grow) next = startWidth + step
    else if (e.key === shrink) next = startWidth - step
    else if (e.key === "Home") next = min
    else if (e.key === "End") next = max
    else return
    e.preventDefault()
    setWidth(Math.max(min, Math.min(max, next)))
  }

  return (
    <div
      className="layout-resize-handle"
      data-side={side}
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${side} panel`}
      aria-valuenow={Math.round(startWidth)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => endDrag(true)}
      onPointerCancel={() => endDrag(true)}
      onLostPointerCapture={() => endDrag(true)}
      onKeyDown={onKeyDown}
    />
  )
}
