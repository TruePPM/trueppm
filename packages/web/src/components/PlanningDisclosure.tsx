import { useId, useState, type ReactNode } from 'react';

export interface PlanningDisclosureProps {
  label: string;
  /** What is inside, shown beside the label while closed so nothing folded is a secret. */
  summary?: string;
  className?: string;
  testId?: string;
  /** Called only while open, so a folded section's queries never fire. */
  children: () => ReactNode;
}

/**
 * The one fold for planning detail on a surface contributors share (web rule 507, #2863).
 *
 * Starts closed. The caller decides WHETHER to fold with `foldsPlanningDetail`; this
 * component only draws it, so every surface folds the same way.
 */
export function PlanningDisclosure({
  label,
  summary,
  className,
  testId,
  children,
}: PlanningDisclosureProps) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <div data-testid={testId} className={className}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full items-center gap-2 rounded-chip text-left text-xs font-semibold uppercase tracking-widest text-neutral-text-secondary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
      >
        <span
          aria-hidden="true"
          className={`inline-block w-2 motion-safe:transition-transform ${open ? 'rotate-90' : ''}`}
        >
          ▶
        </span>
        {label}
        {!open && summary && (
          <span className="truncate font-normal normal-case tracking-normal">· {summary}</span>
        )}
      </button>
      <div id={bodyId} hidden={!open}>
        {open && children()}
      </div>
    </div>
  );
}
