import { describe, expect, it } from 'vitest';
import { deriveScheduleFailure } from './scheduleFailure';

// ADR-1533 (#4831): which project's live success may override a cached marker.
describe('deriveScheduleFailure', () => {
  const failed = { schedule_failed_at: '2026-12-01T10:00:00Z', schedule_failure_reason: 'R' };

  it('reports the server marker and its reason', () => {
    expect(deriveScheduleFailure(failed, 'b', null, 1_000)).toEqual({ reason: 'R' });
  });

  it('a newer success on the same project overrides the cached marker', () => {
    expect(deriveScheduleFailure(failed, 'b', { projectId: 'b', at: 2_000 }, 1_000)).toBeNull();
  });

  it('a success on another project never clears this project’s failure', () => {
    // Project B fetched at T0 = 1000; a recalc on A succeeds at T1 = 2000; back on B
    // inside its staleTime, B's real failure must still show.
    expect(deriveScheduleFailure(failed, 'b', { projectId: 'a', at: 2_000 }, 1_000)).toEqual({
      reason: 'R',
    });
  });

  it('a success older than the cached detail does not override it', () => {
    expect(deriveScheduleFailure(failed, 'b', { projectId: 'b', at: 500 }, 1_000)).toEqual({
      reason: 'R',
    });
  });

  it('is null with no marker, and the reason is null when the server sent none', () => {
    expect(deriveScheduleFailure({ schedule_failed_at: null }, 'b', null, 1_000)).toBeNull();
    expect(deriveScheduleFailure(undefined, 'b', null, 1_000)).toBeNull();
    expect(
      deriveScheduleFailure({ schedule_failed_at: failed.schedule_failed_at }, 'b', null, 1_000),
    ).toEqual({ reason: null });
  });
});
