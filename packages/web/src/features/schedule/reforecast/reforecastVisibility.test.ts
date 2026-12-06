import { describe, expect, it } from 'vitest';
import type {
  ReconcileEntries,
  ReconcileEntry,
  ReconcileStatus,
} from '../reconcile/reconcileState';
import { reforecastPanelVisible } from './reforecastVisibility';

function entry(taskId: string, status: ReconcileStatus, since: number): ReconcileEntry {
  return {
    taskId,
    field: 'finish',
    taskName: '',
    status,
    expected: '2026-01-01',
    actual: '2026-01-05',
    reason: null,
    retry: null,
    since,
  };
}

function entries(...list: ReconcileEntry[]): ReconcileEntries {
  return Object.fromEntries(list.map((e) => [`${e.taskId}:${e.field}`, e])) as ReconcileEntries;
}

describe('reforecastPanelVisible (#3158)', () => {
  it('is visible until dismissed', () => {
    expect(reforecastPanelVisible(null, null)).toBe(true);
    expect(reforecastPanelVisible(null, { count: 600, since: 5 })).toBe(true);
  });

  it('stays hidden after a dismiss when nothing new is truncated', () => {
    expect(reforecastPanelVisible(100, null)).toBe(false);
    // The run the planner already dismissed does not re-open it.
    expect(reforecastPanelVisible(100, { count: 600, since: 50 })).toBe(false);
  });

  it('re-opens for a truncated run that arrives after the dismiss', () => {
    expect(reforecastPanelVisible(100, { count: 600, since: 101 })).toBe(true);
  });
});

describe('reforecastPanelVisible — itemized rows (#4947)', () => {
  it('re-opens when a cascade entry arrives after the dismiss', () => {
    expect(reforecastPanelVisible(100, null, entries(entry('a', 'cascade', 50)))).toBe(false);
    expect(
      reforecastPanelVisible(
        100,
        null,
        entries(entry('a', 'cascade', 50), entry('b', 'cascade', 120)),
      ),
    ).toBe(true);
  });

  it('re-opens for a diverged row, and stays open after a second entry', () => {
    const one = entries(entry('a', 'diverged', 150));
    expect(reforecastPanelVisible(100, null, one)).toBe(true);
    // A dismiss after the first entry, then two more: the newest re-opens it.
    expect(reforecastPanelVisible(160, null, one)).toBe(false);
    const three = entries(
      entry('a', 'diverged', 150),
      entry('b', 'cascade', 170),
      entry('c', 'cascade', 180),
    );
    expect(reforecastPanelVisible(160, null, three)).toBe(true);
  });

  it('ignores statuses the panel does not list', () => {
    const quiet = entries(entry('a', 'preview', 500), entry('b', 'rejected', 500));
    expect(reforecastPanelVisible(100, null, quiet)).toBe(false);
  });

  it('re-opens for a reload statement after the dismiss (#4949)', () => {
    expect(reforecastPanelVisible(100, { count: null, since: 101, source: 'reloaded' })).toBe(true);
  });
});
