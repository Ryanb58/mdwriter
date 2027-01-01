export function DateField({
  value, onChange, label,
}: { value: string; onChange: (v: string) => void; label: string }) {
  const dateOnly = value.slice(0, 10)
  return (
    <input
      type="date"
      aria-label={label}
      title={value}
      value={dateOnly}
      onChange={(e) => onChange(e.target.value ? e.target.value + value.slice(10) : "")}
      className="w-full text-[13px] font-mono rounded px-1.5 py-1 hover:bg-elevated focus:bg-elevated focus:ring-1 focus:ring-accent-soft transition-colors"
    />
  )
}
