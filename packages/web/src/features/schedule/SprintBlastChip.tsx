import { sprintBlastLabel } from './sprintBlastRadius';

/**
 * Hover-chain sprint counter (#480), floating over the bottom-right of the
 * Schedule split pane so it reads the same in both shells without shifting any
 * toolbar. `pointer-events-none`: it must never intercept a click or a drag.
 * The live region stays mounted so a newly appearing count is announced; it is
 * not `role="status"`, which would add a second status landmark to the page.
 */
export function SprintBlastChip({ count }: { count: number }) {
  return (
    <div aria-live="polite" className="pointer-events-none absolute bottom-4 right-4 z-20">
      {count > 0 && (
        <span
          data-testid="sprint-blast-chip"
          className="inline-block rounded-chip border border-neutral-border bg-neutral-surface px-2 py-1 text-xs font-medium text-neutral-text-primary"
        >
          {sprintBlastLabel(count)}
        </span>
      )}
    </div>
  );
}
