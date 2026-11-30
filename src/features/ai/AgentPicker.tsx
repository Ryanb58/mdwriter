import { useStore } from "../../lib/store"
import { CaretUpDown, Robot, CircleNotch } from "@phosphor-icons/react"
import { useEffect, useId, useRef, useState } from "react"

type Props = {
  /** Where the menu opens relative to the trigger. Default below. */
  placement?: "above" | "below"
  /** Visual variant — `panel` is roomy, `compact` is for the status bar. */
  variant?: "panel" | "compact"
}

export function AgentPicker({ placement = "below", variant = "panel" }: Props = {}) {
  const aiAgent = useStore((s) => s.aiAgent)
  const setAiAgent = useStore((s) => s.setAiAgent)
  const available = useStore((s) => s.aiAvailable)
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(-1)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  useEffect(() => {
    if (!open) return
    function onClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [open])

  const isEnabled = (i: number) => {
    const row = available[i]
    return !!row && row.available && row.implemented
  }

  // On open: highlight the current agent (or the first enabled row) and move
  // focus into the listbox so arrow keys / Escape work immediately.
  useEffect(() => {
    if (!open) return
    const cur = available.findIndex((r) => r.id === aiAgent)
    setHighlight(cur >= 0 ? cur : available.findIndex((r) => r.available && r.implemented))
    listRef.current?.focus()
    // Only on open — re-detection while open shouldn't yank the highlight.
  }, [open])

  function close(refocus: boolean) {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }

  function choose(i: number) {
    if (!isEnabled(i)) return
    setAiAgent(available[i].id)
    close(true)
  }

  /** Next enabled index from `from` in direction `dir`, wrapping. */
  function step(from: number, dir: 1 | -1): number {
    const n = available.length
    for (let k = 1; k <= n; k++) {
      const i = (((from + dir * k) % n) + n) % n
      if (isEnabled(i)) return i
    }
    return from
  }

  function onListKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const n = available.length
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault()
        e.stopPropagation()
        if (n) setHighlight((h) => step(h < 0 ? -1 : h, 1))
        return
      case "ArrowUp":
        e.preventDefault()
        e.stopPropagation()
        if (n) setHighlight((h) => step(h < 0 ? 0 : h, -1))
        return
      case "Home":
        e.preventDefault()
        e.stopPropagation()
        if (n) setHighlight(step(-1, 1))
        return
      case "End":
        e.preventDefault()
        e.stopPropagation()
        if (n) setHighlight(step(0, -1))
        return
      case "Enter":
      case " ":
        e.preventDefault()
        e.stopPropagation()
        if (highlight >= 0) choose(highlight)
        return
      case "Escape":
        e.preventDefault()
        e.stopPropagation()
        close(true)
        return
      case "Tab":
        close(false)
        return
      case "Delete":
      case "Backspace":
        // No meaning in the picker; keep it from reaching the tree's
        // document-level Delete/Backspace → trash shortcut (RTC-1).
        e.preventDefault()
        e.stopPropagation()
        return
    }
  }

  const current = available.find((r) => r.id === aiAgent)
  const label = current?.label ?? "Claude Code"
  const menuClass = placement === "above"
    ? "right-0 bottom-[calc(100%+4px)]"
    : "left-0 top-[calc(100%+4px)]"

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault()
            setOpen(true)
          }
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        className={[
          variant === "compact"
            ? "flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] transition-colors"
            : "flex items-center gap-1.5 px-2 py-1 rounded text-[12px] transition-colors",
          open ? "bg-elevated text-text" : "text-text-muted hover:text-text hover:bg-elevated",
        ].join(" ")}
        title={`AI agent: ${label}`}
      >
        <Robot size={variant === "compact" ? 11 : 12} weight="bold" className="text-text-subtle" />
        <span className="font-medium">{label}</span>
        <CaretUpDown size={variant === "compact" ? 9 : 10} className="text-text-subtle" />
      </button>
      {open && (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Agent"
          tabIndex={0}
          aria-activedescendant={highlight >= 0 && available[highlight] ? `${listId}-opt-${highlight}` : undefined}
          aria-busy={available.length === 0 || undefined}
          onKeyDown={onListKeyDown}
          className={`absolute ${menuClass} w-[280px] rounded-lg bg-elevated border border-border-strong overflow-hidden z-[100] outline-none`}
          style={{ boxShadow: "0 12px 32px -8px oklch(0 0 0 / 0.55), 0 2px 4px oklch(0 0 0 / 0.3)" }}
        >
          <div aria-hidden="true" className="text-[10px] uppercase tracking-[0.14em] text-text-subtle px-3 pt-2 pb-1">Agent</div>
          {available.map((row, i) => {
            const disabled = !row.available || !row.implemented
            const status = !row.implemented
              ? "Coming soon"
              : !row.available
                ? "Not installed"
                : null
            const highlighted = i === highlight
            return (
              <div
                key={row.id}
                id={`${listId}-opt-${i}`}
                role="option"
                aria-selected={highlighted}
                aria-current={row.id === aiAgent ? "true" : undefined}
                aria-disabled={disabled || undefined}
                onClick={() => choose(i)}
                onMouseEnter={() => { if (!disabled) setHighlight(i) }}
                className={[
                  "w-full flex items-start gap-2.5 px-3 py-2 text-left",
                  disabled
                    ? "text-text-subtle cursor-not-allowed"
                    : row.id === aiAgent
                      ? "bg-accent-soft text-text cursor-pointer"
                      : highlighted
                        ? "bg-surface text-text cursor-pointer"
                        : "text-text-muted hover:text-text hover:bg-surface cursor-pointer",
                  highlighted ? "ring-1 ring-inset ring-accent/50" : "",
                ].join(" ")}
              >
                <div className="flex-1 min-w-0">
                  <div className="text-[13px] font-medium truncate">{row.label}</div>
                  {row.binaryPath && row.implemented && (
                    <div className="text-[11px] text-text-subtle font-mono truncate">{row.binaryPath}</div>
                  )}
                </div>
                {status && <span className="text-[11px] text-text-subtle flex-none">{status}</span>}
              </div>
            )
          })}
          {available.length === 0 && (
            <div role="status" className="px-3 py-3 text-[12px] text-text-subtle flex items-center gap-2">
              <CircleNotch size={12} className="animate-spin" />
              Detecting agents…
            </div>
          )}
        </div>
      )}
    </div>
  )
}
