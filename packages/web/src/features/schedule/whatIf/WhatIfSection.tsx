import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import axios from 'axios';
import { Button } from '@/components/Button';
import { useAfterRecalculation } from '@/hooks/useAfterRecalculation';
import { useDurationWhatIf, type DurationWhatIfRun } from '@/hooks/useDurationWhatIf';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useRetryCountdown } from '@/hooks/useRetryCountdown';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import type { MonteCarloWhatIfResponse } from '@/api/types';
import type { Task } from '@/types';
import { SavedForecastDrivers } from '../derivation/SavedForecastDrivers';
import { ForecastBasisHelp } from '../ForecastBasisHelp';
import {
  DEFAULT_SHIFT_DAYS,
  externalInputsCaveat,
  hasUnmovedDateChange,
  parseChange,
  whatIfRows,
  whatIfSentence,
  workingDays,
  type ChangeKind,
} from './whatIfModel';

/** A run small enough to finish on a server that stopped the full one at its time budget. */
const REDUCED_SIMULATIONS = 200;

const FIELD =
  'h-11 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

export interface WhatIfSectionProps {
  projectId: string;
  task: Pick<Task, 'id' | 'name' | 'duration'>;
  /** The project's tasks, to name the ones behind the saved forecast. */
  tasks: Task[];
}

/**
 * "Downstream" — what a different duration for this one task would do to the project
 * finish (#3899), directly below "Why critical" in the Schedule task drawer.
 *
 * Every figure is the server's; nothing is saved, so it is offered in Read mode and to
 * every project member, which is who the endpoint admits. That is deliberate: the
 * answer holds forecast dates a Viewer already reads, no velocity figure (ADR-0104),
 * and never becomes the shared forecast, which is what the Scheduler floor on running
 * one protects.
 *
 * It runs only on request, because one answer costs two simulations inside the
 * request. Mount it with `key={task.id}` so an answer never outlives its task.
 */
export function WhatIfSection({ projectId, task, tasks }: WhatIfSectionProps) {
  const headingId = useId();
  const formId = useId();
  const daysId = useId();
  const errorId = useId();
  const daysRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ChangeKind>('longer');
  const [days, setDays] = useState(String(DEFAULT_SHIFT_DAYS));
  const [entryError, setEntryError] = useState<string | null>(null);
  const [run, setRun] = useState<DurationWhatIfRun | null>(null);
  const [planMoved, setPlanMoved] = useState(false);
  const online = useOnlineStatus();

  const { data, error, isFetching } = useDurationWhatIf(projectId, task.id, run);
  const { throttled, countdown, ready } = useRetryCountdown(error);

  // An answer about a plan that has since moved is flagged, never silently rerun:
  // each run spends a small rate limit the user should be spending.
  useAfterRecalculation(() => {
    if (run) setPlanMoved(true);
  });

  const blocked = isFetching || countdown > 0;

  const start = (change: DurationWhatIfRun['change'], simulations?: number) => {
    setPlanMoved(false);
    setRun((prev) => ({ id: (prev?.id ?? 0) + 1, change, simulations }));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (blocked) return;
    const parsed = parseChange(kind, days);
    if ('error' in parsed) {
      setEntryError(parsed.error);
      daysRef.current?.focus();
      return;
    }
    setEntryError(null);
    start(parsed.change);
  };

  const changeKind = (next: ChangeKind) => {
    // An amount to add and a whole duration are different numbers, so crossing
    // between them reseeds the field instead of reusing a figure that now lies.
    if ((next === 'exactly') !== (kind === 'exactly')) {
      setDays(String(next === 'exactly' ? task.duration : DEFAULT_SHIFT_DAYS));
    }
    setKind(next);
    setEntryError(null);
  };

  const timedOut =
    axios.isAxiosError<{ code?: string }>(error) &&
    error.response?.data?.code === 'simulation_time_exceeded';
  const failure = throttled
    ? 'This takes a lot of computing, and too many requests came in at once.'
    : timedOut
      ? 'The simulation took too long and was stopped.'
      : (describeWriteRefusal(error, "Couldn't work out the effect.")?.message ?? null);

  return (
    <section aria-labelledby={headingId} className="space-y-2" data-testid="what-if-section">
      <h3 id={headingId} className="text-sm font-semibold text-neutral-text-primary">
        Downstream
      </h3>
      <p className="text-sm text-neutral-text-secondary">
        See how a different duration for this task would move the project finish. Nothing is saved.
      </p>
      <Button
        variant="secondary"
        className="min-h-11"
        aria-expanded={open}
        aria-controls={formId}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? 'Close what-if' : 'What if the duration changes?'}
      </Button>

      <div id={formId} hidden={!open} className="space-y-3">
        <form onSubmit={submit} noValidate className="space-y-2">
          <p className="text-sm text-neutral-text-secondary">
            Planned duration: {workingDays(task.duration)}.
          </p>
          <div className="flex flex-wrap items-center gap-2 text-sm text-neutral-text-primary">
            <span>What if it runs</span>
            <select
              aria-label="Kind of change"
              value={kind}
              onChange={(e) => changeKind(e.target.value as ChangeKind)}
              className={FIELD}
            >
              <option value="longer">longer by</option>
              <option value="shorter">shorter by</option>
              <option value="exactly">exactly</option>
            </select>
            <input
              id={daysId}
              ref={daysRef}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={days}
              onChange={(e) => {
                setDays(e.target.value);
                setEntryError(null);
              }}
              aria-invalid={entryError !== null}
              aria-describedby={entryError ? errorId : undefined}
              className={`${FIELD} w-20 tppm-mono`}
            />
            <label htmlFor={daysId}>working days</label>
            <Button
              type="submit"
              variant="secondary"
              className="min-h-11 aria-disabled:cursor-not-allowed aria-disabled:text-neutral-text-secondary"
              aria-disabled={blocked}
            >
              {isFetching
                ? 'Working…'
                : countdown > 0
                  ? `Try again in ${countdown} s`
                  : 'See the effect'}
            </Button>
          </div>
          {entryError && (
            <p id={errorId} role="alert" className="text-sm text-semantic-critical">
              {entryError}
            </p>
          )}
        </form>

        {/* One region for the whole run, mounted from the start so its first text is
            announced: pending, then the answer, then "ready" after a throttle. */}
        <p
          role="status"
          className="text-[15px] leading-normal text-neutral-text-primary empty:sr-only"
        >
          {isFetching
            ? online
              ? 'Simulating the project with and without the change. This can take several seconds.'
              : "You're offline. This needs a connection."
            : data
              ? whatIfSentence(task.name, data)
              : ready
                ? 'Ready to try again.'
                : ''}
        </p>

        {isFetching && online && <ResultSkeleton />}

        {!isFetching && error && (
          <div role="alert" className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-neutral-text-secondary">
              {online ? failure : "You're offline. This needs a connection."}
            </p>
            {timedOut && run && (
              <Button
                variant="secondary"
                className="min-h-11"
                onClick={() => start(run.change, REDUCED_SIMULATIONS)}
              >
                Try with {REDUCED_SIMULATIONS} simulations
              </Button>
            )}
          </div>
        )}

        {!isFetching && data && (
          <WhatIfResult data={data} planMoved={planMoved}>
            <SavedForecastDrivers projectId={projectId} tasks={tasks} />
          </WhatIfResult>
        )}
      </div>
    </section>
  );
}

function WhatIfResult({
  data,
  planMoved,
  children,
}: {
  data: MonteCarloWhatIfResponse;
  planMoved: boolean;
  children: ReactNode;
}) {
  const caveat = externalInputsCaveat(data.external_inputs);
  return (
    <div className="space-y-2">
      <p role="status" className="text-sm text-neutral-text-primary empty:sr-only">
        {planMoved
          ? 'The schedule changed after this what-if ran. Run it again for current dates.'
          : ''}
      </p>
      <div className="flex items-center gap-1">
        <h4 className="text-xs font-semibold text-neutral-text-secondary">Project finish</h4>
        <ForecastBasisHelp />
      </div>
      <table className="w-full text-left text-xs">
        <caption className="sr-only">Project finish now and with the change</caption>
        <thead className="text-neutral-text-secondary">
          <tr className="border-b border-neutral-border">
            <td className="py-1 pr-2" />
            <th scope="col" className="py-1 pr-2 font-medium">
              Now
            </th>
            <th scope="col" className="py-1 pr-2 font-medium">
              What if
            </th>
            <th scope="col" className="py-1 font-medium">
              Change
            </th>
          </tr>
        </thead>
        <tbody>
          {whatIfRows(data).map((row) => (
            <tr key={row.key} className="border-b border-neutral-border align-top">
              <th scope="row" className="py-2 pr-2 font-semibold text-neutral-text-primary">
                {row.label}
                <span className="block font-normal text-neutral-text-secondary">{row.meaning}</span>
              </th>
              <td className="py-2 pr-2 tppm-mono text-neutral-text-primary">{row.now ?? '—'}</td>
              <td className="py-2 pr-2 tppm-mono text-neutral-text-primary">{row.whatIf ?? '—'}</td>
              <td className="py-2 tppm-mono text-neutral-text-primary">{row.shift}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-neutral-text-secondary">
        cal d = calendar days.{' '}
        {hasUnmovedDateChange(data) &&
          'The start of a day counts as the end of the working day before it, so a date can differ here without a change. '}
        {data.n_simulations.toLocaleString('en-US')} simulations each. “Now” is simulated again for
        this comparison, so it can differ slightly from the saved forecast.
      </p>
      {caveat && <p className="text-xs text-neutral-text-secondary">{caveat}</p>}
      <p className="text-xs text-neutral-text-secondary">
        Nothing was saved. Only this task’s duration was changed. To make it real, edit the task’s
        duration.
      </p>
      {children}
    </div>
  );
}

function ResultSkeleton() {
  return (
    <div aria-hidden="true" className="space-y-2">
      {[0, 1, 2, 3].map((i) => (
        <div
          key={i}
          className="h-8 w-full rounded bg-neutral-surface-sunken motion-safe:animate-pulse"
        />
      ))}
    </div>
  );
}
