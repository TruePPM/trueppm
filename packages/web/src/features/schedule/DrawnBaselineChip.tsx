import type { DrawnBaseline } from '@/hooks/useBaselines';

/**
 * Names a non-active baseline while its ghost bars are on the Gantt (ADR-1756 U2),
 * and says which baseline health still uses. The host renders it only then: with
 * the active baseline drawn there is nothing to disambiguate.
 */
export function DrawnBaselineChip({
  drawn,
  onShowActive,
}: {
  drawn: DrawnBaseline;
  onShowActive: () => void;
}) {
  const name = drawn.baseline?.name ?? '';
  const health = drawn.activeBaseline
    ? `health uses ${drawn.activeBaseline.name}`
    : 'no active baseline';
  const text = drawn.isError
    ? `Couldn't load ${name}`
    : drawn.isLoading
      ? `Loading ${name}…`
      : `Showing ${name} · ${health}`;
  const action =
    'shrink-0 rounded-control px-1.5 font-medium text-brand-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary';
  return (
    <div
      data-testid="drawn-baseline-chip"
      className="pointer-events-auto flex min-w-0 items-center gap-1 rounded-control border border-neutral-border bg-neutral-surface px-2 py-0.5 text-xs text-neutral-text-primary"
    >
      {/* The chip truncates and the legend beside it does not, so the full
          sentence has to stay reachable on the truncated node. */}
      <span role="status" className="min-w-0 truncate" title={text} aria-label={text}>
        {text}
      </span>
      {drawn.isError && (
        <button type="button" className={action} onClick={drawn.retry}>
          Retry
        </button>
      )}
      <button type="button" className={action} onClick={onShowActive}>
        {drawn.activeBaseline ? 'Show active baseline' : 'Hide baseline'}
      </button>
    </div>
  );
}
