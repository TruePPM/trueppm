import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useBoardOverallocation, getOverallocFactor } from './useBoardOverallocation';

// Stub useResourceAllocation: we want to drive the overallocation calc with
// fixture data and skip the network layer entirely.
vi.mock('./useResourceAllocation', () => ({
  useResourceAllocation: vi.fn(),
}));

const roleRef = vi.hoisted(() => ({ role: 200 as number | null, isError: false }));
vi.mock('./useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: roleRef.role, isLoading: false, isError: roleRef.isError }),
}));

import { useResourceAllocation } from './useResourceAllocation';
const mocked = useResourceAllocation as unknown as ReturnType<typeof vi.fn>;

describe('useBoardOverallocation', () => {
  beforeEach(() => {
    mocked.mockReset();
    roleRef.role = 200;
    roleRef.isError = false;
    localStorage.clear();
  });

  it.each([0, 100, null])(
    'does not request allocation for a sub-Scheduler role (%s) — the endpoint is Scheduler+ (#3608)',
    (role) => {
      roleRef.role = role;
      mocked.mockReturnValue({ data: undefined, status: 'idle', error: null });
      renderHook(() => useBoardOverallocation('p1'));
      expect(mocked).toHaveBeenCalledWith(undefined);
      expect(mocked).not.toHaveBeenCalledWith('p1');
    },
  );

  it('still requests allocation when the role read FAILED — unsettled, never denial (#2961)', () => {
    roleRef.role = null;
    roleRef.isError = true;
    mocked.mockReturnValue({ data: undefined, status: 'loading', error: null });
    renderHook(() => useBoardOverallocation('p1'));
    expect(mocked).toHaveBeenCalledWith('p1');
  });

  it('requests allocation for a Scheduler', () => {
    roleRef.role = 200;
    mocked.mockReturnValue({ data: undefined, status: 'loading', error: null });
    renderHook(() => useBoardOverallocation('p1'));
    expect(mocked).toHaveBeenCalledWith('p1');
  });

  it('returns empty map when no allocation data', () => {
    mocked.mockReturnValue({ data: undefined, status: 'loading', error: null });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect(result.current.overallocByPair.size).toBe(0);
    expect(result.current.scheduleNotRun).toBe(false);
  });

  it('flags scheduleNotRun on 409', () => {
    mocked.mockReturnValue({ data: undefined, status: 'schedule-not-run', error: null });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect(result.current.scheduleNotRun).toBe(true);
  });

  it('flags pair when sum of units exceeds max_units across overlapping window', () => {
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Foundation',
                early_start: '2026-04-01',
                early_finish: '2026-04-05',
                units: '0.60',
                status: 'IN_PROGRESS' as const,
              },
              {
                assignment_id: 'a2',
                id: 't2',
                name: 'Frame',
                early_start: '2026-04-03',
                early_finish: '2026-04-07',
                units: '0.60',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    // Days 04-03 → 04-05 sum to 1.20 (>1.0).  Both tasks touch those days.
    expect(result.current.overallocByPair.get('r1:t1')).toBeCloseTo(1.2, 5);
    expect(result.current.overallocByPair.get('r1:t2')).toBeCloseTo(1.2, 5);
  });

  it('measures each day against the capacity in effect that day (#5113)', () => {
    const task = (n: string, start: string, end: string) => ({
      assignment_id: `a${n}`,
      id: `t${n}`,
      name: n,
      early_start: start,
      early_finish: end,
      scheduled_start: start,
      units: '0.60',
      status: 'IN_PROGRESS',
    });
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '0.50',
            capacity_periods: [
              {
                start: null,
                end: '2026-04-12',
                max_units: '1.00',
                max_units_source: 'resource_default',
              },
              {
                start: '2026-04-13',
                end: null,
                max_units: '0.50',
                max_units_source: 'member_availability',
              },
            ],
            tasks: [task('1', '2026-04-06', '2026-04-10'), task('2', '2026-04-13', '2026-04-17')],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect([...result.current.overallocByPair.keys()]).toEqual(['r1:t2']);
    expect(result.current.overallocByPair.get('r1:t2')).toBeCloseTo(1.2, 5);
  });

  it('flags work assigned on days with no capacity (#5113)', () => {
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '0.00',
            max_units_source: 'member_availability',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Foundation',
                early_start: '2026-04-06',
                early_finish: '2026-04-10',
                units: '0.20',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect(result.current.overallocByPair.get('r1:t1')).toBe(Infinity);
  });

  it('does not flag when sum stays at or below max_units', () => {
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Foundation',
                early_start: '2026-04-01',
                early_finish: '2026-04-05',
                units: '0.50',
                status: 'IN_PROGRESS' as const,
              },
              {
                assignment_id: 'a2',
                id: 't2',
                name: 'Frame',
                early_start: '2026-04-03',
                early_finish: '2026-04-07',
                units: '0.50',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect(result.current.overallocByPair.size).toBe(0);
  });

  it('skips tasks with null dates', () => {
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Unscheduled',
                early_start: null,
                early_finish: null,
                units: '2.00',
                status: 'NOT_STARTED' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect(result.current.overallocByPair.size).toBe(0);
  });

  it('respects localStorage threshold override', () => {
    localStorage.setItem('board:overallocThreshold', '1.5');
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Solo',
                early_start: '2026-04-01',
                early_finish: '2026-04-05',
                units: '1.20',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    // 1.2 > 1.0 default but ≤ 1.5 override threshold → not flagged.
    expect(result.current.overallocByPair.size).toBe(0);
  });

  it('falls back to DEFAULT_THRESHOLD when localStorage value is not a finite number', () => {
    localStorage.setItem('board:overallocThreshold', 'not-a-number');
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Overloaded',
                early_start: '2026-04-01',
                early_finish: '2026-04-01',
                units: '1.50',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    // NaN → falls back to 1.0 → 1.5 > 1.0 → flagged
    expect(result.current.overallocByPair.get('r1:t1')).toBeCloseTo(1.5, 5);
    expect(result.current.threshold).toBe(1.0);
  });

  it('falls back to DEFAULT_THRESHOLD when localStorage value is zero or negative', () => {
    localStorage.setItem('board:overallocThreshold', '-0.5');
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Work',
                early_start: '2026-04-01',
                early_finish: '2026-04-01',
                units: '1.2',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    // -0.5 → invalid (≤0) → falls back to 1.0 → 1.2 > 1.0 → flagged
    expect(result.current.overallocByPair.size).toBe(1);
    expect(result.current.threshold).toBe(1.0);
  });

  it('flags a pair using the SPAN start (scheduled_start), not the narrowed early_start (#2677, ADR-0752)', () => {
    // t1's remaining window (early_start) has narrowed to Apr 5 only; its real
    // SPAN (scheduled_start) starts Apr 1 and still overlaps t2's Apr 3–7
    // window. Pre-fix, walking early_start alone would miss the overlap on
    // Apr 3–4 entirely and under-report the peak factor.
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Foundation',
                early_start: '2026-04-05',
                early_finish: '2026-04-05',
                scheduled_start: '2026-04-01',
                units: '0.60',
                status: 'IN_PROGRESS' as const,
              },
              {
                assignment_id: 'a2',
                id: 't2',
                name: 'Frame',
                early_start: '2026-04-03',
                early_finish: '2026-04-07',
                scheduled_start: '2026-04-03',
                units: '0.60',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    // Apr 3–5 overlap sums to 1.20 (>1.0) once t1's full span is walked.
    expect(result.current.overallocByPair.get('r1:t1')).toBeCloseTo(1.2, 5);
    expect(result.current.overallocByPair.get('r1:t2')).toBeCloseTo(1.2, 5);
  });

  it('falls back to early_start when scheduled_start is null', () => {
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: '1.00',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Foundation',
                early_start: '2026-04-01',
                early_finish: '2026-04-05',
                scheduled_start: null,
                units: '1.20',
                status: 'NOT_STARTED' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect(result.current.overallocByPair.get('r1:t1')).toBeCloseTo(1.2, 5);
  });

  it('skips an unreadable max_units, and flags work against a zero one', () => {
    mocked.mockReturnValue({
      data: {
        project_id: 'p1',
        window_start: '2026-04-01',
        window_end: '2026-04-30',
        resources: [
          {
            id: 'r1',
            name: 'Pat',
            max_units: 'invalid',
            tasks: [
              {
                assignment_id: 'a1',
                id: 't1',
                name: 'Work',
                early_start: '2026-04-01',
                early_finish: '2026-04-01',
                units: '2.0',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
          {
            id: 'r2',
            name: 'Sam',
            max_units: '0',
            tasks: [
              {
                assignment_id: 'a2',
                id: 't2',
                name: 'Work2',
                early_start: '2026-04-01',
                early_finish: '2026-04-01',
                units: '2.0',
                status: 'IN_PROGRESS' as const,
              },
            ],
          },
        ],
      },
      status: 'success',
      error: null,
    });
    const { result } = renderHook(() => useBoardOverallocation('p1'));
    expect([...result.current.overallocByPair]).toEqual([['r2:t2', Infinity]]);
  });
});

describe('getOverallocFactor', () => {
  it('returns the factor when the pair is in the map', () => {
    const result = {
      overallocByPair: new Map([['r1:t1', 1.4]]),
      threshold: 1.0,
      scheduleNotRun: false,
    };
    expect(getOverallocFactor(result, 'r1', 't1')).toBeCloseTo(1.4);
  });

  it('returns null when the pair is not in the map', () => {
    const result = {
      overallocByPair: new Map<string, number>(),
      threshold: 1.0,
      scheduleNotRun: false,
    };
    expect(getOverallocFactor(result, 'r1', 't1')).toBeNull();
  });
});
