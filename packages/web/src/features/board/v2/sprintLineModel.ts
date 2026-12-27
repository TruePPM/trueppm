import type { ScopeChangeEvent } from '@/hooks/useSprints';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import type { ApiSprint } from '@/types';

export interface SprintLineFacts {
  done: number;
  total: number;
  /** Points, or tasks for a sprint nobody has estimated. */
  unit: 'pts' | 'tasks';
  /** Whole days until the last day of a running sprint, 0 on it; null when not running. */
  daysLeft: number | null;
  /** The end date of a sprint that is past it and still open. */
  endedOn: string | null;
  /** What to say instead of the days left when the sprint is not running. */
  note: string | null;
}

const DAY_MS = 86_400_000;

/**
 * The sprint line's numbers. All of them are the server's: the live totals while the
 * sprint is open, and the close-time snapshot afterwards, so a closed sprint keeps the
 * result it was closed with when its unfinished work moves on.
 */
export function sprintLineFacts(sprint: ApiSprint, today: string): SprintLineFacts {
  const closed = sprint.state === 'COMPLETED' || sprint.state === 'CANCELLED';
  const points = closed
    ? [sprint.completed_points, sprint.committed_points]
    : [sprint.done_points, sprint.current_points];
  const tasks = closed
    ? [sprint.completed_task_count, sprint.committed_task_count]
    : [sprint.done_task_count, sprint.current_task_count];
  const inPoints = (points[1] ?? 0) > 0 || (sprint.committed_points ?? 0) > 0;
  const [done, total] = inPoints ? points : tasks;
  const active = sprint.state === 'ACTIVE';
  const left = Math.round(
    (Date.parse(`${sprint.finish_date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS,
  );
  const running = active && Number.isFinite(left);
  return {
    done: done ?? 0,
    total: total ?? 0,
    unit: inPoints ? 'pts' : 'tasks',
    daysLeft: running && left >= 0 ? left : null,
    endedOn: running && left < 0 ? sprint.finish_date : null,
    note: active
      ? null
      : closed
        ? `ended ${fmtUtcShort(sprint.finish_date)}`
        : `starts ${fmtUtcShort(sprint.start_date)}`,
  };
}

/** Mid-sprint changes to announce. A date slip moves no scope, and a reverted row is over. */
export function scopeCounts(events: readonly ScopeChangeEvent[]): {
  pending: number;
  added: number;
  removed: number;
} {
  let pending = 0;
  let added = 0;
  let removed = 0;
  for (const e of events) {
    if (e.kind === 'slip') continue;
    if (e.kind === 'removal') removed += e.status === 'recorded' ? 1 : 0;
    else if (e.status === 'pending') pending += 1;
    else if (e.status === 'accepted') added += 1;
  }
  return { pending, added, removed };
}
