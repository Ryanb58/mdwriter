import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { MagnifyingGlass, FileText, Warning } from "@phosphor-icons/react"
import { ipc, type SearchHit, type SearchResult } from "../../lib/ipc"
import { useStore } from "../../lib/store"
import { basename } from "../../lib/paths"
import { debounce } from "../../lib/debounce"
import { errorText } from "../../lib/toast"
import { useFindState } from "../editor/findState"
import { revealPath } from "../tree/treeLoader"

const DEBOUNCE_MS = 180
const MIN_QUERY = 2

type Group = { path: string; rel: string; name: string; hits: SearchHit[] }

export function SearchMode({
  initialQuery,
  onQueryChange,
  close,
}: {
  initialQuery: string
  onQueryChange: (q: string) => void
  close: () => void
}) {
  const rootPath = useStore((s) => s.rootPath)
  const setSelected = useStore((s) => s.setSelected)
  const setPendingScroll = useStore((s) => s.setPendingScroll)
  const hideGitignored = useStore((s) => s.settings.hideGitignored)
  const [query, setQuery] = useState(initialQuery)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const previousCaseSensitive = useRef(caseSensitive)
  const [result, setResult] = useState<(SearchResult & { caseSensitive: boolean }) | null>(null)
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle")
  const [error, setError] = useState<string | null>(null)
  const [activeIdx, setActiveIdx] = useState(0)
  // Latest in-flight search token — used to discard stale results when a
  // newer query has been dispatched while an `await` is still resolving.
  const tokenRef = useRef(0)
  const listRef = useRef<HTMLDivElement>(null)

  const runSearch = useMemo(
    () =>
      debounce(async (root: string, q: string, hideGitignored: boolean, caseSensitive: boolean) => {
        const token = ++tokenRef.current
        try {
          const r = await ipc.searchVault(root, q, { hideGitignored, caseSensitive })
          if (token !== tokenRef.current) return
          setResult({ ...r, caseSensitive })
          setStatus("idle")
          setError(null)
          setActiveIdx(0)
        } catch (e) {
          if (token !== tokenRef.current) return
          setStatus("error")
          setResult(null)
          setError(errorText(e))
        }
      }, DEBOUNCE_MS),
    [],
  )

  useEffect(() => {
    const caseChanged = previousCaseSensitive.current !== caseSensitive
    previousCaseSensitive.current = caseSensitive
    const trimmed = query.trim()
    // Bumping the token invalidates any search already awaiting the backend:
    // without it a response for the old query / old vault could land after the
    // box was cleared (or the vault switched) and repopulate the list.
    if (!rootPath || trimmed.length < MIN_QUERY) {
      runSearch.cancel()
      tokenRef.current++
      setResult(null)
      setStatus("idle")
      setError(null)
      return
    }
    setStatus("loading")
    runSearch.call(rootPath, trimmed, hideGitignored, caseSensitive)
    if (caseChanged) runSearch.flush()
    return () => {
      runSearch.cancel()
      tokenRef.current++
    }
  }, [query, rootPath, hideGitignored, caseSensitive, runSearch])

  const groups = useMemo<Group[]>(() => {
    if (!result) return []
    const byPath = new Map<string, SearchHit[]>()
    for (const h of result.hits) {
      const arr = byPath.get(h.path) ?? []
      arr.push(h)
      byPath.set(h.path, arr)
    }
    return [...byPath.entries()].map(([path, hits]) => ({
      path,
      rel: relativePath(path, rootPath),
      name: basename(path),
      hits,
    }))
  }, [result, rootPath])

  // Flat list for keyboard nav + a hit→index map so FileGroup doesn't run an
  // O(n) `flat.indexOf(h)` on every render of every row (which compounded to
  // O(hits²) at large result sizes).
  const { flat, flatIndex, groupStarts } = useMemo(() => {
    const flat = groups.flatMap((g) => g.hits)
    const flatIndex = new Map<SearchHit, number>()
    flat.forEach((h, i) => flatIndex.set(h, i))
    // Flat index of each group's first hit, so a group can tell cheaply
    // whether the highlighted row is one of its own.
    const groupStarts: number[] = []
    let n = 0
    for (const g of groups) {
      groupStarts.push(n)
      n += g.hits.length
    }
    return { flat, flatIndex, groupStarts }
  }, [groups])

  function openHit(hit: SearchHit) {
    if (status !== "idle") return
    // Don't let the in-note Find debounce scroll away from this result.
    useFindState.getState().setOpen(false)
    const matchText = hit.snippet.slice(hit.colStart, hit.colEnd)
    const fileGroup = groups.find((g) => g.path === hit.path)
    const occurrence = fileGroup ? Math.max(0, fileGroup.hits.indexOf(hit)) : 0
    setPendingScroll({
      kind: "vault-reveal",
      path: hit.path,
      line: hit.line,
      matchText,
      occurrence,
      ...(result?.caseSensitive ? { caseSensitive: true } : {}),
    })
    setSelected(hit.path)
    void revealPath(hit.path)
    close()
  }

  // Stable handler identity so memoized rows don't re-render when `openHit`
  // (re-created every render) changes.
  const openHitRef = useRef(openHit)
  openHitRef.current = openHit
  const onSelect = useCallback((h: SearchHit) => openHitRef.current(h), [])

  function onKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || status !== "idle" || flat.length === 0) return
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActiveIdx((i) => (i + 1) % flat.length)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActiveIdx((i) => (i - 1 + flat.length) % flat.length)
    } else if (e.key === "Enter") {
      e.preventDefault()
      openHit(flat[Math.min(activeIdx, flat.length - 1)])
    }
  }

  useEffect(() => {
    const list = listRef.current
    if (!list) return
    if (activeIdx === 0) {
      // Include the first file's heading, not just the matching row.
      list.scrollTop = 0
      return
    }
    const el = list.querySelector<HTMLElement>(`[data-hit-idx="${activeIdx}"]`)
    if (el) el.scrollIntoView({ block: "nearest" })
  }, [activeIdx, result])

  return (
    <div
      className="rounded-xl bg-elevated border border-border-strong overflow-hidden"
      style={{ boxShadow: "0 24px 48px -12px oklch(0 0 0 / 0.6), 0 4px 8px oklch(0 0 0 / 0.3)" }}
    >
      <div className="flex items-center gap-2.5 px-4 py-3 border-b border-border">
        <MagnifyingGlass size={14} className="text-text-subtle flex-none" />
        <input
          autoFocus
          role="combobox"
          aria-label="Search the vault"
          aria-expanded={flat.length > 0}
          aria-controls="vault-hits"
          aria-activedescendant={flat.length > 0 && status === "idle" ? `vault-hit-${activeIdx}` : undefined}
          value={query}
          onChange={(e) => {
            const v = e.target.value
            setQuery(v)
            onQueryChange(v)
          }}
          onKeyDown={onKey}
          placeholder="Search the vault…"
          className="min-w-0 flex-1 bg-transparent outline-none text-[14px] placeholder:text-text-subtle"
        />
        {status === "loading" && (
          <span className="text-[11px] text-text-subtle">searching…</span>
        )}
        <button
          type="button"
          aria-pressed={caseSensitive}
          aria-label="Match case"
          title="Match case"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setCaseSensitive((current) => !current)}
          className={
            "text-[10px] font-mono border rounded px-1.5 py-0.5 " +
            (caseSensitive ? "bg-accent-soft text-text border-accent/40" : "text-text-subtle border-border hover:text-text")
          }
        >
          Aa
        </button>
        <kbd className="text-[10px] font-mono text-text-subtle border border-border rounded px-1.5 py-0.5">esc</kbd>
      </div>

      <div
        ref={listRef}
        aria-busy={status === "loading"}
        className={
          "max-h-[min(420px,calc(82vh-100px))] overflow-y-auto py-1.5 transition-opacity " +
          (status === "loading" ? "opacity-60 pointer-events-none" : "")
        }
      >
        {!rootPath && (
          <EmptyState message="Open a vault to search its contents." />
        )}
        {rootPath && query.trim().length < MIN_QUERY && (
          <EmptyState message="Type at least 2 characters." />
        )}
        {rootPath && status === "error" && (
          <div role="alert" className="px-4 py-6 text-[12px] text-danger flex items-center gap-2">
            <Warning size={14} /> {error ?? "Search failed."}
          </div>
        )}
        {rootPath &&
          query.trim().length >= MIN_QUERY &&
          status === "idle" &&
          result &&
          result.hits.length === 0 && (
            <EmptyState
              message={`No matches in ${result.filesScanned.toLocaleString()} files.`}
            />
          )}
        <div role="listbox" id="vault-hits" aria-label="Matching lines">
          {groups.map((g, gi) => {
            const local = activeIdx - groupStarts[gi]
            return (
              <FileGroup
                key={g.path}
                group={g}
                flatIndex={flatIndex}
                activeLocal={local >= 0 && local < g.hits.length ? local : -1}
                onHover={setActiveIdx}
                onSelect={onSelect}
              />
            )
          })}
        </div>
        {result?.truncated && (
          <div className="px-4 py-2 text-[11px] text-text-subtle italic text-center">
            More results truncated — refine your query.
          </div>
        )}
      </div>
      <div className="px-4 py-2 text-[11px] text-text-subtle border-t border-border flex items-center gap-3">
        <span>
          <kbd className="font-mono">↑↓</kbd> navigate
        </span>
        <span>
          <kbd className="font-mono">Enter</kbd> open
        </span>
        {result && result.hits.length > 0 && (
          <span role="status" className="ml-auto">
            {result.hits.length} {result.hits.length === 1 ? "match" : "matches"} in{" "}
            {groups.length} {groups.length === 1 ? "file" : "files"}
          </span>
        )}
      </div>
    </div>
  )
}

/** Render counters, for the "arrow keys don't re-render every row" test. */
export const __renderCounts = { group: 0, row: 0 }

const FileGroup = memo(function FileGroup({
  group,
  flatIndex,
  activeLocal,
  onHover,
  onSelect,
}: {
  group: Group
  flatIndex: Map<SearchHit, number>
  /** Index of the highlighted hit within this group, or -1 when it is elsewhere. */
  activeLocal: number
  onHover: (i: number) => void
  onSelect: (h: SearchHit) => void
}) {
  __renderCounts.group++
  return (
    <div role="group" aria-label={group.rel || group.name} className="mb-1.5">
      <div className="px-3 pt-2 pb-1 flex items-center gap-1.5 text-[11px] text-text-subtle font-mono">
        <FileText size={11} className="flex-none" />
        <span className="truncate">{group.rel || group.name}</span>
        <span className="ml-auto">{group.hits.length}</span>
      </div>
      {group.hits.map((h, i) => (
        <HitRow
          key={`${h.path}:${h.line}:${h.colStart}`}
          hit={h}
          idx={flatIndex.get(h) ?? -1}
          active={i === activeLocal}
          onHover={onHover}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
})

const HitRow = memo(function HitRow({
  hit: h,
  idx,
  active,
  onHover,
  onSelect,
}: {
  hit: SearchHit
  idx: number
  active: boolean
  onHover: (i: number) => void
  onSelect: (h: SearchHit) => void
}) {
  __renderCounts.row++
  return (
    <div
      role="option"
      id={`vault-hit-${idx}`}
      aria-selected={active}
      data-hit-idx={idx}
      onMouseEnter={() => onHover(idx)}
      onMouseDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        onSelect(h)
      }}
      className={
        "mx-1.5 px-2.5 py-1 rounded-md text-[12.5px] cursor-pointer flex items-baseline gap-2.5 " +
        (active ? "bg-accent-soft text-text" : "text-text-muted hover:bg-accent-soft/50")
      }
    >
      <span className="font-mono text-[11px] text-text-subtle min-w-[3ch] text-right">
        {h.line}
      </span>
      <SnippetText snippet={h.snippet} start={h.colStart} end={h.colEnd} />
    </div>
  )
})

function SnippetText({
  snippet,
  start,
  end,
}: {
  snippet: string
  start: number
  end: number
}) {
  // Server is the source of truth on offsets, but a stray off-by-one here
  // would throw `String.slice` — clamp defensively.
  const s = Math.max(0, Math.min(snippet.length, start))
  const e = Math.max(s, Math.min(snippet.length, end))
  return (
    <span className="truncate">
      <span>{snippet.slice(0, s)}</span>
      <span className="bg-accent/30 text-text rounded-sm px-[1px]">{snippet.slice(s, e)}</span>
      <span>{snippet.slice(e)}</span>
    </span>
  )
}

function EmptyState({ message }: { message: string }) {
  return (
    <div className="px-4 py-6 text-[12px] text-text-subtle text-center">{message}</div>
  )
}

function relativePath(path: string, root: string | null): string {
  if (!root || !path.startsWith(root)) return path
  return path.slice(root.length).replace(/^[\\/]+/, "").replace(/\\/g, "/")
}
