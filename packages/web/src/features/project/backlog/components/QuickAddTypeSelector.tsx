import { useId } from 'react';
import { QUICK_ADD_TYPES, type QuickAddType } from '../quickAddTypes';

/**
 * Segmented work-item type picker for the backlog quick-add (#2917). Native radios
 * (sr-only inside their labels, web-rule 175) so arrow keys move the selection and
 * the group is one tab stop.
 */
export function QuickAddTypeSelector({
  value,
  onChange,
  size = 'sm',
}: {
  value: QuickAddType;
  onChange: (next: QuickAddType) => void;
  /** `md` gives the 44px touch target used by the mobile sheet. */
  size?: 'sm' | 'md';
}) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label="Work item type"
      className="flex shrink-0 gap-0.5 rounded-control border border-neutral-border p-0.5"
    >
      {QUICK_ADD_TYPES.map((t) => (
        <label
          key={t.value}
          className={`flex cursor-pointer items-center justify-center whitespace-nowrap rounded-control px-2 text-xs font-medium focus-within:ring-2 focus-within:ring-brand-primary ${
            size === 'md' ? 'min-h-[44px] flex-1' : 'h-6'
          } ${
            value === t.value
              ? 'bg-neutral-surface-sunken font-semibold text-neutral-text-primary'
              : 'text-neutral-text-secondary hover:text-neutral-text-primary'
          }`}
        >
          <input
            type="radio"
            name={name}
            value={t.value}
            checked={value === t.value}
            onChange={() => onChange(t.value)}
            className="sr-only"
          />
          {t.label}
        </label>
      ))}
    </div>
  );
}
