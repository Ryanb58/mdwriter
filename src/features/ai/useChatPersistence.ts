import { useEffect, useRef } from "react"
import { ipc } from "../../lib/ipc"
import { useStore, EMPTY_USAGE, type Chat, type ChatUsage } from "../../lib/store"

const WRITE_DEBOUNCE_MS = 400

/**
 * Mirror the in-memory `chats` map to `<vault>/.mdwriter/chats/`. The hook
 * does two things:
 *
 * 1. **Hydrate on vault change** — when `rootPath` becomes non-null, list
 *    chat summaries from disk and read each chat fully. The most recent
 *    chat becomes active so the user picks up where they left off.
 * 2. **Persist on chat change** — each chat that mutates is written back as
 *    an atomic JSON file, debounced per-chat so a streaming assistant turn
 *    doesn't hammer the disk.
 *
 * Errors are logged and otherwise tolerated — losing one chat is better than
 * stalling the UI.
 */
export function useChatPersistence() {
  const rootPath = useStore((s) => s.rootPath)
  // Snapshots so the unsubscribe effect can read the last-written state
  // without re-subscribing on every chat mutation.
  const previousRoot = useRef<string | null>(null)
  const lastWrittenJson = useRef<Map<string, string>>(new Map())
  // The exact Chat object last known to match disk. Lets the subscriber skip
  // a chat by reference without stringifying it.
  const lastWrittenChat = useRef<Map<string, Chat>>(new Map())
  // True while hydration installs the on-disk chats, so the subscriber
  // doesn't treat the swap as user edits (writes) or the previous vault's
  // chats as deletions in the new vault.
  const hydrating = useRef(false)
  const pendingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  // The vault whose chats are currently installed in the store. `setRoot`
  // swaps `rootPath` immediately but the previous vault's chats stay in
  // memory until hydration finishes; while this differs from `rootPath`,
  // edits (e.g. a still-streaming turn in an old-vault chat) must not be
  // persisted, or they'd land in the new vault's `.mdwriter/chats/`.
  const hydratedRoot = useRef<string | null>(null)

  // Hydrate when vault changes.
  useEffect(() => {
    if (previousRoot.current === rootPath) return
    previousRoot.current = rootPath
    hydratedRoot.current = null
    // Cancel any pending writes from the prior vault — they target a path
    // that's no longer relevant.
    for (const t of pendingTimers.current.values()) clearTimeout(t)
    pendingTimers.current.clear()
    lastWrittenJson.current.clear()
    lastWrittenChat.current.clear()

    if (!rootPath) {
      useStore.getState().setChats({})
      useStore.getState().setActiveChat(null)
      return
    }

    let cancelled = false
    const install = (chats: Record<string, Chat>) => {
      hydrating.current = true
      try {
        useStore.getState().setChats(chats)
      } finally {
        hydrating.current = false
      }
      hydratedRoot.current = rootPath
    }
    ;(async () => {
      try {
        const summaries = await ipc.listChats(rootPath)
        const chats: Record<string, Chat> = {}
        await Promise.all(
          summaries.map(async (s) => {
            try {
              const raw = await ipc.readChat(rootPath, s.id)
              const chat = normalizeChat(raw)
              if (chat) chats[chat.id] = chat
            } catch (e) {
              console.error("[chats] read failed", s.id, e)
            }
          }),
        )
        if (cancelled) return
        // Record what's on disk BEFORE installing it: the persist subscriber
        // runs synchronously inside `setChats`, and must already know these
        // chats are clean or it would rewrite every one of them.
        for (const chat of Object.values(chats)) {
          lastWrittenJson.current.set(chat.id, JSON.stringify(chat))
          lastWrittenChat.current.set(chat.id, chat)
        }
        install(chats)
      } catch (e) {
        console.error("[chats] list failed", e)
        // Don't leave the previous vault's chats installed (and persistable)
        // under this vault.
        if (!cancelled) install({})
      }
    })()
    return () => { cancelled = true }
  }, [rootPath])

  // Persist on chat change.
  useEffect(() => {
    /** Stringify now and write only if it differs from what's on disk. */
    function writeIfChanged(root: string, id: string, chat: Chat) {
      const json = JSON.stringify(chat)
      lastWrittenChat.current.set(id, chat)
      if (lastWrittenJson.current.get(id) === json) return
      lastWrittenJson.current.set(id, json)
      ipc.writeChat(root, id, chat).catch((e) =>
        console.error("[chats] write failed", id, e),
      )
    }

    const unsubscribe = useStore.subscribe((s, prev) => {
      const root = s.rootPath
      if (!root) return
      if (s.chats === prev.chats) return
      if (hydrating.current) return
      // The store still holds another vault's chats (hydration pending).
      if (hydratedRoot.current !== root) return
      // Diff chats: write new/changed, delete dropped.
      const oldChats = prev.chats
      const newChats = s.chats
      // Detect deletes.
      for (const id of Object.keys(oldChats)) {
        if (!newChats[id]) {
          const t = pendingTimers.current.get(id)
          if (t) clearTimeout(t)
          pendingTimers.current.delete(id)
          lastWrittenJson.current.delete(id)
          lastWrittenChat.current.delete(id)
          ipc.deleteChat(root, id).catch((e) => console.error("[chats] delete failed", id, e))
        }
      }
      // Detect creates / updates. Store updates are immutable, so an
      // untouched chat keeps its object identity — skip it by reference.
      // Serialization is deferred to the debounced write so a streaming turn
      // costs one stringify per 400ms window, not one per token.
      for (const id of Object.keys(newChats)) {
        const chat = newChats[id]
        if (chat === oldChats[id]) continue
        const existingTimer = pendingTimers.current.get(id)
        if (existingTimer) clearTimeout(existingTimer)
        if (chat === lastWrittenChat.current.get(id)) {
          // Reverted to exactly what's on disk — drop any queued write.
          pendingTimers.current.delete(id)
          continue
        }
        const timer = setTimeout(() => {
          pendingTimers.current.delete(id)
          // Belt-and-braces: never write into a vault other than the one the
          // edit was made in.
          if (hydratedRoot.current !== root || useStore.getState().rootPath !== root) return
          writeIfChanged(root, id, chat)
        }, WRITE_DEBOUNCE_MS)
        pendingTimers.current.set(id, timer)
      }
    })
    return () => {
      unsubscribe()
      // Flush any pending writes on unmount.
      const root = useStore.getState().rootPath
      if (!root || hydratedRoot.current !== root) {
        for (const t of pendingTimers.current.values()) clearTimeout(t)
        pendingTimers.current.clear()
        return
      }
      for (const [id, timer] of pendingTimers.current.entries()) {
        clearTimeout(timer)
        const chat = useStore.getState().chats[id]
        if (chat) writeIfChanged(root, id, chat)
      }
      pendingTimers.current.clear()
    }
  }, [])
}

/**
 * Coerce a raw JSON payload from disk into a `Chat`. Returns null when the
 * payload is too malformed to recover (missing id or messages array) — those
 * chats are silently skipped during hydration.
 */
function normalizeChat(raw: unknown): Chat | null {
  if (!raw || typeof raw !== "object") return null
  const obj = raw as Record<string, unknown>
  const id = typeof obj.id === "string" ? obj.id : null
  if (!id) return null
  const messages = Array.isArray(obj.messages) ? (obj.messages as Chat["messages"]) : null
  if (!messages) return null
  const now = Date.now()
  return {
    id,
    title: typeof obj.title === "string" ? obj.title : "",
    agent: (obj.agent as Chat["agent"]) ?? "claude-code",
    messages,
    systemPrompt: typeof obj.systemPrompt === "string" ? obj.systemPrompt : "",
    usage: normalizeUsage(obj.usage),
    createdAt: typeof obj.createdAt === "number" ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : now,
  }
}

function normalizeUsage(raw: unknown): ChatUsage {
  if (!raw || typeof raw !== "object") return { ...EMPTY_USAGE }
  const obj = raw as Record<string, unknown>
  const num = (k: string) => (typeof obj[k] === "number" ? (obj[k] as number) : 0)
  return {
    inputTokens: num("inputTokens"),
    outputTokens: num("outputTokens"),
    cacheReadTokens: num("cacheReadTokens"),
    cacheCreationTokens: num("cacheCreationTokens"),
  }
}
