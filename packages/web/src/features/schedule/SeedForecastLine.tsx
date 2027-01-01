import { useEffect, useState } from 'react';
import { useMonteCarloResult } from '@/hooks/useMonteCarloResult';
import { fmtUtcMedium } from '@/lib/formatUtcDate';

/** How often to ask for the forecast while it is being computed. */
export const FIRST_FORECAST_POLL_MS = 3_000;
/** How long to say "computing" before admitting it has not arrived. */
export const FIRST_FORECAST_WAIT_MS = 120_000;

/** Milliseconds left of the wait, counted from when the template was applied. */
function waitLeft(completedAt: string | null): number {
  const from = completedAt === null ? Number.NaN : Date.parse(completedAt);
  const elapsed = Number.isFinite(from) ? Math.max(0, Date.now() - from) : 0;
  return Math.max(0, FIRST_FORECAST_WAIT_MS - elapsed);
}

interface SeedForecastLineProps {
  projectId: string;
  /** When the apply finished, so a page opened later does not start the wait again. */
  completedAt: string | null;
}

/**
 * The forecast the template preview promised: on its way, arrived, or not coming (#5650).
 *
 * Rendered only when the server recorded `result_summary.first_forecast`, which it does
 * when it has committed to running one. The run follows the schedule recalculation, so
 * this asks for it on a short interval rather than waiting for the page's next refresh.
 * Ends on a timer because a worker that died reports nothing.
 */
export function SeedForecastLine({ projectId, completedAt }: Readonly<SeedForecastLineProps>) {
  const { data, refetch } = useMonteCarloResult(projectId);
  const p80 = data?.p80 ?? null;
  const [gaveUp, setGaveUp] = useState(() => waitLeft(completedAt) === 0);
  const waiting = p80 === null && !gaveUp;

  useEffect(() => {
    if (!waiting) return;
    const poll = setInterval(() => refetch?.(), FIRST_FORECAST_POLL_MS);
    const stop = setTimeout(() => setGaveUp(true), waitLeft(completedAt));
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
    // `refetch` is a new function on every render; restarting the timers with it would
    // push both of them back each time the query settles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, completedAt, projectId]);

  return (
    <p
      role="status"
      data-testid="seed-banner-forecast"
      className="mt-0.5 text-xs text-neutral-text-secondary"
    >
      {p80 !== null
        ? `First forecast: P80 finish ${fmtUtcMedium(p80)}.`
        : waiting
          ? 'Computing the first forecast…'
          : 'The first forecast has not arrived. You can run it from the Forecast page.'}
    </p>
  );
}
