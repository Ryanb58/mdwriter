import { useEffect, useId, useMemo, useRef, useState } from "react"
import { CaretDown, ChatCircle, Plus, Trash } from "@phosphor-icons/react"
import { useStore, type Chat } from "../../lib/store"
import { requestConfirm } from "../tree/dndPrompts"

/**
 * Dropdown header that lists this vault's chats. The active chat's title is
 * the trigger label; clicking opens a menu with all other threads sorted by
 * recency, a "New chat" button, and per-row delete.
 *
 * The closed header subscribes only to the active chat's title — not the
 * whole `chats` map — so streaming tokens into any chat don't re-render it.
 * The full list (and its sort) lives in `ChatListMenu`, mounted only while
 * the menu is open.
 */
export function ChatList() {
  const label = useStore((s) => {
    const active = s.activeChatId ? s.chats[s.activeChatId] : null
    return active ? chatLabel(active) : "New chat"
  })
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  // True while the Delete confirm dialog is up. That dialog renders outside
  // `wrapRef`, so a mouse click on it would otherwise count as an outside
  // click and close the menu, dropping focus to <body> (CL-F1).
  const confirming = useRef(false)
  const listId = useId()

  useEffect(() => {
    if (!open) return
    function onClick(e: MouseEvent) {
      if (confirming.current) return
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [open])

  function close(refocus: boolean) {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }

  return (
    <div ref={wrapRef} className="relative min-w-0 flex-1">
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
        className={`w-full flex items-center gap-1.5 px-1.5 py-0.5 rounded text-[11px] min-w-0 transition-colors ${
          open ? "bg-elevated text-text" : "text-text-muted hover:text-text hover:bg-elevated"
        }`}
        title="Chats in this vault"
      >
        <ChatCircle size={11} className="text-text-subtle flex-none" />
        <span className="truncate flex-1 text-left">{label}</span>
        <CaretDown size={9} className="text-text-subtle flex-none" />
      </button>
      {open && <ChatListMenu id={listId} close={close} confirming={confirming} />}
    </div>
  )
}

const NEW_CHAT = "__new__"

function ChatListMenu({
  id,
  close,
  confirming,
}: {
  id: string
  close: (refocus: boolean) => void
  confirming: { current: boolean }
}) {
  const chats = useStore((s) => s.chats)
  const activeChatId = useStore((s) => s.activeChatId)
  const setActiveChat = useStore((s) => s.setActiveChat)
  const createChat = useStore((s) => s.createChat)
  const deleteChat = useStore((s) => s.deleteChat)
  const listRef = useRef<HTMLDivElement>(null)

  const sorted = useMemo(() => sortChats(chats), [chats])
  // Option 0 is "New chat"; options 1..n are the chats.
  const keys = useMemo(() => [NEW_CHAT, ...sorted.map((c) => c.id)], [sorted])
  const [highlight, setHighlight] = useState(() => {
    const i = activeChatId ? keys.indexOf(activeChatId) : -1
    return i >= 0 ? i : 0
  })
  const current = Math.min(highlight, keys.length - 1)

  useEffect(() => {
    listRef.current?.focus()
  }, [])

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${current}"]`)
    el?.scrollIntoView?.({ block: "nearest" })
  }, [current])

  function onCreate() {
    createChat({ activate: true })
    close(true)
  }

  function onOpen(chatId: string) {
    setActiveChat(chatId)
    close(true)
  }

  function onDelete(chatId: string, e?: React.SyntheticEvent) {
    e?.stopPropagation()
    deleteChat(chatId)
  }

  // The keyboard shortcut is new (the trash button predates it and stays a
  // direct click), so a stray Delete keypress must not silently discard a
  // chat — and stop its agent if it is mid-turn — without asking.
  async function onDeleteKey(chatId: string) {
    if (confirming.current) return
    const chat = useStore.getState().chats[chatId]
    if (!chat) return
    confirming.current = true
    try {
      const ok = await requestConfirm({
        title: "Delete chat",
        message: `Delete "${chatLabel(chat)}"? This can't be undone.`,
        confirmLabel: "Delete",
        cancelLabel: "Cancel",
      })
      if (ok) deleteChat(chatId)
    } finally {
      confirming.current = false
      // Back to the list; if the menu went away meanwhile, to the trigger
      // rather than <body>.
      if (listRef.current?.isConnected) listRef.current.focus()
      else close(true)
    }
  }

  function activate(i: number) {
    const key = keys[i]
    if (key === NEW_CHAT) onCreate()
    else if (key) onOpen(key)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const n = keys.length
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault()
        e.stopPropagation()
        setHighlight((current + 1) % n)
        return
      case "ArrowUp":
        e.preventDefault()
        e.stopPropagation()
        setHighlight((current - 1 + n) % n)
        return
      case "Home":
        e.preventDefault()
        e.stopPropagation()
        setHighlight(0)
        return
      case "End":
        e.preventDefault()
        e.stopPropagation()
        setHighlight(n - 1)
        return
      case "Enter":
      case " ":
        e.preventDefault()
        e.stopPropagation()
        activate(current)
        return
      case "Escape":
        e.preventDefault()
        e.stopPropagation()
        close(true)
        return
      case "Tab":
        close(false)
        return
      case "Delete": {
        // Never let Delete reach the tree's document-level shortcut, even on
        // the "New chat" row: it would queue "Move <open note> to Trash"
        // (RTC-1).
        e.preventDefault()
        e.stopPropagation()
        const key = keys[current]
        if (key && key !== NEW_CHAT) void onDeleteKey(key)
        return
      }
      case "Backspace":
        // Deliberately not a delete shortcut here, but it must not bubble to
        // the tree's Delete/Backspace → trash shortcut either (RTC-1).
        e.preventDefault()
        e.stopPropagation()
        return
    }
  }

  return (
    <div
      ref={listRef}
      id={id}
      role="listbox"
      aria-label="Chats"
      tabIndex={0}
      aria-activedescendant={`${id}-opt-${current}`}
      onKeyDown={onKeyDown}
      className="absolute left-0 top-[calc(100%+4px)] z-[100] w-[280px] rounded-lg bg-elevated border border-border-strong overflow-hidden outline-none"
      style={{ boxShadow: "0 12px 32px -8px oklch(0 0 0 / 0.55), 0 2px 4px oklch(0 0 0 / 0.3)" }}
    >
      <div
        id={`${id}-opt-0`}
        role="option"
        aria-selected={current === 0}
        data-idx={0}
        onClick={onCreate}
        onMouseEnter={() => setHighlight(0)}
        className={`w-full flex items-center gap-2 px-3 py-2 text-[13px] text-text text-left cursor-pointer ${
          current === 0 ? "bg-surface" : "hover:bg-surface"
        }`}
      >
        <Plus size={12} weight="bold" className="text-text-subtle" />
        New chat
      </div>
      {sorted.length > 0 && (
        <div role="presentation" className="border-t border-border max-h-[320px] overflow-y-auto py-1">
          {sorted.map((chat, j) => {
            const i = j + 1
            const isActive = chat.id === activeChatId
            const highlighted = i === current
            return (
              <div
                key={chat.id}
                id={`${id}-opt-${i}`}
                role="option"
                aria-selected={highlighted}
                aria-current={isActive ? "true" : undefined}
                aria-keyshortcuts="Delete"
                data-idx={i}
                className={`group flex items-center gap-2 px-3 py-1.5 text-[12px] cursor-pointer ${
                  isActive
                    ? "bg-accent-soft text-text"
                    : highlighted
                      ? "bg-surface text-text"
                      : "text-text-muted hover:text-text hover:bg-surface"
                } ${highlighted ? "ring-1 ring-inset ring-accent/50" : ""}`}
                onClick={() => onOpen(chat.id)}
                onMouseEnter={() => setHighlight(i)}
              >
                <div className="flex-1 min-w-0">
                  <div className="truncate">{chatLabel(chat)}</div>
                  <div className="text-[10px] text-text-subtle">{relativeTime(chat.updatedAt)}</div>
                </div>
                {/* Mouse affordance only; keyboard users press Delete on the
                    highlighted option (an interactive control nested in an
                    option is invalid ARIA). */}
                <button
                  type="button"
                  tabIndex={-1}
                  aria-hidden="true"
                  onClick={(e) => onDelete(chat.id, e)}
                  className={`p-1 rounded text-text-subtle hover:text-danger hover:bg-bg group-hover:opacity-100 transition-opacity flex-none ${
                    highlighted ? "opacity-100" : "opacity-0"
                  }`}
                  title="Delete chat"
                >
                  <Trash size={11} />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function sortChats(chats: Record<string, Chat>): Chat[] {
  return Object.values(chats).sort((a, b) => b.updatedAt - a.updatedAt)
}

function chatLabel(chat: Chat): string {
  return chat.title || "New chat"
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return "just now"
  if (diff < hour) return `${Math.floor(diff / minute)}m ago`
  if (diff < day) return `${Math.floor(diff / hour)}h ago`
  if (diff < 7 * day) return `${Math.floor(diff / day)}d ago`
  return new Date(ts).toLocaleDateString()
}
