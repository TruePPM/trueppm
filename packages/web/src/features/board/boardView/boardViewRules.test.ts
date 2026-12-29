import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import {
  boardSurfaceHasCards,
  emptyStateIteration,
  isReassignDeferred,
  keepsIterationOnShowAll,
  reassignDeferredNotice,
  resolveEffectiveLayout,
  resolveGroupMode,
} from './boardViewRules';

const task = (over: Partial<Task> = {}) =>
  ({ id: 't1', sprintId: 's1', assignees: [], ...over }) as unknown as Task;

describe('resolveEffectiveLayout', () => {
  const rail = { layout: 'rail', layoutExplicit: true } as const;

  it('lets the per-visit phone override win only on a phone', () => {
    expect(resolveEffectiveLayout(rail, true, true)).toBe('queue');
    expect(resolveEffectiveLayout(rail, false, true)).toBe('rail');
    expect(resolveEffectiveLayout(rail, true, false)).toBe('rail');
  });

  it('defaults a phone with no explicit pick to the queue', () => {
    expect(resolveEffectiveLayout({ layout: 'rail', layoutExplicit: false }, true, false)).toBe(
      'queue',
    );
  });
});

describe('resolveGroupMode', () => {
  it('falls back to phase lanes where the methodology hides sprints', () => {
    expect(resolveGroupMode('sprint', 'WATERFALL')).toEqual({
      sprintGroupingAvailable: false,
      groupMode: 'phase',
    });
    expect(resolveGroupMode('epic', 'WATERFALL').groupMode).toBe('epic');
  });

  it('keeps sprint grouping otherwise, including before the project resolves', () => {
    expect(resolveGroupMode('sprint', 'AGILE').groupMode).toBe('sprint');
    expect(resolveGroupMode('sprint', undefined)).toEqual({
      sprintGroupingAvailable: true,
      groupMode: 'sprint',
    });
  });
});

describe('boardSurfaceHasCards', () => {
  const base = {
    layout: 'rail',
    isMobile: false,
    queueTasks: [] as Task[],
    columns: [{ status: 'REVIEW' }] as const,
    mobileTasksByStatus: {
      BACKLOG: [],
      NOT_STARTED: [],
      IN_PROGRESS: [],
      REVIEW: [],
      ON_HOLD: [],
      COMPLETE: [],
    } as unknown as Record<Task['status'], Task[]>,
    lanes: [{ id: 'p1' }],
    phaseTaskMap: new Map<string, Record<string, Task[]>>(),
  } as const;
  const inGrid = new Map([['p1', { REVIEW: [task()] }]]);
  const inColumn = { ...base.mobileTasksByStatus, REVIEW: [task()] };

  it('asks the collection the layout on screen draws from', () => {
    expect(boardSurfaceHasCards({ ...base, layout: 'queue', queueTasks: [task()] })).toBe(true);
    expect(boardSurfaceHasCards({ ...base, layout: 'queue', phaseTaskMap: inGrid })).toBe(false);
    expect(boardSurfaceHasCards({ ...base, isMobile: true, mobileTasksByStatus: inColumn })).toBe(
      true,
    );
    expect(boardSurfaceHasCards({ ...base, isMobile: true, phaseTaskMap: inGrid })).toBe(false);
    expect(boardSurfaceHasCards({ ...base, phaseTaskMap: inGrid })).toBe(true);
    expect(boardSurfaceHasCards(base)).toBe(false);
  });
});

describe('keepsIterationOnShowAll', () => {
  const mine = (scopeEmpty: boolean) => ({ kind: 'mine', scopeEmpty, places: {} }) as never;

  it('keeps the iteration in the queue, or while it still has cards behind "mine"', () => {
    expect(keepsIterationOnShowAll('queue', { kind: 'none' })).toBe(true);
    expect(keepsIterationOnShowAll('rail', mine(false))).toBe(true);
    expect(keepsIterationOnShowAll('rail', mine(true))).toBe(false);
    expect(keepsIterationOnShowAll('rail', { kind: 'filters' })).toBe(false);
  });
});

describe('emptyStateIteration', () => {
  const label = { lower: 'sprint', lowerPlural: 'sprints' };

  it('names the iteration only when the board is scoped to one', () => {
    expect(emptyStateIteration(null, 'S1', label)).toBeNull();
    expect(emptyStateIteration('s1', 'S1', label)).toEqual({
      name: 'S1',
      label: 'sprint',
      labelPlural: 'sprints',
    });
  });
});

describe('isReassignDeferred', () => {
  it('compares against the lane of the grouped dimension', () => {
    expect(isReassignDeferred(task(), 's2', 'sprint', undefined)).toBe(true);
    expect(isReassignDeferred(task(), 's1', 'sprint', undefined)).toBe(false);
    // The lane the card is about to join through the sprint view needs no hint.
    expect(isReassignDeferred(task(), 's2', 'sprint', 's2')).toBe(false);
    expect(isReassignDeferred(task(), 'someone', 'assignee', undefined)).toBe(true);
    expect(isReassignDeferred(task(), 'some-epic', 'epic', undefined)).toBe(true);
    expect(isReassignDeferred(task(), 'other-phase', 'phase', undefined)).toBe(false);
  });
});

describe('reassignDeferredNotice', () => {
  it.each([
    ['sprint', 'iteration'],
    ['epic', 'epic'],
    ['assignee', 'assignee'],
  ] as const)('names the %s dimension', (mode, noun) => {
    expect(reassignDeferredNotice('Pour slab', mode, 'iteration')).toBe(
      `Drag-to-reassign isn't available yet — open Pour slab to change its ${noun}.`,
    );
  });
});
