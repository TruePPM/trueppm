import { useId, useMemo, useState } from 'react';
import type { ForecastDiagnostic, McCriticality, McSensitivity, Task } from '@/types';
import { RadioDotIcon } from '@/components/Icons';

interface Props {
  /** Duration-sensitivity tornado from the Monte Carlo result (ADR-0140). */
  sensitivity: McSensitivity[];
  /**
   * Tasks by how often they were on the critical path. When the run measured it, the list
   * offers a choice of measure; leave it out to show duration sensitivity alone.
   */
  criticality?: McCriticality[];
  /** Loaded tasks — joined by id for the task name and critical-path flag. */
  tasks: Task[];
  /** Max rows to render (the tornado is already capped server-side). */
  limit?: number;
  /**
   * Why the forecast is flat (issue 1340). When provided, the empty state shows the
   * server-computed reason instead of always blaming missing three-point estimates.
   */
  forecastDiagnostic?: ForecastDiagnostic;
}

type Measure = 'criticality' | 'duration' | 'ssi' | 'cruciality';

interface MeasureInfo {
  label: string;
  /** What the ranking says, shown under the picker. */
  meaning: string;
  /** The value in words, for a screen reader. */
  spoken: (shown: string) => string;
}

const MEASURES: Record<Measure, MeasureInfo> = {
  duration: {
    label: 'Duration sensitivity',
    meaning: 'How closely the finish date follows the task’s duration.',
    spoken: (shown) => `${shown} sensitivity`,
  },
  criticality: {
    label: 'Criticality index',
    meaning:
      'How often the task was on the critical path, as a share of the simulated runs. Deadlines do not count.',
    spoken: (shown) => `critical in ${shown} of runs`,
  },
  ssi: {
    label: 'Schedule sensitivity index',
    meaning:
      'Criticality times how much the task’s duration varies compared with the finish. Can be more than 1.',
    spoken: (shown) => `schedule sensitivity index ${shown}`,
  },
  cruciality: {
    label: 'Cruciality',
    meaning:
      'How closely the finish follows the task’s duration, counting only runs where it was critical.',
    spoken: (shown) => `${shown} cruciality`,
  },
};

const MEASURE_ORDER: Measure[] = ['duration', 'criticality', 'ssi', 'cruciality'];

/** `(task, value)` for one measure, highest first; a task without a value is left out. */
function rank(
  measure: Measure,
  sensitivity: McSensitivity[],
  criticality: McCriticality[] | undefined,
): { taskId: string; value: number }[] {
  // Both of these arrive in the server's own order, ties included.
  if (measure === 'duration') {
    return sensitivity.map((s) => ({ taskId: s.taskId, value: s.index }));
  }
  if (measure === 'criticality') {
    return (criticality ?? []).map((c) => ({ taskId: c.taskId, value: c.criticalityIndex }));
  }
  return sensitivity
    .flatMap((s) => {
      const value = s[measure];
      return value == null ? [] : [{ taskId: s.taskId, value }];
    })
    .sort((a, b) => b.value - a.value);
}

/** A share as a whole percent, never rounding a part to none or all of the runs. */
function percent(value: number): string {
  const pct = Math.round(value * 100);
  if (pct === 0 && value > 0) return '<1%';
  if (pct === 100 && value < 1) return '>99%';
  return `${pct}%`;
}

/**
 * "What's holding the date" — a tornado of labeled bars, one per task, for the
 * measure the reader picks (ADR-0140). Duration sensitivity comes first and is the
 * only one for a run recorded before the others were measured. A bar is filled to its
 * value, 0–1; the schedule sensitivity index has no upper limit, so its bars are scaled
 * to the largest one above 1. A task on the plan's critical path is drawn in
 * `semantic-critical`, everything else in `brand-primary`. Rows whose task is no longer
 * in the list (deleted between the run and now) are dropped rather than rendered
 * nameless.
 *
 * Empty state: when the run produced no sensitivity (a fully deterministic
 * project, or a from-history result past the cache TTL) it renders an
 * explanatory line rather than a misleading empty chart.
 */
export function SensitivityList({
  sensitivity,
  criticality,
  tasks,
  limit = 6,
  forecastDiagnostic,
}: Props) {
  const [picked, setPicked] = useState<Measure>('duration');
  const selectId = useId();
  const meaningId = useId();
  const offersMeasures = criticality !== undefined;
  // A live run can be replaced by a stored one that measured only duration sensitivity.
  const measure = offersMeasures ? picked : 'duration';

  const rows = useMemo(() => {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    return rank(measure, sensitivity, criticality)
      .flatMap(({ taskId, value }) => {
        const task = byId.get(taskId);
        return task ? [{ id: taskId, name: task.name, isCritical: task.isCritical, value }] : [];
      })
      .slice(0, limit);
  }, [measure, sensitivity, criticality, tasks, limit]);

  const full = Math.max(1, ...rows.map((r) => r.value));

  return (
    <>
      {offersMeasures && (
        <div className="mb-3 space-y-1">
          <div className="flex items-center gap-2">
            <label htmlFor={selectId} className="shrink-0 text-xs text-neutral-text-secondary">
              Rank by
            </label>
            <select
              id={selectId}
              value={measure}
              onChange={(e) => setPicked(e.target.value as Measure)}
              aria-describedby={meaningId}
              className="min-h-11 min-w-0 flex-1 rounded-control border border-neutral-border bg-neutral-surface px-2
                text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2
                focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              {MEASURE_ORDER.map((m) => (
                <option key={m} value={m}>
                  {MEASURES[m].label}
                </option>
              ))}
            </select>
          </div>
          <p id={meaningId} className="text-xs leading-snug text-neutral-text-secondary">
            {MEASURES[measure].meaning}
          </p>
        </div>
      )}
      {rows.length === 0 ? (
        <EmptyRanking
          measure={measure}
          hasSensitivity={sensitivity.length > 0}
          forecastDiagnostic={forecastDiagnostic}
        />
      ) : (
        <ul className="space-y-2.5">
          {rows.map((r) => {
            const shown = measure === 'ssi' ? r.value.toFixed(2) : percent(r.value);
            return (
              <li key={r.id} className="flex items-center gap-3">
                <span
                  className="w-32 shrink-0 truncate text-xs text-neutral-text-primary"
                  title={r.name}
                >
                  {r.isCritical && (
                    <RadioDotIcon
                      aria-hidden="true"
                      className="mr-1 inline-block h-2 w-2 align-[-0.125em] text-semantic-critical"
                    />
                  )}
                  {r.name}
                </span>
                <span
                  className="relative h-2 flex-1 overflow-hidden rounded-full bg-neutral-surface-raised"
                  role="img"
                  aria-label={`${r.name}: ${MEASURES[measure].spoken(shown)}${
                    r.isCritical ? ', on the critical path' : ''
                  }`}
                >
                  <span
                    className={`absolute inset-y-0 left-0 rounded-full ${
                      r.isCritical ? 'bg-semantic-critical' : 'bg-brand-primary'
                    }`}
                    style={{ width: `${Math.round((r.value / full) * 100)}%` }}
                  />
                </span>
                <span className="w-9 shrink-0 text-right text-xs tppm-mono text-neutral-text-secondary">
                  {shown}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/**
 * Why a ranking has no rows. When a flat-forecast diagnostic is present (issue 1340) the
 * accompanying histogram already shows the actionable reason, so only the neutral fact is
 * stated, to avoid printing the same call to action twice in one view. Without a
 * diagnostic (legacy payload) the self-contained three-point-estimate prompt stays.
 */
function EmptyRanking({
  measure,
  hasSensitivity,
  forecastDiagnostic,
}: {
  measure: Measure;
  /** Whether the run scored any task: without one, cruciality is empty for the duration reason. */
  hasSensitivity: boolean;
  forecastDiagnostic?: ForecastDiagnostic;
}) {
  return (
    <p className="text-xs text-neutral-text-secondary leading-snug">
      {measure === 'criticality' ? (
        <>No task on this schedule was on the critical path in the simulated runs.</>
      ) : measure === 'ssi' ? (
        <>This forecast has no schedule sensitivity values.</>
      ) : measure === 'cruciality' && hasSensitivity ? (
        <>No task was critical in enough runs to measure.</>
      ) : forecastDiagnostic ? (
        <>No task ranked as a finish-date driver — see the forecast summary above for why.</>
      ) : (
        <>
          No task moved the finish enough to rank — every task either has a fixed duration or sits
          well off the critical path. Add three-point estimates (optimistic / most-likely /
          pessimistic) to the tasks you are unsure about, then re-run the simulation.
        </>
      )}
    </p>
  );
}
