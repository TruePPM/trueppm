import { describe, it, expect } from 'vitest';
import type { Task } from '@/types';
import { findRowByPredicate } from '../rowWalk';
import { rowNeedsPasteAttention } from './pasteDurationNav';

function task(id: string, durationIsPlaceholder?: boolean): Task {
  return {
    id,
    wbs: '1',
    name: id,
    start: '2026-01-01',
    finish: '2026-01-05',
    duration: 4,
    durationIsPlaceholder,
    progress: 0,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
  };
}

const NONE: ReadonlySet<string> = new Set();

describe('rowNeedsPasteAttention', () => {
  it('reads the server flag with no receipt showing (#2760)', () => {
    expect(rowNeedsPasteAttention(task('t1', true), NONE, NONE)).toBe(true);
    expect(rowNeedsPasteAttention(task('t1', false), NONE, NONE)).toBe(false);
  });

  it('lets the server overrule the receipt once a duration has been set', () => {
    expect(rowNeedsPasteAttention(task('t1', false), new Set(['t1']), NONE)).toBe(false);
  });

  it('falls back to the receipt for a row the server has not answered for', () => {
    expect(rowNeedsPasteAttention(task('t1'), new Set(['t1']), NONE)).toBe(true);
    expect(rowNeedsPasteAttention(task('t2'), new Set(['t1']), NONE)).toBe(false);
  });

  it('stops on a dropped-owner row that has a duration (#3033)', () => {
    expect(rowNeedsPasteAttention(task('t1', false), NONE, new Set(['t1']))).toBe(true);
  });
});

describe('F8 / Shift+F8 over the paste predicate', () => {
  // t2 and t4 have no duration; t3 and t4 lost their owner.
  const TASKS = [
    task('t1', false),
    task('t2', true),
    task('t3', false),
    task('t4', true),
    task('t5', false),
  ];
  const DROPPED = new Set(['t3', 't4']);
  const walk = (from: string | null, direction: 'forward' | 'backward', tasks = TASKS) =>
    findRowByPredicate(tasks, from, direction, (t) => rowNeedsPasteAttention(t, NONE, DROPPED))
      ?.id ?? null;

  it('forward visits duration rows and dropped-owner rows once each, then wraps', () => {
    expect(walk(null, 'forward')).toBe('t2');
    expect(walk('t2', 'forward')).toBe('t3');
    expect(walk('t3', 'forward')).toBe('t4');
    expect(walk('t4', 'forward')).toBe('t2');
  });

  it('backward starts at the last such row and wraps', () => {
    expect(walk(null, 'backward')).toBe('t4');
    expect(walk('t2', 'backward')).toBe('t4');
  });

  it('finds nothing in an empty list', () => {
    expect(walk(null, 'forward', [])).toBeNull();
  });
});
