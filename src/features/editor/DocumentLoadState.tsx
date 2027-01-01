import { Warning } from "@phosphor-icons/react"
import type { LoadError } from "../../lib/store"
import { basename } from "../../lib/paths"

export function DocumentLoadState({
  error,
  onRetry,
  onBack,
}: {
  error: LoadError
  onRetry: () => void
  onBack?: () => void
}) {
  return (
    <div
      role="alert"
      className="flex items-start justify-between gap-4 border-b border-border bg-danger/10 px-5 py-2.5 text-danger"
    >
      <div className="flex min-w-0 items-start gap-2">
        <Warning size={15} className="mt-0.5 flex-none" />
        <div className="min-w-0 text-[12px] leading-relaxed">
          <div className="truncate font-medium" title={error.path}>Couldn&apos;t open “{basename(error.path)}”.</div>
          <div className="break-words opacity-80">{error.message}</div>
        </div>
      </div>
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          className="ml-auto flex-none rounded px-2 py-1 text-[12px] font-medium hover:bg-danger/10"
        >
          Back to note
        </button>
      )}
      <button
        type="button"
        onClick={onRetry}
        className="flex-none rounded border border-danger/30 px-2.5 py-1 text-[12px] font-medium hover:bg-danger/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger/30"
      >
        Retry
      </button>
    </div>
  )
}
