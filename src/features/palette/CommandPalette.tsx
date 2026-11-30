import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Command } from "cmdk"
import { MagnifyingGlass, FileText, Sparkle, ArrowUp } from "@phosphor-icons/react"
import { useStore } from "../../lib/store"
import { useOnDemandVaultNotes, type VaultNote } from "../../lib/vaultNotes"
import { sendPrompt } from "../ai/useAiSession"
import { openPanel } from "../../layout/layoutControl"
import {
  applyWikilinkSelection,
  detectMentionTrigger,
  type WikilinkTrigger,
} from "../ai/wikilinkDetect"
import { WikilinkPopover, useWikilinkResults } from "../ai/WikilinkPopover"
import { SearchMode } from "./SearchMode"
import { CommandMode } from "./CommandMode"
import { onOpenPalette } from "./openPalette"
import { revealPath } from "../tree/treeLoader"
import { handleTabAsArrow } from "./tabNav"
import { useFocusTrap } from "../../layout/useFocusTrap"
import { rankFiles, toPaletteFile } from "./fileRank"

type Mode = "file" | "ask" | "search" | "command"

// Sentinel prefixes that switch into ask-mode from the regular palette.
function detectModeFromQuery(query: string): { mode: Mode; rest: string } {
  if (query.startsWith("> ")) return { mode: "ask", rest: query.slice(2) }
  if (query.startsWith(" ")) return { mode: "ask", rest: query.slice(1) }
  return { mode: "file", rest: query }
}

export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [initialMode, setInitialMode] = useState<Mode>("file")
  const [query, setQuery] = useState("")
  const dialogRef = useRef<HTMLDivElement>(null)
  const dialogLabelId = useId()

  // Latest state for the (single, stable) key listener: it needs to know the
  // current mode to decide between "switch" and "toggle closed".
  const live = useRef({ open, initialMode, query })
  live.current = { open, initialMode, query }

  useEffect(() => {
    // Pressing a mode's shortcut while the palette is open in a *different*
    // mode switches to it; only the same mode's shortcut toggles it closed.
    function activate(mode: Mode) {
      const cur = live.current
      const effective: Mode = cur.initialMode === "file" ? detectModeFromQuery(cur.query).mode : cur.initialMode
      if (cur.open && effective === mode) {
        setOpen(false)
        return
      }
      setInitialMode(mode)
      setQuery("")
      setOpen(true)
    }

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (live.current.open) setOpen(false)
        return
      }
      const meta = e.metaKey || e.ctrlKey
      // Alt chords (⌥⌘P/K, AltGr on Windows) belong to other bindings.
      if (!meta || e.altKey) return
      const key = e.key.toLowerCase()
      if (e.shiftKey && key === "f") {
        e.preventDefault()
        activate("search")
      } else if (e.shiftKey && key === "p") {
        e.preventDefault()
        activate("command")
      } else if (!e.shiftKey && key === "p") {
        e.preventDefault()
        activate("file")
      } else if (key === "k") {
        // BlockNote's CreateLinkButton (and CodeMirror's keymap) bind Cmd+K on
        // the editor DOM and call preventDefault without stopPropagation, so
        // the event still bubbles here. Yielding to them when the editor has
        // already claimed Cmd+K lets the link popover open inside the editor
        // while keeping Cmd+K → ask palette working everywhere else.
        if (e.defaultPrevented) return
        e.preventDefault()
        activate("ask")
      }
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [])

  useEffect(() => {
    return onOpenPalette((mode) => {
      setInitialMode(mode)
      setQuery("")
      setOpen(true)
    })
  }, [])

  // Modes own their initial focus (cmdk input / ask textarea) and the global
  // key handler owns Escape, so the trap only wraps Tab and restores focus.
  useFocusTrap(dialogRef, open, undefined, { autoFocus: false })

  if (!open) return null

  // When opened via Cmd+P, the user can pivot to ask-mode by typing `> ` or
  // a leading space. When opened via Cmd+K, we stay in ask-mode regardless.
  // Search mode (Cmd+Shift+F) and Command mode (Cmd+Shift+P) are their own
  // entrypoints and do not switch.
  const { mode: derivedMode, rest } =
    initialMode === "ask"
      ? { mode: "ask" as const, rest: query }
      : initialMode === "search"
        ? { mode: "search" as const, rest: query }
        : initialMode === "command"
          ? { mode: "command" as const, rest: query }
          : detectModeFromQuery(query)

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[18vh] bg-black/40 backdrop-blur-[2px]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false) }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogLabelId}
        className="w-[560px] max-w-[90vw]"
      >
        <h2 id={dialogLabelId} className="sr-only">
          {derivedMode === "ask"
            ? "Ask the agent"
            : derivedMode === "search"
              ? "Search vault"
              : derivedMode === "command"
                ? "Command palette"
                : "Open file"}
        </h2>
        {derivedMode === "ask" ? (
          <AskMode
            initialQuery={rest}
            close={() => setOpen(false)}
          />
        ) : derivedMode === "search" ? (
          <SearchMode
            initialQuery={rest}
            onQueryChange={setQuery}
            close={() => setOpen(false)}
          />
        ) : derivedMode === "command" ? (
          <CommandMode
            initialQuery={rest}
            onQueryChange={setQuery}
            close={() => setOpen(false)}
          />
        ) : (
          <FileMode
            query={query}
            onQueryChange={setQuery}
            close={() => setOpen(false)}
          />
        )}
      </div>
    </div>
  )
}

// Last complete note list per vault. `useOnDemandVaultNotes` starts every
// mount from an empty "loading" state, which made reopening the palette flash
// "Loading files…". Show the previous list instantly and let the fresh walk
// replace it when it lands.
let cachedNotes: { root: string; notes: VaultNote[] } | null = null

function FileMode({
  query,
  onQueryChange,
  close,
}: {
  query: string
  onQueryChange: (q: string) => void
  close: () => void
}) {
  const rootPath = useStore((s) => s.rootPath)
  const { notes, status, error } = useOnDemandVaultNotes(true)
  if (status === "ready" && rootPath) cachedNotes = { root: rootPath, notes }
  const stale = status !== "ready" && cachedNotes && cachedNotes.root === rootPath ? cachedNotes.notes : null
  const source = status === "ready" ? notes : stale ?? notes

  // Sorting by mtime desc means the empty-query view surfaces the user's
  // most-recently-touched notes first. Folder / lowercase forms are computed
  // here once per list, not per row per render.
  const files = useMemo(
    () => source.map(toPaletteFile).sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)),
    [source],
  )
  // cmdk's own filter would score every item it has mounted, so it is turned
  // off and we rank + cap (top 100) ourselves.
  const shown = useMemo(() => rankFiles(files, query), [files, query])

  return (
    <Command
      shouldFilter={false}
      loop
      onKeyDown={handleTabAsArrow}
      className="rounded-xl bg-elevated border border-border-strong overflow-hidden"
      style={{ boxShadow: "0 24px 48px -12px oklch(0 0 0 / 0.6), 0 4px 8px oklch(0 0 0 / 0.3)" }}
    >
      <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border">
        <MagnifyingGlass size={14} className="text-text-subtle flex-none" />
        <Command.Input
          autoFocus
          value={query}
          onValueChange={onQueryChange}
          placeholder="Open recent…   type a space to ask the agent"
          className="flex-1 outline-none text-[14px] placeholder:text-text-subtle"
        />
        <kbd className="text-[10px] font-mono text-text-subtle border border-border rounded px-1.5 py-0.5">esc</kbd>
      </div>
      <Command.List className="max-h-[360px] overflow-y-auto py-1.5">
        {status === "error" && !stale ? (
          <div className="px-4 py-6 text-[12px] text-danger text-center">{error}</div>
        ) : status === "loading" && !stale ? (
          <div className="px-4 py-6 text-[12px] text-text-subtle text-center">Loading files…</div>
        ) : shown.length === 0 ? (
          <div className="px-4 py-6 text-[12px] text-text-subtle text-center">No matching files.</div>
        ) : null}
        {shown.map((f) => (
          <Command.Item
            key={f.path}
            value={f.path}
            onSelect={() => {
              useStore.getState().setSelected(f.path)
              void revealPath(f.path)
              close()
            }}
            className="mx-1.5 px-2.5 py-1.5 rounded-md text-[13px] flex items-center gap-2.5 cursor-pointer aria-selected:bg-accent-soft aria-selected:text-text text-text-muted"
          >
            <FileText size={13} className="flex-none text-text-subtle" />
            <span className="truncate">{f.title}</span>
            {f.folder && (
              <span className="ml-auto text-[11px] text-text-subtle font-mono truncate">{f.folder}</span>
            )}
          </Command.Item>
        ))}
      </Command.List>
    </Command>
  )
}

const MAX_ASK_HEIGHT = 180

function AskMode({ initialQuery, close }: { initialQuery: string; close: () => void }) {
  const [text, setText] = useState(initialQuery)
  const [trigger, setTrigger] = useState<WikilinkTrigger | null>(null)
  const [activeIdx, setActiveIdx] = useState(0)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const aiRunning = useStore((s) => s.aiRunning)
  const aiBusy = useStore((s) => s.aiBusy)
  const blocked = aiRunning || aiBusy !== null
  const { notes } = useOnDemandVaultNotes(trigger !== null)
  const results = useWikilinkResults(notes, trigger?.query ?? "")

  useEffect(() => {
    const el = taRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  useEffect(() => { setActiveIdx(0) }, [trigger?.query])

  // Grow with the content up to 180px, then scroll.
  useLayoutEffect(() => {
    const el = taRef.current
    if (!el) return
    el.style.height = "auto"
    const h = Math.min(el.scrollHeight, MAX_ASK_HEIGHT)
    if (h > 0) el.style.height = `${h}px`
    el.style.overflowY = el.scrollHeight > MAX_ASK_HEIGHT ? "auto" : "hidden"
  }, [text])

  function syncTrigger(value: string, caret: number) {
    setTrigger(detectMentionTrigger(value, caret))
  }

  function onChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    const v = e.target.value
    setText(v)
    syncTrigger(v, e.target.selectionStart ?? v.length)
  }

  function selectNote(name: string) {
    if (!trigger) return
    const { value, caret } = applyWikilinkSelection(text, trigger, name)
    setText(value)
    setTrigger(null)
    requestAnimationFrame(() => {
      const el = taRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }

  function send() {
    const t = text.trim()
    // Don't silently drop the prompt while the agent is mid-turn (or driven by
    // another window): keep it in the box and say why (see the hint below).
    if (!t || blocked) return
    openPanel("right")
    useStore.getState().setRightPaneTab("ai")
    sendPrompt(t)
    close()
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (trigger) {
      if (e.key === "ArrowDown") {
        e.preventDefault()
        setActiveIdx((i) => (results.length === 0 ? 0 : (i + 1) % results.length))
        return
      }
      if (e.key === "ArrowUp") {
        e.preventDefault()
        setActiveIdx((i) => (results.length === 0 ? 0 : (i - 1 + results.length) % results.length))
        return
      }
      if ((e.key === "Enter" || e.key === "Tab") && results.length > 0 && !e.shiftKey) {
        e.preventDefault()
        selectNote(results[Math.min(activeIdx, results.length - 1)].name)
        return
      }
      if (e.key === "Escape") {
        // Closes the @-popover only; the palette (and the draft) stay.
        e.preventDefault()
        e.stopPropagation()
        setTrigger(null)
        return
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  }

  return (
    <div
      // No overflow-hidden: the @-note popover hangs below the card's header.
      className="rounded-xl bg-elevated border border-border-strong"
      style={{ boxShadow: "0 24px 48px -12px oklch(0 0 0 / 0.6), 0 4px 8px oklch(0 0 0 / 0.3)" }}
    >
      <div className="flex items-start gap-2.5 px-4 py-3 border-b border-border relative">
        <Sparkle size={14} className="text-accent flex-none mt-1" />
        <textarea
          ref={taRef}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onSelect={(e) => syncTrigger(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
          rows={1}
          placeholder="Ask the agent…   type @ or [[ to reference a note"
          className="flex-1 resize-none bg-transparent outline-none text-[14px] leading-relaxed placeholder:text-text-subtle"
          style={{ maxHeight: MAX_ASK_HEIGHT }}
        />
        {trigger && (
          <div className="absolute left-9 top-full z-10 w-[min(360px,calc(100%-3rem))]">
            <WikilinkPopover
              notes={notes}
              query={trigger.query}
              activeIndex={activeIdx}
              onHover={setActiveIdx}
              onSelect={(n) => selectNote(n.name)}
              placement="below"
            />
          </div>
        )}
        <button
          type="button"
          onClick={send}
          disabled={!text.trim() || blocked}
          className="mt-0.5 p-1.5 rounded-md bg-accent text-accent-fg disabled:opacity-30 disabled:cursor-not-allowed hover:opacity-90 transition-opacity flex-none"
          title={blocked ? "Assistant is busy" : "Send (Enter)"}
          aria-label="Send"
        >
          <ArrowUp size={12} weight="bold" />
        </button>
      </div>
      {blocked && (
        <div role="status" className="px-4 py-2 text-[11px] text-warning border-t border-border">
          {aiRunning
            ? "The assistant is still answering — wait for it to finish, then send."
            : "The assistant is busy in another window — try again when it finishes."}
        </div>
      )}
      <div className="px-4 py-2 text-[11px] text-text-subtle border-t border-border rounded-b-xl">
        <kbd className="font-mono">Enter</kbd> sends · <kbd className="font-mono">Shift+Enter</kbd> newline · <kbd className="font-mono">@</kbd> or <kbd className="font-mono">[[</kbd> reference
      </div>
    </div>
  )
}

export const __test__ = { detectModeFromQuery }
