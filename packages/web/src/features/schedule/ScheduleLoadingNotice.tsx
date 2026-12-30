import { SLIM_ROW_HINT_ID, type LinksState } from './linksState';

/**
 * What the Schedule has not loaded yet (#3382). An overlay, so nothing shifts when
 * it leaves; the live region stays mounted so its text is announced.
 */
export function ScheduleLoadingNotice({
  slim,
  linksState,
  onRetryLinks,
}: {
  slim: boolean;
  linksState: LinksState;
  onRetryLinks?: () => void;
}) {
  const loading =
    linksState === 'loading'
      ? 'Loading dependencies. Links will appear when they arrive.'
      : slim
        ? 'Loading task details.'
        : null;
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-20 z-40 flex justify-center px-4"
    >
      {slim && (
        <span id={SLIM_ROW_HINT_ID} className="sr-only">
          Task details are loading. Editing is unavailable until they arrive.
        </span>
      )}
      {linksState === 'error' ? (
        <div
          className="pointer-events-auto flex items-center gap-3 rounded-md border
            border-neutral-border bg-neutral-surface-raised px-3 py-1 text-sm text-neutral-text-primary"
          data-testid="schedule-links-error"
        >
          <span>Couldn&apos;t load dependencies. Tasks are shown without links.</span>
          <button
            type="button"
            onClick={onRetryLinks}
            className="min-h-11 px-2 font-medium text-brand-primary focus:outline-none
              focus-visible:ring-2 focus-visible:ring-brand-primary"
          >
            Retry
          </button>
        </div>
      ) : (
        loading && (
          <span
            className="rounded-md border border-neutral-border bg-neutral-surface-raised px-3 py-1
              text-sm text-neutral-text-secondary"
            data-testid="schedule-loading-notice"
          >
            {loading}
          </span>
        )
      )}
    </div>
  );
}
