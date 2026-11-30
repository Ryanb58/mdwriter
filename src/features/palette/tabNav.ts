import type { KeyboardEvent } from "react"

/**
 * cmdk only knows ArrowUp/ArrowDown. Re-dispatch Tab / Shift+Tab as those so
 * the palette lists navigate the same way in every mode.
 *
 * Dispatched on `currentTarget` (the root `<Command>` div) where cmdk's native
 * listener lives.
 */
export function handleTabAsArrow(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "Tab") return
  e.preventDefault()
  const key = e.shiftKey ? "ArrowUp" : "ArrowDown"
  e.currentTarget.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }))
}
