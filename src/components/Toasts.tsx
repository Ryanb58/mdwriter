import { useEffect, useState } from "react"
import { Info, Warning, X } from "@phosphor-icons/react"
import { dismissToast, pauseToast, resumeToast, subscribeToasts, type Toast } from "../lib/toast"

/**
 * Toast stack, bottom-left. (Bottom-right belongs to UpdateBanner —
 * see features/updates/UpdateBanner.tsx.)
 */
export function Toasts() {
  const [toasts, setToasts] = useState<Toast[]>([])
  useEffect(() => subscribeToasts(setToasts), [])

  // The live-region container is always mounted: screen readers only announce
  // content inserted into a region that already exists. It is the ONLY live
  // region: the cards carry no role=alert/status of their own, because a live
  // region nested in another can be announced twice (RTC-4). Errors are
  // therefore polite too; their visually-hidden "Error:" prefix keeps them
  // distinguishable when read out.
  return (
    <div
      aria-live="polite"
      aria-relevant="additions"
      className="fixed bottom-9 left-3 z-[60] flex flex-col gap-2 w-[300px] max-w-[80vw] pointer-events-none"
    >
      {toasts.map((t) => (
        <ToastCard key={t.id} toast={t} />
      ))}
    </div>
  )
}

function ToastCard({ toast }: { toast: Toast }) {
  // Mount one frame hidden, then transition in (translate + opacity).
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true))
    return () => cancelAnimationFrame(raf)
  }, [])

  const isError = toast.kind === "error"
  return (
    <div
      data-toast-kind={toast.kind}
      onMouseEnter={() => pauseToast(toast.id)}
      onMouseLeave={() => resumeToast(toast.id)}
      onFocus={() => pauseToast(toast.id)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          resumeToast(toast.id)
        }
      }}
      className={[
        "pointer-events-auto flex items-start gap-2 rounded-md border bg-elevated px-3 py-2 text-[12.5px] shadow-lg",
        "transition-all duration-200 ease-out",
        shown ? "translate-y-0 opacity-100" : "translate-y-1.5 opacity-0",
        isError ? "border-danger/40 text-danger" : "border-border text-text",
      ].join(" ")}
    >
      {isError ? (
        <Warning size={14} weight="bold" className="mt-0.5 flex-none" />
      ) : (
        <Info size={14} className="mt-0.5 flex-none text-text-subtle" />
      )}
      <div className="flex-1 min-w-0 break-words">
        {isError && <span className="sr-only">Error: </span>}
        {toast.message}
      </div>
      {toast.action && (
        <button
          type="button"
          onClick={() => {
            const action = toast.action
            dismissToast(toast.id)
            if (action) {
              void Promise.resolve(action.onClick()).catch((err) => {
                console.error("toast action failed", err)
              })
            }
          }}
          className="flex-none rounded border border-border px-1.5 py-0.5 text-[11px] font-medium text-text hover:bg-surface transition-colors"
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => dismissToast(toast.id)}
        aria-label="Dismiss"
        className="flex-none p-0.5 rounded text-text-subtle hover:text-text hover:bg-surface transition-colors"
      >
        <X size={11} weight="bold" />
      </button>
    </div>
  )
}
