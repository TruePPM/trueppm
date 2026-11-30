/**
 * The visual dot of a settings radio option (#4621). Purely presentational and
 * `aria-hidden`: the caller keeps the real control (a native `sr-only` radio, or
 * a `role="radio"` button) that carries the name, state and keyboard behavior.
 *
 * The inner dot is `neutral-text-inverse`, not white: `brand-primary` flips to a
 * light green in dark mode, where a white dot measures 2.3:1.
 */
export function RadioDot({ checked, className = '' }: { checked: boolean; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="radio-dot"
      className={[
        'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
        checked
          ? 'border-brand-primary bg-brand-primary'
          : 'border-neutral-border bg-neutral-surface',
        className,
      ].join(' ')}
    >
      {checked && <span className="h-1.5 w-1.5 rounded-full bg-neutral-text-inverse" />}
    </span>
  );
}
