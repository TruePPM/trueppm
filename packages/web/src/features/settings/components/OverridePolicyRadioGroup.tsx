import { useEdition } from '@/hooks/useEdition';

export type OverridePolicyId = 'suggest' | 'inherit' | 'enforce';

export interface OverridePolicyOption {
  id: OverridePolicyId;
  label: string;
  hint: string;
  /** ENFORCE is a TruePPM Enterprise hard lock (ADR-0107/ADR-0441). The option is
   *  omitted in the community edition and rendered as an ordinary, enabled option in
   *  the enterprise edition (rules 231/480). The server stores ENFORCE in either
   *  edition but degrades it to SUGGEST when no enterprise provider is registered. */
  enterprise: boolean;
}

interface OverridePolicyRadioGroupProps {
  /** Radio `name` — shared across every option so the group commits exclusively. */
  name: string;
  options: readonly OverridePolicyOption[];
  value: OverridePolicyId;
  onChange: (id: OverridePolicyId) => void;
}

/**
 * Suggest / Inherit / Enforce override-policy radio group, shared by the
 * workspace calendar and methodology settings pages (#3903). Every other
 * override policy uses a plain `<select>` via `InheritableSelectField`.
 *
 * The control owns the edition split (rule 480): in the community edition the
 * Enterprise-reserved option is omitted, not rendered disabled with a badge, and
 * a stored ENFORCE is displayed as SUGGEST, because SUGGEST is its effective value
 * there. Without that, a workspace that stored ENFORCE (via the API, or before a
 * downgrade) would render the group with nothing selected. In the enterprise
 * edition every option renders enabled and the stored value is shown as-is.
 */
export function OverridePolicyRadioGroup({
  name,
  options,
  value,
  onChange,
}: OverridePolicyRadioGroupProps) {
  const { edition } = useEdition();
  // Rule 231: an Enterprise-reserved option has no reachable control in the
  // community edition, so it is omitted rather than rendered disabled with a
  // badge (#4398).
  const community = edition === 'community';
  const visible = options.filter((opt) => !(opt.enterprise && community));
  // The server degrades a stored ENFORCE to SUGGEST in community, so show the
  // effective value rather than an unselected group.
  const shown: OverridePolicyId = community && value === 'enforce' ? 'suggest' : value;
  return (
    <div className="px-4 py-3 space-y-2">
      {visible.map((opt) => {
        const checked = shown === opt.id;
        return (
          <label
            key={opt.id}
            className="flex items-start gap-2.5 rounded-card p-2 group cursor-pointer hover:bg-neutral-surface-sunken"
          >
            <span
              className={[
                'mt-0.5 w-4 h-4 rounded-full border-2 shrink-0 flex items-center justify-center transition-colors',
                checked
                  ? 'border-brand-primary bg-brand-primary'
                  : 'border-neutral-border bg-neutral-surface',
              ].join(' ')}
              aria-hidden="true"
            >
              {checked && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
            </span>
            <input
              type="radio"
              name={name}
              value={opt.id}
              checked={checked}
              onChange={() => onChange(opt.id)}
              className="sr-only"
            />
            <span className="flex flex-col">
              <span className="text-[13px] font-medium text-neutral-text-primary">
                {opt.label}
              </span>
              <span className="text-[12px] text-neutral-text-secondary">{opt.hint}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}
