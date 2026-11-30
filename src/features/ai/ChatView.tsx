import { lazy, memo, Suspense, useCallback, useEffect, useRef } from "react"
import { useStore, type AiMessage, type AssistantMessage } from "../../lib/store"
import { basename } from "../../lib/paths"
import { MessageActions } from "./MessageActions"
import { PermissionApprovalCard } from "./PermissionApprovalCard"
import { ToolActionCard } from "./ToolActionCard"
import { sendPrompt, useStreamingChatId } from "./useAiSession"

// react-markdown + remark/rehype live in the markdown-vendor chunk (see
// vite.config.ts); a lazy import keeps the chat panel from pulling that chunk
// into the app's first paint. Code-block grammars load separately, on demand
// (see ShikiCode). Fallback renders the raw text so streaming never blanks.
const MarkdownView = lazy(() =>
  import("./MarkdownView").then((m) => ({ default: m.MarkdownView })),
)

/** Distance from the bottom (px) still counted as "at the bottom". */
export const AT_BOTTOM_THRESHOLD = 80

export function ChatView() {
  const messages = useStore((s) => s.aiMessages)
  const running = useStore((s) => s.aiRunning)
  const activeChatId = useStore((s) => s.activeChatId)
  const streamChatId = useStreamingChatId()
  const scrollRef = useRef<HTMLDivElement>(null)
  // Whether the user is parked at the bottom. Updated only by scroll events,
  // so a single streamed chunk taller than the threshold can't knock us off.
  const atBottomRef = useRef(true)
  const userCountRef = useRef(-1)
  const chatRef = useRef<string | null | undefined>(undefined)

  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < AT_BOTTOM_THRESHOLD
  }, [])

  // Scroll after layout (next frame) so the new content's height counts.
  useEffect(() => {
    // A new user turn (the user just sent) or a chat switch always snaps
    // back to the bottom, even if they'd scrolled up before.
    let userCount = 0
    for (const m of messages) if (m.role === "user") userCount++
    if (userCount > userCountRef.current || chatRef.current !== activeChatId) {
      atBottomRef.current = true
    }
    userCountRef.current = userCount
    chatRef.current = activeChatId
    if (!atBottomRef.current) return
    const id = requestAnimationFrame(() => {
      const el = scrollRef.current
      if (el && atBottomRef.current) el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(id)
  }, [messages, running, activeChatId])

  if (messages.length === 0) {
    return (
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto">
        <EmptyState />
      </div>
    )
  }

  // Live-turn affordances (approval cards, "Thinking…") belong to the chat
  // the agent is actually streaming into, not whichever chat is on screen.
  const streamingHere = streamChatId === activeChatId

  return (
    <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
      {messages.map((msg, i) => {
        if (msg.role === "user") {
          return <UserBlock key={i} idx={i} msg={msg} />
        }
        if (msg.role === "system") {
          return (
            <div key={i} className="text-[12px] text-text-subtle italic">
              {msg.text}
            </div>
          )
        }
        const isLast = i === messages.length - 1
        return (
          <AssistantBlock
            key={i}
            idx={i}
            msg={msg}
            isLast={isLast && streamingHere}
            isStreaming={isLast && streamingHere && running}
          />
        )
      })}
    </div>
  )
}

const UserBlock = memo(function UserBlock({ idx, msg }: { idx: number; msg: Extract<AiMessage, { role: "user" }> }) {
  return (
    <div className="group text-[13px]">
      <div className="text-[10px] uppercase tracking-[0.14em] text-text-subtle mb-1">You</div>
      <div className="text-text whitespace-pre-wrap break-words">{msg.text}</div>
      <MessageActions messageIdx={idx} message={msg} />
    </div>
  )
})

/**
 * Empty-state surface for a fresh chat. Suggests prompts the agent can act
 * on immediately: if a note is open, the suggestions reference it; otherwise
 * they're vault-wide.
 */
function EmptyState() {
  const openDocPath = useStore((s) => s.openDoc?.path ?? null)
  const noteName = openDocPath ? basename(openDocPath) : null
  const suggestions = noteName
    ? [
        { label: `Summarise ${noteName}`, prompt: `Summarise ${noteName} in 3–5 bullet points.` },
        { label: "Continue writing", prompt: `Read ${noteName} and continue writing from where it ends.` },
        { label: "Find related notes", prompt: `Find notes in this vault related to ${noteName}.` },
        { label: "Outline this note", prompt: `Produce a hierarchical outline of ${noteName}.` },
      ]
    : [
        { label: "Find recent notes", prompt: "List the 5 notes I've edited most recently in this vault." },
        { label: "Look for orphans", prompt: "Find notes in this vault that no other note links to." },
        { label: "What's in this vault?", prompt: "Give me an overview of what this vault contains by topic." },
      ]

  return (
    <div className="px-4 pt-6 pb-4">
      <p className="text-[12px] text-text-subtle mb-3">
        Ask the agent. It runs from your vault root and can read, edit, and
        create notes.
      </p>
      <div className="space-y-1.5">
        {suggestions.map((s) => (
          <button
            key={s.label}
            type="button"
            onClick={() => sendPrompt(s.prompt)}
            className="w-full text-left px-2.5 py-2 rounded-md border border-border bg-surface hover:bg-elevated hover:border-border-strong transition-colors group"
          >
            <div className="text-[12.5px] text-text">{s.label}</div>
            <div className="text-[11px] text-text-subtle truncate">{s.prompt}</div>
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * Memoized: historical turns get stable props (`msg` keeps its reference,
 * `isLast`/`isStreaming` are false), so a streaming last turn re-renders
 * only itself.
 */
const AssistantBlock = memo(function AssistantBlock({
  idx, msg, isLast, isStreaming,
}: {
  idx: number
  msg: AssistantMessage
  /** Last turn of the chat the agent is streaming into. */
  isLast: boolean
  isStreaming: boolean
}) {
  return (
    <div className="group text-[13px]">
      <div className="text-[10px] uppercase tracking-[0.14em] text-text-subtle mb-1">Assistant</div>
      {msg.tools.map((t) => (
        <ToolActionCard key={t.id} tool={t} messageIdx={idx} />
      ))}
      {/* Permission cards belong only at the trailing edge of the latest
          assistant turn. Mounting the subscription inside a child gated
          on isLast means non-last blocks don't re-render when the
          pending-permission map changes. */}
      {isLast && <TrailingPermissions />}
      {isStreaming && !msg.finished && msg.text === "" && msg.tools.length === 0 && (
        <SpinnerIfNoPending />
      )}
      {msg.text && (
        <Suspense fallback={<div className="text-text whitespace-pre-wrap break-words">{msg.text}</div>}>
          <MarkdownView text={msg.text} />
        </Suspense>
      )}
      {/* Only show actions once the message has *something* — copy of an empty
          message isn't useful, and regenerate while streaming is unsafe. */}
      {(msg.finished || msg.text.length > 0) && (
        <MessageActions messageIdx={idx} message={msg} />
      )}
    </div>
  )
})

function TrailingPermissions() {
  const order = useStore((s) => s.pendingPermissionOrder)
  const map = useStore((s) => s.pendingPermissions)
  if (order.length === 0) return null
  return (
    <>
      {order.map((id) => {
        const p = map[id]
        return p ? <PermissionApprovalCard key={p.id} pending={p} /> : null
      })}
    </>
  )
}

function SpinnerIfNoPending() {
  // Hide the "Thinking…" spinner while approval cards are visible —
  // the agent isn't thinking, it's waiting for the user.
  const hasPending = useStore((s) => s.pendingPermissionOrder.length > 0)
  if (hasPending) return null
  return <div className="text-text-subtle text-[12px]">Thinking…</div>
}
