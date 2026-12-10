/**
 * Tiny module-level toast pub/sub — no dependency, no store coupling, so
 * non-React code (save loop, paste pipelines) can surface errors without
 * threading callbacks. `<Toasts />` subscribes and renders the stack.
 */

export type ToastKind = "error" | "info"

export type ToastAction = { label: string; onClick: () => void | Promise<void> }

export type Toast = {
  id: number
  message: string
  kind: ToastKind
  action?: ToastAction
}

const DEFAULT_DURATION_MS = 4000
/** Visible stack cap — the oldest toast is evicted when exceeded. */
export const MAX_TOASTS = 4

type Timer = { handle: ReturnType<typeof setTimeout> | null; remaining: number; startedAt: number }
const timers = new Map<number, Timer>()

let nextId = 1
let toasts: Toast[] = []
const listeners = new Set<(toasts: Toast[]) => void>()

function emit() {
  for (const cb of listeners) cb(toasts)
}

/**
 * Show a toast. Auto-dismisses after `duration` ms (default 4s). Returns
 * the toast id so callers can dismiss early.
 */
export function showToast(
  message: string,
  opts?: { kind?: ToastKind; duration?: number; action?: ToastAction },
): number {
  const id = nextId++
  const toast: Toast = { id, message, kind: opts?.kind ?? "info" }
  if (opts?.action) toast.action = opts.action
  toasts = [...toasts, toast]
  const duration = opts?.duration ?? DEFAULT_DURATION_MS
  timers.set(id, {
    handle: setTimeout(() => dismissToast(id), duration),
    remaining: duration,
    startedAt: Date.now(),
  })
  while (toasts.length > MAX_TOASTS) {
    const oldest = toasts[0].id
    toasts = toasts.slice(1)
    clearTimer(oldest)
  }
  emit()
  return id
}

function clearTimer(id: number) {
  const t = timers.get(id)
  if (t?.handle != null) clearTimeout(t.handle)
  timers.delete(id)
}

/** Pause a toast's auto-dismiss (hover / focus). */
export function pauseToast(id: number): void {
  const t = timers.get(id)
  if (!t || t.handle == null) return
  clearTimeout(t.handle)
  t.handle = null
  t.remaining = Math.max(0, t.remaining - (Date.now() - t.startedAt))
}

/** Resume a paused toast's auto-dismiss with its remaining time. */
export function resumeToast(id: number): void {
  const t = timers.get(id)
  if (!t || t.handle != null) return
  t.startedAt = Date.now()
  t.handle = setTimeout(() => dismissToast(id), t.remaining)
}

/** Remove a toast by id. No-op when it already auto-dismissed. */
export function dismissToast(id: number): void {
  clearTimer(id)
  if (!toasts.some((t) => t.id === id)) return
  toasts = toasts.filter((t) => t.id !== id)
  emit()
}

/**
 * Subscribe to the toast list. The callback fires immediately with the
 * current list and on every change. Returns an unsubscribe function.
 */
export function subscribeToasts(cb: (toasts: Toast[]) => void): () => void {
  listeners.add(cb)
  cb(toasts)
  return () => {
    listeners.delete(cb)
  }
}

/** Drop every toast. Exposed for tests. */
export function clearToasts(): void {
  for (const id of [...timers.keys()]) clearTimer(id)
  if (toasts.length === 0) return
  toasts = []
  emit()
}

/** Short, human-readable message from a caught error value. */
export function errorText(e: unknown): string {
  let s: string
  if (e instanceof Error) s = e.message
  else if (
    e &&
    typeof e === "object" &&
    typeof (e as { message?: unknown }).message === "string"
  ) {
    s = (e as { message: string }).message
  } else s = String(e)
  return s.length > 140 ? s.slice(0, 139) + "…" : s
}
