import { useId, useState } from 'react';
import axios from 'axios';
import { Button } from '@/components/Button';
import { useRetryCountdown } from '@/hooks/useRetryCountdown';
import { useScheduleDerivation } from '@/hooks/useScheduleDerivation';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import type { Task } from '@/types';
import { SensitivityList } from '../SensitivityList';

const FOCUS =
  'rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

export interface SavedForecastDriversProps {
  projectId: string;
  /** Joined by id for each driver's name. */
  tasks: Task[];
}

/**
 * "What drives the P80 date" — the server's derivation of the saved forecast's P80
 * (ADR-0218), behind a disclosure that fetches only when opened.
 *
 * It names its own source: the derivation describes the last saved forecast, never an
 * unsaved figure shown beside it.
 */
export function SavedForecastDrivers({ projectId, tasks }: SavedForecastDriversProps) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const { data, error, isFetching, refetch } = useScheduleDerivation(projectId, 'p80', open);
  const { throttled, countdown } = useRetryCountdown(error);
  const { formatInstant } = useUserDateFormat();
  const notRun = axios.isAxiosError(error) && error.response?.status === 404;
  const waiting = countdown > 0 || isFetching;

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((o) => !o)}
        className={`min-h-11 text-sm font-medium text-brand-primary ${FOCUS}`}
      >
        {open ? 'Hide what drives the P80 date' : 'What drives the P80 date?'}
      </button>
      <div id={bodyId} hidden={!open} className="space-y-2">
        {open &&
          (data ? (
            <>
              <p className="text-xs text-neutral-text-secondary">
                From the saved forecast of {formatInstant(data.last_run_at)}
                {data.value ? ` (P80 ${fmtUtcMedium(data.value)})` : ''}. A what-if never changes
                it.
                {data.forecast_staleness === 'project_changed' &&
                  ' The plan has changed since it ran.'}{' '}
                The higher the percentage, the more that task moves the finish.
              </p>
              <SensitivityList
                sensitivity={data.drivers.map((d) => ({ taskId: d.task_id, index: d.index }))}
                tasks={tasks}
              />
            </>
          ) : notRun ? (
            <p className="text-sm text-neutral-text-secondary">
              This project has no saved forecast yet. Run one from the Schedule to see which tasks
              drive the P80 date.
            </p>
          ) : error ? (
            <div role="alert" className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-neutral-text-secondary">
                {throttled
                  ? 'Too many requests came in at once.'
                  : "Couldn't load what drives the P80 date."}
              </p>
              <Button
                variant="secondary"
                className="min-h-11 aria-disabled:cursor-not-allowed aria-disabled:text-neutral-text-secondary"
                aria-disabled={waiting}
                onClick={() => {
                  if (!waiting) void refetch();
                }}
              >
                {countdown > 0 ? `Try again in ${countdown} s` : 'Try again'}
              </Button>
            </div>
          ) : (
            <div role="status" aria-label="Loading what drives the P80 date…" className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  aria-hidden="true"
                  className="h-4 w-full rounded bg-neutral-surface-sunken motion-safe:animate-pulse"
                />
              ))}
            </div>
          ))}
      </div>
    </div>
  );
}
