type SettingsToggleProps = {
  checked: boolean
  label: string
  onChange: (checked: boolean) => void
}

export default function SettingsToggle({ checked, label, onChange }: SettingsToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="flex min-h-[52px] w-full items-center justify-between gap-4 rounded-xl px-3 text-left outline-none transition-colors hover:bg-[var(--theme-hover)] active:bg-[var(--theme-active)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--theme-accent-muted-text)]"
      onClick={() => onChange(!checked)}
    >
      <span className="min-w-0 text-sm font-medium text-[var(--theme-text-soft)]">{label}</span>
      <span
        // Off is a pale track with a 3:1 outline: visible in both themes
        // without a fill that could read as on.
        className={`settings-switch relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors ${
          checked ? 'bg-[var(--theme-accent)]' : 'settings-switch-off'
        }`}
        aria-hidden="true"
      >
        <span
          className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-[#ffffff] shadow-sm transition-transform ${
            checked ? 'translate-x-5' : 'translate-x-0'
          }`}
        />
      </span>
    </button>
  )
}
