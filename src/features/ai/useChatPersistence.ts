import { useEffect, useRef } from "react"
import { ipc } from "../../lib/ipc"
import { useStore, EMPTY_USAGE, type Chat, type ChatUsage } from "../../lib/store"

const WRITE_DEBOUNCE_MS = 400
/** Max wait for a re-opened vault's in-flight chat ops before hydrating anyway. */
export const SETTLE_WAIT_TIMEOUT_MS = 5_000

/**
 * Per-(vault, chat id) operation chain. The Rust chat commands run
 * concurrently on the blocking pool, so two IPC calls for the same chat can
 * finish in either order: a delete racing an in-flight write could be undone
 * by the write's final rename, and an older write could land after a newer
 * one. Every write/delete for a key therefore starts only after the previous
 * op on that key settled (success or failure). Module-level so a remounted
 * hook (StrictMode, unmount flush + remount) still orders behind ops the
 * previous instance issued. Keys are scoped by root, so vaults never wait on
 * each other.
 */
interface ChatOpChain {
  tail: Promise<void>
  /** Monotonic per-key op counter. */
  seq: number
  /** `seq` of the most recently enqueued delete (0 = none). */
  lastDeleteSeq: number
}
const chatOpChains = new Map<string, ChatOpChain>()

function chainKey(root: string, id: string): string {
  return `${root}\u0000${id}`
}

function enqueueChatOp(
  root: string,
  id: string,
  kind: "write" | "delete",
  run: () => Promise<unknown>,
): Promise<void> {
  const key = chainKey(root, id)
  const existing = chatOpChains.get(key)
  const owner: ChatOpChain = existing ?? { tail: Promise.resolve(), seq: 0, lastDeleteSeq: 0 }
  if (!existing) chatOpChains.set(key, owner)
  const seq = ++owner.seq
  if (kind === "delete") owner.lastDeleteSeq = seq
  // Idle key: dispatch synchronously, exactly as before chaining existed.
  // Busy key: start only after the previous op settled.
  const started: Promise<unknown> = existing
    ? existing.tail.then(() => {
      // A write queued behind an in-flight op is dropped when the chat was
      // deleted after it was enqueued: the delete is the newer intent.
      if (kind === "write" && owner.lastDeleteSeq > seq) return
      return run()
    })
    : invoke(run)
  const tail: Promise<void> = started
    .then(
      () => undefined,
      (e) => console.error(`[chats] ${kind} failed`, id, e),
    )
    .finally(() => {
      // Idle: nothing newer was chained behind this op.
      if (owner.tail === tail && chatOpChains.get(key) === owner) chatOpChains.delete(key)
    })
  owner.tail = tail
  return tail
}

/** Run now; a synchronous throw becomes a rejection so the chain survives. */
function invoke(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return Promise.resolve(run())
  } catch (e) {
    return Promise.reject(e)
  }
}

/** Resolves once every op already queued for `root` has settled. */
function settledForRoot(root: string): Promise<void> | null {
  const prefix = `${root}\u0000`
  const tails: Promise<void>[] = []
  for (const [key, chain] of chatOpChains) {
    if (key.startsWith(prefix)) tails.push(chain.tail)
  }
  return tails.length ? Promise.all(tails).then(() => undefined) : null
}

/** Test hook: ops still queued or in flight. */
export function pendingChatOpCount(): number {
  return chatOpChains.size
}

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
    const install = (chats: Record<string, Chat>, hydrated = true) => {
      hydrating.current = true
      try {
        useStore.getState().setChats(chats)
      } finally {
        hydrating.current = false
      }
      if (hydrated) hydratedRoot.current = rootPath
    }
    ;(async () => {
      try {
        // Re-opening a vault whose writes/deletes are still in flight
        // (A -> B -> A): read only after they settle, so hydration sees the
        // final bytes rather than racing them.
        const inFlight = settledForRoot(rootPath)
        if (inFlight) {
          // Don't keep showing (and letting the user edit) the previous
          // vault's chats while we wait; `hydratedRoot` is still null, so
          // nothing is persisted meanwhile either.
          install({}, false)
          // Bounded: a write that never settles (hung fs) must not block the
          // vault from ever hydrating.
          let timer: ReturnType<typeof setTimeout> | undefined
          const timedOut = await Promise.race([
            inFlight.then(() => false),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(true), SETTLE_WAIT_TIMEOUT_MS)
            }),
          ])
          clearTimeout(timer)
          if (timedOut && !cancelled) {
            console.warn(
              `[chats] in-flight chat ops for ${rootPath} didn't settle within ${SETTLE_WAIT_TIMEOUT_MS} ms; loading chats anyway`,
            )
          }
        }
        if (cancelled) return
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
      void enqueueChatOp(root, id, "write", () => ipc.writeChat(root, id, chat))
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
          void enqueueChatOp(root, id, "delete", () => ipc.deleteChat(root, id))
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
