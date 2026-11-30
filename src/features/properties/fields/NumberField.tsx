import { useRef, useState } from "react"
import { formatYamlNumber } from "../../../lib/doc"

/** Text that reads back from YAML as the same number (`parseScalar`'s forms). */
const NUMERIC = /^-?\d+(?:\.\d+)?$/

/**
 * Committable: numeric text whose value is finite. ~309+ digits parse to
 * `Infinity`, which YAML can only store as `null` (C2-F2), so those stay a
 * draft (shown invalid) instead.
 */
function committable(t: string): boolean {
  return NUMERIC.test(t) && Number.isFinite(Number(t))
}

/**
 * Numeric property editor. Holds the typed text as a local draft so transient
 * states — `""`, `-`, `1.`, `-0.` — can be typed without being written as
 * `0` or `NaN` (4.C2). Only text that round-trips as a number is committed;
 * clearing the field commits `null`. A plain text input with a decimal
 * keypad, because `type="number"` reports `""` for `-` and `1.` and so can't
 * tell "cleared" from "mid-typing".
 */
export function NumberField({
  value, label, onChange,
}: { value: number | null; label?: string; onChange: (v: number | null) => void }) {
  const [draft, setDraft] = useState(() => format(value))
  // The value this field last wrote. A prop that differs from it is an
  // external change (raw edit, AI apply, undo) and replaces the draft.
  const lastWritten = useRef<number | null>(value)
  const [seenValue, setSeenValue] = useState(value)
  if (value !== seenValue) {
    setSeenValue(value)
    if (value !== lastWritten.current) {
      lastWritten.current = value
      setDraft(format(value))
    }
  }

  function change(text: string) {
    setDraft(text)
    const t = text.trim()
    let next: number | null
    if (t === "") next = null
    else if (committable(t)) next = Number(t)
    else return // transient or invalid — keep the draft, write nothing
    lastWritten.current = next
    onChange(next)
  }

  const invalid = draft.trim() !== "" && !committable(draft.trim())

  return (
    <input
      type="text"
      inputMode="decimal"
      value={draft}
      placeholder="Empty"
      aria-label={label}
      aria-invalid={invalid ? true : undefined}
      onChange={(e) => change(e.target.value)}
      // Leaving the field drops any uncommitted transient text.
      onBlur={() => setDraft(format(lastWritten.current))}
      className="w-full text-[13px] font-mono rounded px-1.5 py-1 hover:bg-elevated focus:bg-elevated focus:ring-1 focus:ring-accent-soft placeholder:text-text-subtle transition-colors"
    />
  )
}

// Same exponent-free digits the YAML line gets, so a committed 0.0000001
// doesn't redisplay as the uncommittable `1e-7` on blur / external change.
function format(v: number | null): string {
  return v === null ? "" : formatYamlNumber(v)
}
