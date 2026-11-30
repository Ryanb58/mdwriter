export function StringField({
  value, autoFocus, label, onChange,
}: { value: string; autoFocus?: boolean; label?: string; onChange: (v: string) => void }) {
  return (
    <input
      value={value}
      autoFocus={autoFocus}
      placeholder="Empty"
      aria-label={label}
      onChange={(e) => onChange(e.target.value)}
      className="w-full text-[13px] rounded px-1.5 py-1 hover:bg-elevated focus:bg-elevated focus:ring-1 focus:ring-accent-soft placeholder:text-text-subtle transition-colors"
    />
  )
}
