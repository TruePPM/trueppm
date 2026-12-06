/**
 * #4896: a resize counts the new duration from the date the server counts from.
 *
 * The server derives `duration` from a written `planned_finish` as the working days
 * in `[early_start, planned_finish]` (ADR-0752: `early_start` is the remaining-work
 * start). The pytest twin `test_in_progress_planned_finish_counts_from_the_remaining_work_start`
 * (packages/api/tests/apps/projects/test_task_resize_finish.py) uses the same fixture
 * and asserts the same 4.
 */
import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { mapTask, resizeCountStart } from './useScheduleTasks';
import { countWorkingDaysInclusive, resolveWorkingDayPredicate } from '@/workers/workingCalendar';

const MON_FRI = resolveWorkingDayPredicate(null, 31);

type CountInput = Pick<Task, 'start' | 'remainingStart' | 'actualStart' | 'progress'>;

describe('resizeCountStart', () => {
  const inProgress: CountInput = {
    start: '2026-04-01', // span start (actual_start)
    remainingStart: '2026-04-09', // early_start — the remaining-work start
    actualStart: '2026-04-01',
    progress: 40,
  };

  it('counts an in-progress task from the remaining-work start, as the server does', () => {
    expect(resizeCountStart(inProgress)).toBe('2026-04-09');
    expect(countWorkingDaysInclusive(resizeCountStart(inProgress), '2026-04-14', MON_FRI)).toBe(4);
    // The span-start count the client used to make — 10 — is what the server never stores.
    expect(countWorkingDaysInclusive(inProgress.start, '2026-04-14', MON_FRI)).toBe(10);
  });

  it('treats progress without a recorded actual_start as actuals', () => {
    expect(resizeCountStart({ ...inProgress, actualStart: undefined })).toBe('2026-04-09');
  });

  it('counts a not-started task from its span start', () => {
    // A just-dragged task whose CPM has not answered: planned_start sits past the
    // stale early_start, and the bar's start is the one the gesture means.
    expect(
      resizeCountStart({
        start: '2026-04-09',
        remainingStart: '2026-04-06',
        actualStart: undefined,
        progress: 0,
      }),
    ).toBe('2026-04-09');
  });

  it('falls back to the span start when the payload carried no early_start', () => {
    expect(resizeCountStart({ ...inProgress, remainingStart: undefined })).toBe('2026-04-01');
  });

  it('never counts from a remaining start before the span start', () => {
    expect(resizeCountStart({ ...inProgress, remainingStart: '2026-03-30' })).toBe('2026-04-01');
  });

  it('is fed by mapTask from early_start', () => {
    const mapped = mapTask({
      early_start: '2026-04-09',
      scheduled_start: '2026-04-01',
    } as unknown as Parameters<typeof mapTask>[0]);
    expect(mapped.remainingStart).toBe('2026-04-09');
    expect(mapped.start).toBe('2026-04-01');
  });
});
