import { describe, expect, it } from 'vitest';
import type { Task, TaskStatus } from '@/types';
import type { BoardColumnDef } from '@/hooks/useBoardConfig';
import {
  cardChips,
  columnHeads,
  columnTemplate,
  groupIntoLanes,
  groupIntoPersonLanes,
  isDoneCollapsed,
  splitDone,
  summarizeLane,
} from './board2Model';

function task(over: Partial<Task> & { id: string }): Task {
  return {
    wbs: '1',
    name: over.id,
    start: '2026-03-02',
    finish: '2026-03-06',
    duration: 5,
    parentId: null,
    isCritical: false,
    isSummary: false,
    status: 'NOT_STARTED',
    assignees: [],
    ...over,
  } as Task;
}

const COLS = [
  { status: 'NOT_STARTED', label: 'To Do', wipLimit: null },
  { status: 'IN_PROGRESS', label: 'In Progress', wipLimit: 2 },
] as BoardColumnDef[];

describe('groupIntoLanes', () => {
  const phase = task({ id: 'p1', name: 'Discovery', isSummary: true, isPhase: true });
  const a = task({
    id: 'a',
    parentId: 'p1',
    isCritical: true,
    start: '2026-03-02',
    finish: '2026-03-04',
  });
  const b = task({ id: 'b', parentId: 'p1', start: '2026-03-03', finish: '2026-03-10' });
  const root = task({ id: 'r', parentId: null });

  it('groups cards under their phase and the project lane, never listing a container as a card', () => {
    const lanes = groupIntoLanes([phase, a, b, root], 'Atlas');
    expect(lanes.map((l) => l.name)).toEqual(['Discovery', 'Atlas']);
    expect(lanes[0].tasks.map((t) => t.id)).toEqual(['a', 'b']);
  });

  it('keeps the phase lanes when a filter narrows the cards', () => {
    const lanes = groupIntoLanes([phase, a, b, root], 'Atlas', true, (t) => t.id === 'a');
    expect(lanes.map((l) => l.name)).toEqual(['Discovery']);
    expect(lanes[0].tasks.map((t) => t.id)).toEqual(['a']);
  });

  it('flattens to one lane when lanes are off', () => {
    const lanes = groupIntoLanes([phase, a, b, root], 'Atlas', false);
    expect(lanes).toHaveLength(1);
    expect(lanes[0].tasks).toHaveLength(3);
  });

  it('returns no lanes for no cards', () => {
    expect(groupIntoLanes([], 'Atlas')).toEqual([]);
  });

  it('summarizes count, critical count and the date span', () => {
    expect(summarizeLane([a, b])).toEqual({
      count: 2,
      critical: 1,
      start: '2026-03-02',
      finish: '2026-03-10',
    });
    expect(summarizeLane([])).toEqual({ count: 0, critical: 0, start: null, finish: null });
  });
});

describe('columnHeads WIP flagging', () => {
  it('flags over, at and under the limit', () => {
    const mk = (n: number) =>
      Array.from({ length: n }, (_, i) => task({ id: `t${n}-${i}`, status: 'IN_PROGRESS' }));
    expect(columnHeads(COLS, mk(3))[1]).toMatchObject({ count: 3, wip: 'over', wipLimit: 2 });
    expect(columnHeads(COLS, mk(2))[1].wip).toBe('at');
    expect(columnHeads(COLS, mk(1))[1].wip).toBe('under');
    expect(columnHeads(COLS, mk(5))[0].wip).toBe('none');
  });
});

describe('cardChips', () => {
  it('derives critical, blocked and near-critical chips', () => {
    expect(cardChips(task({ id: 'x', isCritical: true }))).toEqual([{ kind: 'critical' }]);
    expect(cardChips(task({ id: 'x', blockedReason: 'Waiting on legal' }))).toEqual([
      { kind: 'blocked', reason: 'Waiting on legal' },
    ]);
    expect(cardChips(task({ id: 'x', totalFloat: 3 }))).toEqual([{ kind: 'near', floatDays: 3 }]);
    expect(cardChips(task({ id: 'x', totalFloat: 20 }))).toEqual([]);
    // A critical card is not also near-critical.
    expect(cardChips(task({ id: 'x', isCritical: true, totalFloat: 0 }))).toEqual([
      { kind: 'critical' },
    ]);
  });
});

describe('Done folding', () => {
  it('shows two done cards then folds the rest', () => {
    expect(splitDone([1, 2, 3, 4, 5], false)).toEqual({ shown: [1, 2], hidden: 3 });
    expect(splitDone([1, 2, 3], true).hidden).toBe(0);
    expect(splitDone([1, 2], false).hidden).toBe(0);
  });
});

describe('groupIntoPersonLanes', () => {
  const owner = (resourceId: string, name: string) => ({ resourceId, name, units: 100 });
  const phase = task({ id: 'ph', isSummary: true, parentId: null } as Partial<Task> & {
    id: string;
  });

  it('makes one lane per first assignee, sorted by name, unassigned last', () => {
    const lanes = groupIntoPersonLanes([
      phase,
      task({ id: 'a', parentId: 'ph', assignees: [owner('r2', 'Zed')] }),
      task({ id: 'b', parentId: 'ph' }),
      task({ id: 'c', parentId: 'ph', assignees: [owner('r1', 'Ana'), owner('r2', 'Zed')] }),
      task({ id: 'd', parentId: 'ph', assignees: [owner('r1', 'Ana')] }),
    ]);
    expect(lanes.map((l) => [l.name, l.tasks.map((t) => t.id)])).toEqual([
      ['Ana', ['c', 'd']],
      ['Zed', ['a']],
      ['Unassigned', ['b']],
    ]);
  });

  it('never puts a container in a lane and honors the keep filter', () => {
    const lanes = groupIntoPersonLanes(
      [phase, task({ id: 'a', parentId: 'ph' }), task({ id: 'b', parentId: 'ph' })],
      (t) => t.id === 'a',
    );
    expect(lanes).toHaveLength(1);
    expect(lanes[0]?.tasks.map((t) => t.id)).toEqual(['a']);
  });

  it('is empty when nothing is a card', () => {
    expect(groupIntoPersonLanes([phase])).toEqual([]);
  });
});

describe('blocked chip without a visible reason', () => {
  it('still shows for a flagged card when the reason is withheld from the reader', () => {
    expect(cardChips(task({ id: 'f', blockedSince: '2026-03-01T00:00:00Z' }))[0]).toEqual({
      kind: 'blocked',
      reason: 'flagged by the team',
    });
  });
});

describe('columns', () => {
  const four: TaskStatus[] = ['NOT_STARTED', 'IN_PROGRESS', 'REVIEW', 'COMPLETE'];

  it('gives every column the same share with a 152px floor', () => {
    expect(columnTemplate(four, false)).toBe(Array(4).fill('minmax(152px, 1fr)').join(' '));
    expect(columnTemplate([], false)).toBe('minmax(152px, 1fr)');
  });

  it('narrows only a folded Done', () => {
    expect(columnTemplate(four, true).split(' ').at(-1)).toBe('60px');
    expect(columnTemplate(four, true).match(/152px/g)).toHaveLength(3);
  });

  it('folds Done on its own from seven columns, and a choice always wins', () => {
    expect(isDoneCollapsed(null, 6)).toBe(false);
    expect(isDoneCollapsed(null, 7)).toBe(true);
    expect(isDoneCollapsed(false, 7)).toBe(false);
    expect(isDoneCollapsed(true, 4)).toBe(true);
  });
});
