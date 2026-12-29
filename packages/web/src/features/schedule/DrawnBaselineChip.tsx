import type { DrawnBaseline } from '@/hooks/useBaselines';

/**
 * Names a non-active baseline while its ghost bars are on the Gantt (ADR-1756 U2),
 * and says which baseline health still uses. `drawn` is null when there is nothing
 * to disambiguate; the live region stays mounted so the next message is announced.
 */
export function DrawnBaselineChip({
  drawn,
  onShowActive,
}: {
  drawn: DrawnBaseline | null;
  onShowActive: () => void;
}) {
  const name = drawn?.baseline?.name ?? '';
  const health = drawn?.activeBaseline
    ? `health uses ${drawn.activeBaseline.name}`
    : 'no active baseline';
  const text = !drawn
    ? ''
    : drawn.isError
      ? `Couldn't load ${name}`
      : drawn.isLoading
        ? `Loading ${name}…`
        : `Showing ${name} · ${health}`;
  const action =
    'inline-flex min-h-6 min-w-6 shrink-0 items-center rounded-control px-1.5 font-medium text-brand-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 [@media(pointer:coarse)]:min-h-11';
  return (
    <div
      data-testid={drawn ? 'drawn-baseline-chip' : undefined}
      className={
        drawn
          ? 'pointer-events-auto flex min-w-0 items-center gap-1 rounded-control border border-neutral-border bg-neutral-surface px-2 py-0.5 text-xs text-neutral-text-primary'
          : 'sr-only'
      }
    >
      {/* The chip truncates, so the full sentence stays reachable on `title`. */}
      <span aria-live="polite" className="min-w-0 truncate" title={text || undefined}>
        {text}
      </span>
      {drawn?.isError && (
        <button type="button" className={action} onClick={drawn.retry}>
          Retry
        </button>
      )}
      {drawn && (
        <button type="button" className={action} onClick={onShowActive}>
          {drawn.activeBaseline ? 'Show active baseline' : 'Hide baseline'}
        </button>
      )}
    </div>
  );
}
