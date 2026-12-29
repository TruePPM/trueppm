import { describe, expect, it } from 'vitest';
import type { ApiSprint, Task } from '@/types';
import type { LinkDryRun, PlaceableTask, Unscheduled } from './useUnscheduled';
import { drivenBy, dryRunResult, engineRunLabel, leftOut, notComputable } from './wording';

const byId = new Map(
  [
    { id: 'p', wbs: '2.2', name: 'Elevator vendor install' },
    { id: 'a', wbs: '2.5', name: 'A' },
    { id: 'b', wbs: '2.6', name: 'B' },
  ].map((t) => [t.id, t as Task]),
);
const row: PlaceableTask = {
  id: 'a',
  predecessor_id: 'p',
  dep_type: 'FS',
  lag: 0,
  predecessor_count: 1,
  start: '2027-04-28',
  finish: '2027-05-09',
};
const answer: LinkDryRun = {
  starts: [
    { task_id: 'a', current_start: null, start: '2027-03-31', finish: '2027-04-02' },
    { task_id: 'b', current_start: null, start: '2027-03-31', finish: '2027-04-01' },
  ],
  finish_change: { current: '2027-12-28', whatif: '2027-12-28', delta_working_days: 0 },
  over_allocated: [],
  over_allocated_count: 0,
  reason: null,
};
const counts = { placeable: 0, unlinked: 1, unlinked_with_resources: 0, backlog: 36, targeted: 8 };
const sprint = { id: 's', name: 'Sprint 15' } as ApiSprint;
const words = { lower: 'sprint', lowerPlural: 'sprints' };

describe('drivenBy', () => {
  it('names the link, the task and how many more there are', () => {
    expect(drivenBy(row, byId)).toBe('FS after 2.2 Elevator vendor install');
    expect(drivenBy({ ...row, predecessor_count: 2 }, byId)).toBe(
      'FS after 2.2 Elevator vendor install (+1)',
    );
  });

  it('does not name a predecessor this project does not hold', () => {
    expect(drivenBy({ ...row, predecessor_id: 'elsewhere' }, byId)).toBe(
      'FS after a task in another project',
    );
  });
});

it('engineRunLabel says when, or that nothing has run', () => {
  expect(engineRunLabel('2027-01-04T09:38:00Z', () => '09:38')).toBe('engine run · 09:38');
  expect(engineRunLabel(null, () => 'never called')).toBe('engine run · not yet');
});

describe('dryRunResult', () => {
  it('says the start, the finish and who goes over', () => {
    expect(dryRunResult(answer)).toBe('2 tasks start Mar 31. Project finish unchanged (Dec 28).');
    expect(
      dryRunResult({
        ...answer,
        finish_change: { current: '2027-12-28', whatif: '2027-12-29', delta_working_days: 1 },
        over_allocated: [
          { resource: 'r', resource_name: 'Wei L.', week: '2027-03-29', load_pct: 110 },
        ],
        over_allocated_count: 1,
      }),
    ).toBe(
      '2 tasks start Mar 31. Project finish moves to Dec 29, 1 working day later. ' +
        'Wei L. reaches 110% in the week of Mar 29.',
    );
  });

  it('spans the earliest to the latest start, whatever order they arrive in', () => {
    const starts = ['2027-04-02', '2027-10-01', '2027-03-31'].map((start, i) => ({
      task_id: `t${i}`,
      current_start: null,
      start,
      finish: start,
    }));
    expect(dryRunResult({ ...answer, starts, finish_change: null })).toBe(
      '3 tasks start between Mar 31 and Oct 1.',
    );
  });

  it('counts people it may not name', () => {
    expect(dryRunResult({ ...answer, over_allocated_count: 2 })).toContain(
      '2 resources go over 100%.',
    );
  });

  it('has no answer above the ceiling', () => {
    expect(
      dryRunResult({ ...answer, starts: [], finish_change: null, reason: 'ceiling' }),
    ).toBeNull();
  });
});

describe('leftOut', () => {
  it('says what the two counts leave out', () => {
    expect(leftOut(counts, [sprint], words)).toBe(
      "+ 36 Backlog items and 8 targeted to Sprint 15 aren't counted. They are unscheduled by design.",
    );
    expect(leftOut(counts, [sprint, { ...sprint, id: 's2' }], words)).toContain(
      '8 targeted to sprints',
    );
    expect(leftOut({ ...counts, backlog: 0, targeted: 0 }, [], words)).toBeNull();
  });
});

describe('notComputable', () => {
  const data = (computable: boolean, cycle: string[] | null) =>
    ({ cycle, _provenance: { computable } }) as Unscheduled;

  it('spells the loop out, or says the run failed', () => {
    expect(notComputable(data(true, null), byId)).toBeNull();
    expect(notComputable(data(false, ['a', 'b', 'a']), byId)).toBe(
      'dates not computable. The links 2.5 → 2.6 → 2.5 form a cycle.',
    );
    expect(notComputable(data(false, null), byId)).toContain('recalculation failed');
  });
});
