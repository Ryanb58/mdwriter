import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

export type ContextAction = {
  label: string
  onClick: () => void
  icon?: React.ReactNode
  shortcut?: string
  danger?: boolean
}

export type ContextActionGroup = ContextAction[]

export function TreeContextMenu({
  x, y, groups, onClose,
}: {
  x: number
  y: number
  groups: ContextActionGroup[]
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: y, left: x })

  // Dismiss on outside click + Escape
  useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("mousedown", onMouseDown)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onMouseDown)
      document.removeEventListener("keydown", onKey)
    }
  }, [onClose])

  // Position from the *current* x/y every time (so reopening at a new spot
  // moves the menu), flipping when it would overflow the viewport.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const margin = 8
    let top = y
    let left = x
    if (left + rect.width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - rect.width - margin)
    }
    if (top + rect.height > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - rect.height - margin)
    }
    setPos((prev) => (prev.top === top && prev.left === left ? prev : { top, left }))
  }, [x, y])

  // Focus management: move focus into the menu on open, give it back to the
  // opener on close (unless the action already moved focus somewhere real,
  // e.g. an inline rename input).
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const menu = ref.current
    menu?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    return () => {
      const active = document.activeElement
      const focusLost = !active || active === document.body || (menu?.contains(active) ?? false)
      if (focusLost && opener?.isConnected) opener.focus()
    }
  }, [])

  function onMenuKeyDown(e: React.KeyboardEvent) {
    const items = Array.from(
      ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    )
    if (items.length === 0) return
    const i = items.indexOf(document.activeElement as HTMLElement)
    let next: number | null = null
    if (e.key === "ArrowDown") next = (i + 1) % items.length
    else if (e.key === "ArrowUp") next = (i - 1 + items.length) % items.length
    else if (e.key === "Home") next = 0
    else if (e.key === "End") next = items.length - 1
    else if (e.key === "Tab") { e.preventDefault(); onClose(); return }
    if (next === null) return
    e.preventDefault()
    items[next].focus()
  }

  return createPortal(
    <div
      ref={ref}
      role="menu"
      onKeyDown={onMenuKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 min-w-[200px] rounded-lg border border-border-strong bg-elevated py-1 text-[13px] select-none"
      style={{
        top: pos.top,
        left: pos.left,
        boxShadow: "0 12px 32px -8px oklch(0 0 0 / 0.55), 0 2px 4px oklch(0 0 0 / 0.3)",
      }}
    >
      {groups.map((group, gi) => (
        <div key={gi}>
          {gi > 0 && <div className="my-1 border-t border-border" aria-hidden="true" />}
          {group.map((a) => (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              onClick={() => { a.onClick(); onClose() }}
              className={[
                "group/item w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md mx-1 transition-colors",
                "outline-none focus-visible:bg-accent-soft",
                a.danger
                  ? "text-danger hover:bg-danger/15"
                  : "text-text-muted hover:bg-accent hover:text-accent-fg",
              ].join(" ")}
              style={{ width: "calc(100% - 8px)" }}
            >
              <span className="w-4 flex-none flex items-center justify-center text-text-subtle group-hover/item:text-current">
                {a.icon}
              </span>
              <span className="flex-1 text-left truncate">{a.label}</span>
              {a.shortcut && (
                <kbd className="font-mono text-[11px] text-text-subtle group-hover/item:text-current opacity-80">
                  {a.shortcut}
                </kbd>
              )}
            </button>
          ))}
        </div>
      ))}
    </div>,
    document.body,
  )
}
