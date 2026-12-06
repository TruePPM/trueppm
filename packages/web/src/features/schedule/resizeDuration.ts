import type { Task } from '@/types';
import { countWorkingDaysInclusive, type WorkingDayPredicate } from '@/workers/workingCalendar';

/**
 * What a schedule resize turns a dropped finish into (#4896).
 *
 * Kept in a module of its own, free of React and the network, so the commit path
 * (`useScheduleCommit`), the live preview (`useDragCpm`) and their tests share one
 * rule without pulling in `useScheduleTasks`, which many specs mock wholesale.
 */

type ResizeInput = Pick<
  Task,
  'start' | 'finish' | 'duration' | 'remainingStart' | 'actualStart' | 'actualFinish' | 'progress'
>;

/**
 * Whether a resize moves the task's finish by a delta rather than recounting its
 * duration: work that has begun (a recorded `actual_start` or progress above zero)
 * and is not complete, with a CPM remaining-work start to count from. The server's
 * `_resolve_planned_finish_duration` branches on the same facts.
 */
export function resizesByDelta(task: Omit<ResizeInput, 'start' | 'finish' | 'duration'>): boolean {
  if (task.actualFinish || task.progress >= 100) return false;
  if (!task.remainingStart) return false;
  return Boolean(task.actualStart) || task.progress > 0;
}

/**
 * The date a resize counts working days from.
 *
 * The server counts from `early_start`, the remaining-work start (ADR-0752). For a
 * task with actuals that is later than the span start the bar paints from, and the
 * resize guard ("a finish before this is not a resize") and the snap-back floor for
 * a handle dropped on a non-working day both sit there. Every other task counts
 * from its span start, which equals `early_start` once CPM has run — and which is
 * the start the gesture means while a just-moved task waits for CPM.
 */
export function resizeCountStart(
  task: Pick<Task, 'start' | 'remainingStart' | 'actualStart' | 'progress'>,
): string {
  const hasActuals = Boolean(task.actualStart) || task.progress > 0;
  const remaining = task.remainingStart;
  if (hasActuals && remaining && remaining > task.start) return remaining;
  return task.start;
}

/**
 * The working-day `duration` a resize to `newFinish` commits — the number the
 * popover shows and the worker previews, and the one the server stores from the
 * same `planned_finish`.
 *
 * Not started: the working days from the start to the handle (#951, #4170).
 *
 * In progress (decided 2026-12-06): the stored duration plus the working days the
 * finish moved, `duration + wd(countStart..newFinish) - wd(countStart..finish)`.
 * `duration` is the whole estimate and CPM lays only its remaining part from
 * `early_start`, so the plain count would subtract the elapsed days a second time
 * and the bar would land short of the handle — the popover read "10d → 8d" for a
 * drag that extended the task. The worker's `applyResize` adds the same delta to
 * the remaining duration, so the preview lands on the handle. The server's CPM
 * recomputes `elapsed` from the new duration at the same percent, so the committed
 * finish matches only while that elapsed count is unchanged (10 → 12 at 40%: 4 and
 * 4); past that it lands `elapsed(new) - elapsed(old)` days off the handle. See the
 * serializer's `_resolve_planned_finish_duration`.
 */
export function resizedDurationDays(
  task: ResizeInput,
  newFinish: string,
  isWorkingDay: WorkingDayPredicate,
): number {
  const countStart = resizeCountStart(task);
  const toHandle = countWorkingDaysInclusive(countStart, newFinish, isWorkingDay);
  if (!resizesByDelta(task)) return toHandle;
  const toCurrent = countWorkingDaysInclusive(countStart, task.finish, isWorkingDay);
  return Math.max(1, task.duration + toHandle - toCurrent);
}
