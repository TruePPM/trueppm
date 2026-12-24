import type { ReactNode } from 'react';

interface Props {
  /** Radio group name; cards sharing it are one choice. */
  group: string;
  value: string;
  checked: boolean;
  onSelect: () => void;
  disabled?: boolean;
  children: ReactNode;
}

/** A native radio dressed as a card, so arrow keys, focus and the group name come from the browser. */
export function ChoiceCard({ group, value, checked, onSelect, disabled, children }: Props) {
  return (
    <label
      className={
        'relative flex min-h-[44px] gap-3 rounded-card border p-4 focus-within:ring-2 focus-within:ring-brand-primary focus-within:ring-offset-1 ' +
        (disabled ? 'cursor-not-allowed ' : 'cursor-pointer ') +
        (checked
          ? 'border-brand-primary bg-brand-primary/10'
          : 'border-neutral-border bg-neutral-surface hover:bg-neutral-surface-sunken')
      }
    >
      <input
        type="radio"
        name={group}
        value={value}
        checked={checked}
        onChange={onSelect}
        disabled={disabled}
        className="mt-0.5 h-4 w-4 shrink-0 accent-brand-primary focus:outline-none"
      />
      <span className="flex min-w-0 flex-1 flex-col gap-1">{children}</span>
    </label>
  );
}
