import { useState } from "react"
import { inferType, type PropertyType } from "./inferType"
import { validatePropertyKey } from "../../lib/doc"
import { StringField } from "./fields/StringField"
import { NumberField } from "./fields/NumberField"
import { BooleanField } from "./fields/BooleanField"
import { DateField } from "./fields/DateField"
import { ListField } from "./fields/ListField"
import { NestedField } from "./fields/NestedField"
import { X } from "@phosphor-icons/react"

type EditorKind = Exclude<PropertyType, "null">

/**
 * Which editor to show. Once the user has edited the value through an editor,
 * that editor is kept for as long as the value stays compatible with it — so
 * typing `2026-11-29` into a text field doesn't swap it for a date picker,
 * and clearing a number or a date doesn't swap it for a text field (4.C2).
 * An incompatible value (e.g. an external edit that turned a date into a
 * list) always wins over the lock.
 */
function resolveKind(inferred: PropertyType, lock: EditorKind | null, value: unknown): EditorKind {
  if (lock === "string" && (inferred === "string" || inferred === "date" || inferred === "null")) return "string"
  if (lock === "number" && (inferred === "number" || inferred === "null")) return "number"
  if (lock === "date" && (inferred === "date" || inferred === "null" || value === "")) return "date"
  return inferred === "null" ? "string" : inferred
}

/**
 * One frontmatter property: an editable `key` on the left and a
 * type-appropriate value editor on the right. Both the label and the value
 * are human-editable and write straight back to the document's YAML.
 */
export function PropertyField({
  name, value, existingKeys = [], onChange, onRename, onRemove,
}: {
  name: string
  value: unknown
  /** All keys in the frontmatter, for duplicate detection on rename. */
  existingKeys?: readonly string[]
  onChange: (v: unknown) => void
  onRename: (next: string) => void
  onRemove: () => void
}) {
  const [lock, setLock] = useState<EditorKind | null>(null)
  const kind = resolveKind(inferType(value), lock, value)
  const edit = (v: unknown) => {
    if (lock !== kind) setLock(kind)
    onChange(v)
  }

  // A single child slot whose element type depends only on `kind`, so the
  // same input stays mounted (and focused) while the value changes.
  let editor: React.ReactNode
  switch (kind) {
    case "string":
      editor = <StringField value={typeof value === "string" ? value : ""} label={`${name} value`} onChange={edit} />
      break
    case "number":
      editor = <NumberField value={typeof value === "number" ? value : null} label={`${name} value`} onChange={edit} />
      break
    case "boolean":
      editor = <BooleanField value={value as boolean} onChange={edit} />
      break
    case "date":
      editor = <DateField label={`${name} value`} value={typeof value === "string" ? value : ""} onChange={edit} />
      break
    case "list":
      editor = <ListField value={value as unknown[]} onChange={edit} />
      break
    case "nested":
      editor = <NestedField value={value} />
      break
  }

  return (
    <div className="group grid grid-cols-[minmax(72px,34%)_1fr_auto] items-center gap-2">
      <KeyLabel name={name} existingKeys={existingKeys} onRename={onRename} />
      <div className="min-w-0">{editor}</div>
      <button
        onClick={onRemove}
        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-text-subtle hover:text-danger transition-[opacity,color] duration-150 p-1 -m-1 rounded"
        title={`Remove "${name}"`}
        aria-label={`Remove ${name}`}
      >
        <X size={11} weight="bold" />
      </button>
    </div>
  )
}

/**
 * The property key — click to rename. Enter commits, Escape cancels. An
 * invalid or duplicate name shows an inline message; Enter is refused and
 * blur reverts to the old name, so no unparseable YAML is written.
 */
function KeyLabel({
  name, existingKeys, onRename,
}: { name: string; existingKeys: readonly string[]; onRename: (next: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(name)
  const next = draft.trim()
  const error = editing && next !== name ? validatePropertyKey(next, existingKeys, name) : null

  function begin() {
    setDraft(name)
    setEditing(true)
  }
  function commit(fromBlur: boolean) {
    if (error) {
      if (fromBlur) setEditing(false)
      return
    }
    setEditing(false)
    if (next !== name) onRename(next)
  }

  if (editing) {
    return (
      <div className="min-w-0 flex flex-col gap-0.5">
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => commit(true)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === "Enter") { e.preventDefault(); commit(false) }
            if (e.key === "Escape") { e.preventDefault(); setEditing(false) }
          }}
          aria-label="Property name"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `prop-key-err-${name}` : undefined}
          className={[
            "min-w-0 text-[12px] font-medium text-text bg-elevated border rounded px-1.5 py-1 focus-visible:outline-none focus-visible:ring-1",
            error ? "border-danger focus-visible:ring-danger" : "border-border-strong focus-visible:ring-accent",
          ].join(" ")}
        />
        {error && (
          <span id={`prop-key-err-${name}`} role="alert" className="text-[11px] text-danger leading-snug">
            {error}
          </span>
        )}
      </div>
    )
  }
  return (
    <button
      type="button"
      onClick={begin}
      title={`${name} — click to rename`}
      className="min-w-0 truncate text-left text-[12px] font-medium text-text-muted hover:text-text rounded px-1.5 py-1 -mx-1.5 hover:bg-elevated/60 transition-colors cursor-text"
    >
      {name}
    </button>
  )
}
