import { describe, expect, it } from 'vitest';
import type { Task, TaskLink } from '@/types';
import { buildChainAdjacency, resolveChain } from './dependencyChain';
import { countSprintCommitted, isSprintCommitted } from './sprintBlastRadius';

const sprints = new Map([
  ['planned', { state: 'PLANNED' }],
  ['active', { state: 'ACTIVE' }],
  ['done', { state: 'COMPLETED' }],
  ['dropped', { state: 'CANCELLED' }],
]);

function task(id: string, extra: Partial<Task> = {}): Task {
  return { id, ...extra } as Task;
}

describe('isSprintCommitted (#480)', () => {
  it.each([
    ['planned', true],
    ['active', true],
    ['done', false],
    ['dropped', false],
    ['unknown', false],
  ])('sprint %s -> %s', (sprintId, expected) => {
    expect(isSprintCommitted(task('t', { sprintId }), sprints)).toBe(expected);
  });

  it('is false without a sprint', () => {
    expect(isSprintCommitted(task('t', { sprintId: null }), sprints)).toBe(false);
  });

  it('excludes a task still pending acceptance into the sprint (ADR-0102)', () => {
    expect(isSprintCommitted(task('t', { sprintId: 'active', sprintPending: true }), sprints)).toBe(
      false,
    );
  });
});

describe('countSprintCommitted over a downstream chain (#480)', () => {
  const tasks = [
    task('a', { sprintId: 'active' }),
    task('b', { sprintId: 'active' }),
    task('c', { sprintId: 'done' }),
    task('d', { sprintId: 'planned' }),
  ];
  const links = [
    ['a', 'b'],
    ['b', 'c'],
    ['c', 'd'],
  ].map(([sourceId, targetId]) => ({ sourceId, targetId }) as TaskLink);

  it('counts transitive successors only, never the origin or its predecessors', () => {
    const adjacency = buildChainAdjacency(links, tasks);
    const count = (id: string) =>
      countSprintCommitted(resolveChain(id, adjacency).successors, tasks, sprints);
    expect(count('a')).toBe(2);
    expect(count('b')).toBe(1);
    expect(count('d')).toBe(0);
  });

  it('is zero when the project has no sprints', () => {
    expect(countSprintCommitted(new Set(['b']), tasks, new Map())).toBe(0);
  });
});
