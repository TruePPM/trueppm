import { describe, expect, it } from 'vitest';
import type { ScopeChangeEvent } from '@/hooks/useSprints';
import type { ApiSprint } from '@/types';
import { scopeCounts, sprintLineFacts } from './sprintLineModel';

const sprint = (over: Partial<ApiSprint>): ApiSprint =>
  ({
    state: 'ACTIVE',
    start_date: '2026-11-30',
    finish_date: '2026-12-12',
    committed_points: 30,
    committed_task_count: 9,
    completed_points: null,
    completed_task_count: null,
    current_points: 31,
    done_points: 18,
    current_task_count: 10,
    done_task_count: 4,
    ...over,
  }) as ApiSprint;

describe('sprintLineFacts', () => {
  it('reads live totals over current scope, not the snapshots, while the sprint runs', () => {
    expect(sprintLineFacts(sprint({}), '2026-12-06')).toMatchObject({
      done: 18,
      total: 31,
      unit: 'pts',
      daysLeft: 6,
      endedOn: null,
    });
  });

  it('counts tasks when nothing is estimated', () => {
    const s = sprint({ current_points: 0, done_points: 0, committed_points: 0 });
    expect(sprintLineFacts(s, '2026-12-06')).toMatchObject({ done: 4, total: 10, unit: 'tasks' });
  });

  it('is 0 days left on the last day and ended the day after', () => {
    expect(sprintLineFacts(sprint({}), '2026-12-12')).toMatchObject({ daysLeft: 0, endedOn: null });
    expect(sprintLineFacts(sprint({}), '2026-12-13')).toMatchObject({
      daysLeft: null,
      endedOn: '2026-12-12',
    });
  });

  it('a closed sprint keeps the result it was closed with', () => {
    const s = sprint({ state: 'COMPLETED', completed_points: 24, current_points: 24 });
    expect(sprintLineFacts(s, '2026-12-20')).toMatchObject({
      done: 24,
      total: 30,
      daysLeft: null,
      endedOn: null,
      note: 'ended Dec 12',
    });
  });

  it('a planned sprint says when it starts', () => {
    const s = sprint({ state: 'PLANNED' });
    expect(sprintLineFacts(s, '2026-11-20').note).toBe('starts Nov 30');
  });
});

describe('scopeCounts', () => {
  it('skips date slips, rejected additions and anything reverted', () => {
    const e = (kind: ScopeChangeEvent['kind'], status: ScopeChangeEvent['status']) =>
      ({ kind, status }) as ScopeChangeEvent;
    expect(
      scopeCounts([
        e('injection', 'pending'),
        e('injection', 'accepted'),
        e('injection', 'accepted'),
        e('injection', 'rejected'),
        e('injection', 'reverted'),
        e('slip', 'pending'),
        e('removal', 'recorded'),
        e('removal', 'reverted'),
      ]),
    ).toEqual({ pending: 1, added: 2, removed: 1 });
  });
});
