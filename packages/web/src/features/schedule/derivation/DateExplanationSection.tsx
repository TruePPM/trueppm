import { useId, useState } from 'react';
import axios from 'axios';
import { Button } from '@/components/Button';
import { useAfterRecalculation } from '@/hooks/useAfterRecalculation';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useRetryCountdown } from '@/hooks/useRetryCountdown';
import { useDateDerivation } from '@/hooks/useScheduleDerivation';
import type { ScheduleCpmDerivation, ScheduleCpmQuantity } from '@/api/types';
import type { Task } from '@/types';
import {
  contributionFacts,
  contributionLabel,
  contributionSource,
  dateQuestions,
  derivationValue,
  passText,
} from './dateDerivationModel';

const FOCUS =
  'rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

export interface DateExplanationSectionProps {
  projectId: string;
  task: Task;
  /** The schedule's rows: a linked task among them can be opened. */
  tasks: Task[];
  onOpenTask?: (taskId: string) => void;
}

/**
 * "Why these dates" — the server's derivation of one of this task's computed values
 * (ADR-0218), in the Schedule task drawer (#3460, #1778).
 *
 * It explains the value as it computes now, not how it came to move: nothing here knows
 * what the date was before. Asking costs a full CPM pass on the server, so it only
 * happens on a click.
 */
export function DateExplanationSection({
  projectId,
  task,
  tasks,
  onOpenTask,
}: DateExplanationSectionProps) {
  const headingId = useId();
  const [asked, setAsked] = useState<ScheduleCpmQuantity | null>(null);
  const [outOfDate, setOutOfDate] = useState(false);
  const { data, error, isFetching, refetch } = useDateDerivation(projectId, task.id, asked);
  const { throttled, countdown, ready } = useRetryCountdown(error);
  const online = useOnlineStatus();
  const waiting = countdown > 0 || isFetching;
  const questions = dateQuestions(task);
  const label = questions.find((q) => q.quantity === asked)?.label;

  // A recalculation flags the answer; it never spends another request by itself.
  useAfterRecalculation(() => {
    if (data) setOutOfDate(true);
  });

  const ask = (quantity: ScheduleCpmQuantity) => {
    setOutOfDate(false);
    setAsked(quantity === asked ? null : quantity);
  };

  const again = () => {
    if (waiting) return;
    setOutOfDate(false);
    void refetch();
  };

  const retryButton = (text: string) => (
    <Button
      variant="secondary"
      className="min-h-11 aria-disabled:cursor-not-allowed aria-disabled:text-neutral-text-secondary"
      aria-disabled={waiting}
      onClick={again}
    >
      {countdown > 0 ? `Try again in ${countdown} s` : text}
    </Button>
  );

  return (
    <section aria-labelledby={headingId} className="space-y-2" data-testid="date-explanation">
      <h3 id={headingId} className="text-sm font-semibold text-neutral-text-primary">
        Why these dates
      </h3>
      <p className="text-xs text-neutral-text-secondary">
        See what sets a value as the plan stands now. It does not show what the value was before.
      </p>
      <div role="group" aria-label="Explain" className="flex flex-wrap gap-2">
        {questions.map((q) => (
          <Button
            key={q.quantity}
            variant={q.quantity === asked ? 'primary' : 'secondary'}
            size="sm"
            className="min-h-11"
            aria-pressed={q.quantity === asked}
            onClick={() => ask(q.quantity)}
          >
            {q.label}
          </Button>
        ))}
      </div>
      {/* One stable region announces that an answer arrived, not the whole chain. */}
      <p className="sr-only" role="status">
        {data && !isFetching ? `${label} explained.` : ''}
        {throttled && ready ? 'Ready to try again.' : ''}
      </p>
      {asked !== null &&
        (error ? (
          <div role="alert" className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-neutral-text-secondary">
              {errorText(error, throttled, online)}
            </p>
            {!isNotCalculated(error) && retryButton('Try again')}
          </div>
        ) : data ? (
          <div className="space-y-2">
            {outOfDate && (
              <div className="flex flex-wrap items-center gap-2">
                <p role="status" className="text-sm text-neutral-text-secondary">
                  The schedule changed after this was worked out.
                </p>
                {retryButton('Explain again')}
              </div>
            )}
            <Answer
              data={data}
              label={label ?? ''}
              tasks={tasks}
              onOpenTask={onOpenTask}
              dimmed={outOfDate || isFetching}
            />
          </div>
        ) : (
          <div role="status" aria-label="Working out the explanation…" className="space-y-2">
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                aria-hidden="true"
                className="h-4 w-full rounded bg-neutral-surface-sunken motion-safe:animate-pulse"
              />
            ))}
          </div>
        ))}
    </section>
  );
}

/** A 404 is the engine's answer, not a failure: asking again returns the same thing. */
function isNotCalculated(error: unknown): boolean {
  return axios.isAxiosError(error) && error.response?.status === 404;
}

function errorText(error: unknown, throttled: boolean, online: boolean): string {
  if (throttled) return 'Too many requests came in at once.';
  if (!online) return "You're offline. This needs a connection.";
  if (isNotCalculated(error)) {
    return 'The schedule engine does not calculate this task, so there is nothing to explain.';
  }
  return "Couldn't work out the explanation.";
}

function Answer({
  data,
  label,
  tasks,
  onOpenTask,
  dimmed,
}: {
  data: ScheduleCpmDerivation;
  label: string;
  tasks: Task[];
  onOpenTask?: (taskId: string) => void;
  dimmed: boolean;
}) {
  const openable = new Set(tasks.map((t) => t.id));
  // Float's terms are the two ends of a span, so none of them "sets" it.
  const marksBinding = data.pass !== 'float';
  return (
    <div className={`space-y-2 ${dimmed ? 'opacity-[0.55]' : ''}`}>
      <p className="text-sm text-neutral-text-primary">
        <span className="font-semibold">
          {label}: {derivationValue(data)}.
        </span>{' '}
        {passText(data.pass)}{' '}
        {data.is_critical
          ? 'This task is on the critical path.'
          : 'This task is not on the critical path.'}
      </p>
      <ul aria-label={`What the engine weighed for ${label}`} className="space-y-1">
        {data.contributions.map((c, i) => {
          const source = contributionSource(c);
          const id = c.source_task_id;
          const binding = marksBinding && c.is_binding;
          return (
            <li
              key={i}
              className={`rounded-control px-3 py-2 ${
                binding ? 'border-2 border-neutral-text-primary' : 'border border-neutral-border'
              }`}
            >
              <p className="text-sm text-neutral-text-primary">
                {binding && <span className="font-semibold">Sets this value: </span>}
                {contributionLabel(c)}
              </p>
              {source &&
                (id && onOpenTask && openable.has(id) ? (
                  <button
                    type="button"
                    className={`min-h-11 text-left text-sm font-semibold text-brand-primary underline underline-offset-2 ${FOCUS}`}
                    onClick={() => onOpenTask(id)}
                  >
                    {source}
                  </button>
                ) : (
                  <p className="text-sm font-semibold text-neutral-text-primary">{source}</p>
                ))}
              <p className="text-xs text-neutral-text-secondary">
                {contributionFacts(c).join(' · ')}
              </p>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
