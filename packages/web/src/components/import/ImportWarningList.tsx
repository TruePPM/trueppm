import { WarningIcon } from '@/components/Icons';

/**
 * What an import did not carry over, or did on the user's behalf (unmatched
 * people, people created, a creation cap reached). Same notice pattern as the
 * CSV wizard's file-notice list: static descriptive content in a labelled
 * region, at-risk tone, never a live region (a polled re-render would
 * re-announce the whole list).
 */
export function ImportWarningList({
  warnings,
  label = 'Import notices',
}: {
  warnings: string[];
  label?: string;
}) {
  if (warnings.length === 0) return null;
  return (
    <section
      aria-label={label}
      className="flex flex-col gap-1 rounded-card border border-neutral-border bg-neutral-surface-raised p-3"
    >
      <h4 className="flex items-center gap-1.5 text-xs font-semibold text-semantic-at-risk">
        <WarningIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
        {label}
      </h4>
      <ul className="flex list-disc flex-col gap-1 pl-5 text-xs text-neutral-text-primary">
        {warnings.map((w, i) => (
          <li key={i}>{w}</li>
        ))}
      </ul>
    </section>
  );
}
