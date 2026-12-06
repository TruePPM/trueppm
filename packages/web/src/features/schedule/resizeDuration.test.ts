/**
 * #4896: a resize commits the duration the server will store, and the live preview
 * lands where the server's CPM pass will.
 *
 * The worked example (decided 2026-12-06), Mon–Fri: 10 days at 40% started Wed
 * Apr 1; the data date puts the remaining 6 days at Thu Apr 9 .. Thu Apr 16. A
 * handle dropped on Mon Apr 20 moves the finish 2 working days, so the popover reads
 * 10d → 12d, the preview ends on Apr 20, and the server stores 12 with CPM finishing
 * on Apr 20. The pytest twin is
 * `test_in_progress_planned_finish_moves_the_finish_by_the_handle_delta`
 * (packages/api/tests/apps/projects/test_task_resize_finish.py), same fixtures.
 */
import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import { mapTask } from '@/hooks/useScheduleTasks';
import { runCpmResizeForwardPass } from '@/workers/cpmEngine';
import type { CpmTask } from '@/workers/cpmWorker.types';
import { resolveWorkingDayPredicate } from '@/workers/workingCalendar';
import { resizeCountStart, resizedDurationDays, resizesByDelta } from './resizeDuration';

const MON_FRI = resolveWorkingDayPredicate(null, 31);

type Input = Parameters<typeof resizedDurationDays>[0];

const inProgress: Input = {
  start: '2026-04-01', // span start (actual_start)
  finish: '2026-04-16', // early_finish
  duration: 10,
  remainingStart: '2026-04-09', // early_start — the remaining-work start
  actualStart: '2026-04-01',
  actualFinish: undefined,
  progress: 40,
};

/** The worker's view of the same task, as `buildSubgraph` hands it over. */
function previewTask(t: Input, remainingDuration: number): CpmTask {
  return {
    id: 'A',
    name: 'A',
    earlyStart: t.start,
    earlyFinish: t.finish,
    lateFinish: t.finish,
    durationDays: t.duration,
    isMilestone: false,
    isComplete: false,
    actualStart: t.actualStart ?? null,
    actualFinish: null,
    remainingDuration,
    plannedStart: null,
  };
}

describe('resizedDurationDays — in progress (delta)', () => {
  it('reads 10d → 12d for the worked example, and the preview lands on the handle', () => {
    const newDuration = resizedDurationDays(inProgress, '2026-04-20', MON_FRI);
    expect(newDuration).toBe(12);
    const { results } = runCpmResizeForwardPass([previewTask(inProgress, 6)], [], 'A', newDuration);
    expect(results.find((r) => r.taskId === 'A')?.earlyFinish).toBe('2026-04-20');
  });

  it('agrees with the server at a second percent (8d at 25% → 11d, Tue Apr 21)', () => {
    const t = { ...inProgress, duration: 8, progress: 25 };
    const newDuration = resizedDurationDays(t, '2026-04-21', MON_FRI);
    expect(newDuration).toBe(11);
    const { results } = runCpmResizeForwardPass([previewTask(t, 6)], [], 'A', newDuration);
    expect(results.find((r) => r.taskId === 'A')?.earlyFinish).toBe('2026-04-21');
  });

  it('shortens by the same delta (Thu 16 → Tue 14 is 10d → 8d)', () => {
    expect(resizedDurationDays(inProgress, '2026-04-14', MON_FRI)).toBe(8);
  });

  it('never re-subtracts the elapsed days (the old count read 10d → 8d on an extension)', () => {
    // wd(Apr 9 .. Apr 20) = 8: the plain count the server used to store.
    expect(resizedDurationDays(inProgress, '2026-04-20', MON_FRI)).not.toBe(8);
  });

  it('treats progress without a recorded actual_start as in progress', () => {
    expect(
      resizedDurationDays({ ...inProgress, actualStart: undefined }, '2026-04-20', MON_FRI),
    ).toBe(12);
  });
});

describe('resizedDurationDays — not started and complete (count from the start)', () => {
  it('counts a not-started task from its span start, ignoring a stale stored duration', () => {
    const notStarted: Input = {
      start: '2026-04-06',
      finish: '2026-04-16',
      duration: 9,
      remainingStart: '2026-04-06',
      actualStart: undefined,
      actualFinish: undefined,
      progress: 0,
    };
    expect(resizesByDelta(notStarted)).toBe(false);
    // Mon 06 .. Wed 08 = 3.
    expect(resizedDurationDays(notStarted, '2026-04-08', MON_FRI)).toBe(3);
  });

  it('does not apply the delta to completed work', () => {
    expect(resizesByDelta({ ...inProgress, progress: 100 })).toBe(false);
    expect(resizesByDelta({ ...inProgress, actualFinish: '2026-04-16' })).toBe(false);
  });

  it('falls back to the plain count when the payload carried no early_start', () => {
    expect(resizesByDelta({ ...inProgress, remainingStart: undefined })).toBe(false);
  });
});

describe('resizeCountStart', () => {
  type CountInput = Pick<Task, 'start' | 'remainingStart' | 'actualStart' | 'progress'>;

  it('is the remaining-work start for an in-progress task', () => {
    expect(resizeCountStart(inProgress)).toBe('2026-04-09');
  });

  it('is the span start for a not-started task', () => {
    // A just-dragged task whose CPM has not answered: planned_start sits past the
    // stale early_start, and the bar's start is the one the gesture means.
    const t: CountInput = {
      start: '2026-04-09',
      remainingStart: '2026-04-06',
      actualStart: undefined,
      progress: 0,
    };
    expect(resizeCountStart(t)).toBe('2026-04-09');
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
