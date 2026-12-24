import { describe, it, expect } from 'vitest';
import {
  applyHideNonMatching,
  classifyScheduleRows,
  contextHint,
  filterHighlight,
  isRowDimmed,
  rowFilterDescription,
  rowFilterState,
} from './scheduleRowFilter';
import type { Task, TaskLabel } from '@/types';

const RED: TaskLabel = { id: 'l-red', name: 'Red', color: 'red' };
const BLUE: TaskLabel = { id: 'l-blue', name: 'Blue', color: 'blue' };

function task(
  id: string,
  opts: { parentId?: string | null; labels?: TaskLabel[]; isSummary?: boolean } = {},
): Task {
  return {
    id,
    name: id,
    parentId: opts.parentId ?? null,
    isSummary: opts.isSummary ?? false,
    labels: opts.labels,
  } as unknown as Task;
}

/**
 * Phase 1 ─ Design (Red)
 *         └ Build
 * Phase 2 ─ Ship (Blue)
 * Loose   (no parent, no labels)
 */
const TREE: Task[] = [
  task('p1', { isSummary: true }),
  task('design', { parentId: 'p1', labels: [RED] }),
  task('build', { parentId: 'p1' }),
  task('p2', { isSummary: true }),
  task('ship', { parentId: 'p2', labels: [BLUE] }),
  task('loose'),
];

/** Classify by the rows carrying any of `labels`, standing in for the server's match set. */
const classify = (rows: Task[], labels: string[]) =>
  classifyScheduleRows(
    rows,
    labels.length === 0
      ? null
      : new Set(rows.filter((t) => t.labels?.some((l) => labels.includes(l.id))).map((t) => t.id)),
  );

describe('classifyScheduleRows', () => {
  it('is inactive with no selection', () => {
    const c = classify(TREE, []);
    expect(c.isInactive).toBe(true);
    expect(c.stateById.size).toBe(0);
  });

  it('marks labeled rows as matches', () => {
    const c = classify(TREE, ['l-red']);
    expect(rowFilterState(c, 'design')).toBe('match');
    expect(c.matchCount).toBe(1);
  });

  it('marks a summary whose child matches as context, not match', () => {
    const c = classify(TREE, ['l-red']);
    expect(rowFilterState(c, 'p1')).toBe('context');
    expect(isRowDimmed(c, 'p1')).toBe(false);
  });

  it('dims a summary with no matching descendants', () => {
    const c = classify(TREE, ['l-red']);
    expect(rowFilterState(c, 'p2')).toBe('dim');
    expect(rowFilterState(c, 'ship')).toBe('dim');
  });

  it('dims a non-matching sibling of a match', () => {
    const c = classify(TREE, ['l-red']);
    expect(isRowDimmed(c, 'build')).toBe(true);
  });

  it('ORs within the facet', () => {
    const c = classify(TREE, ['l-red', 'l-blue']);
    expect(c.matchCount).toBe(2);
    expect(rowFilterState(c, 'p1')).toBe('context');
    expect(rowFilterState(c, 'p2')).toBe('context');
    expect(isRowDimmed(c, 'loose')).toBe(true);
  });

  it('treats a matching summary as a match rather than context', () => {
    const rows = [task('p', { isSummary: true, labels: [RED] }), task('kid', { parentId: 'p' })];
    const c = classify(rows, ['l-red']);
    expect(rowFilterState(c, 'p')).toBe('match');
    expect(contextHint(c, 'p')).toBeNull();
  });
});

describe('zero matches', () => {
  it('suppresses dimming entirely rather than dimming everything', () => {
    const c = classify(TREE, ['l-nonexistent']);
    expect(c.isZeroMatch).toBe(true);
    expect(c.matchCount).toBe(0);
    // Every row reads at full contrast — dimming all of them looks broken.
    for (const t of TREE) expect(isRowDimmed(c, t.id)).toBe(false);
  });

  it('does not hide anything even with hide-non-matching on', () => {
    const c = classify(TREE, ['l-nonexistent']);
    expect(applyHideNonMatching(TREE, c, true)).toHaveLength(TREE.length);
  });
});

describe('context hints', () => {
  it('counts matching leaves against total leaves', () => {
    const c = classify(TREE, ['l-red']);
    // p1 has two leaf children; one carries the label.
    expect(contextHint(c, 'p1')).toBe('1 of 2 match');
  });

  it('does not count sub-phases as work items', () => {
    const rows = [
      task('root', { isSummary: true }),
      task('sub', { parentId: 'root', isSummary: true }),
      task('a', { parentId: 'sub', labels: [RED] }),
      task('b', { parentId: 'sub' }),
    ];
    const c = classify(rows, ['l-red']);
    // Two leaves under root (a, b) — `sub` itself is not a work item.
    expect(contextHint(c, 'root')).toBe('1 of 2 match');
  });

  it('returns null for rows that are not context', () => {
    const c = classify(TREE, ['l-red']);
    expect(contextHint(c, 'design')).toBeNull();
    expect(contextHint(c, 'p2')).toBeNull();
  });

  it('is independent of collapse state', () => {
    // The tally is computed over ALL tasks, so a collapsed p1 keeps its hint.
    const c = classify(TREE, ['l-red']);
    const visibleWhenCollapsed = [TREE[0], TREE[3], TREE[5]];
    expect(contextHint(c, 'p1')).toBe('1 of 2 match');
    expect(visibleWhenCollapsed.map((t) => rowFilterState(c, t.id))).toEqual([
      'context',
      'dim',
      'dim',
    ]);
  });
});

describe('what the consumers read', () => {
  it('gives the engine only the dimmed and the matched rows', () => {
    const h = filterHighlight(classify(TREE, ['l-red']));
    expect([...h!.matched]).toEqual(['design']);
    // p1 is context: in neither set, so it paints at full strength with no marker.
    expect([...h!.dimmed].sort()).toEqual(['build', 'loose', 'p2', 'ship']);
  });

  it('gives the engine nothing when the filter is off or matches nothing', () => {
    expect(filterHighlight(classify(TREE, []))).toBeNull();
    expect(filterHighlight(classify(TREE, ['l-nonexistent']))).toBeNull();
  });

  it('describes a dimmed row and a context row, and says nothing about a match', () => {
    const c = classify(TREE, ['l-red']);
    expect(rowFilterDescription(c, 'build')).toBe("doesn't match filter");
    expect(rowFilterDescription(c, 'p1')).toBe('1 of 2 match');
    expect(rowFilterDescription(c, 'design')).toBeUndefined();
  });

  it('keeps the ancestors of a matching phase whose own tasks do not match', () => {
    const rows = [
      task('root', { isSummary: true }),
      task('phase', { parentId: 'root', isSummary: true, labels: [RED] }),
      task('leaf', { parentId: 'phase' }),
    ];
    const c = classify(rows, ['l-red']);
    expect(rowFilterState(c, 'root')).toBe('context');
    expect(contextHint(c, 'root')).toBeNull();
    expect(applyHideNonMatching(rows, c, true).map((t) => t.id)).toEqual(['root', 'phase']);
  });
});

describe('applyHideNonMatching', () => {
  it('is a no-op when off', () => {
    const c = classify(TREE, ['l-red']);
    expect(applyHideNonMatching(TREE, c, false)).toHaveLength(TREE.length);
  });

  it('keeps matches and context rows, drops the rest', () => {
    const c = classify(TREE, ['l-red']);
    const kept = applyHideNonMatching(TREE, c, true).map((t) => t.id);
    // p1 survives so `design` is not orphaned in the outline.
    expect(kept).toEqual(['p1', 'design']);
  });

  it('is a no-op when the filter is off', () => {
    const c = classify(TREE, []);
    expect(applyHideNonMatching(TREE, c, true)).toHaveLength(TREE.length);
  });
});

describe('robustness', () => {
  it('defaults an unknown row to full contrast, never to dimmed', () => {
    const c = classify(TREE, ['l-red']);
    expect(rowFilterState(c, 'never-seen')).toBe('match');
    expect(isRowDimmed(c, 'never-seen')).toBe(false);
  });

  it('terminates on a cyclic parentId rather than overflowing', () => {
    const rows = [task('a', { parentId: 'b', labels: [RED] }), task('b', { parentId: 'a' })];
    expect(() => classify(rows, ['l-red'])).not.toThrow();
  });

  it('treats a row with no labels field as a non-match', () => {
    const rows = [task('bare')];
    const c = classify(rows, ['l-red']);
    expect(c.isZeroMatch).toBe(true);
  });
});
