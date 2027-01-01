import { describe, expect, it } from 'vitest';
import type { Task } from '@/types';
import {
  capChildren,
  gridFooterText,
  gridWarnings,
  criticalExpandedIds,
  openingExpandedIds,
  openingPhaseIds,
  openingWindow,
  shiftIso,
  v2HiddenColumns,
  v2TaskWidth,
} from './scheduleV2Opening';

const t = (over: Partial<Task> & { id: string }): Task =>
  ({ name: over.id, isSummary: false, parentId: null, status: 'NOT_STARTED', ...over }) as Task;

describe('openingWindow', () => {
  it('fits 12 weeks and starts the window 16 days before today', () => {
    const w = openingWindow('2026-06-15', 840);
    expect(w.pxPerDay).toBe(10);
    // centered 42 days into the window: left edge = today - 16d, today at 19%
    expect(w.centerIso).toBe(shiftIso('2026-06-15', 26));
    expect(16 / 84).toBeLessThan(0.2);
  });
});

describe('openingExpandedIds', () => {
  const tasks = [
    t({ id: 'a', isSummary: true, start: '2026-01-01', finish: '2026-02-01' }),
    t({ id: 'b', isSummary: true, start: '2026-06-01', finish: '2026-07-01' }),
    t({ id: 'b1', isSummary: true, parentId: 'b' }),
    t({ id: 'c', isSummary: true, start: '2026-08-01', finish: '2026-09-01' }),
  ];
  it('opens only the phase containing today, with its nested summaries', () => {
    expect(openingExpandedIds(tasks, '2026-06-15')).toEqual(['b', 'b1']);
  });
  it('falls back to the first unfinished phase when today is in none', () => {
    expect(openingExpandedIds(tasks, '2027-01-01')).toEqual(['a']);
  });
  it('does not match a phase with a missing start or finish as containing today', () => {
    const open = [
      t({ id: 'a', isSummary: true, start: '2026-01-01', finish: '2026-02-01', progress: 100 }),
      t({ id: 'b', isSummary: true, start: '2026-06-01', progress: 50 }),
      t({ id: 'b1', isSummary: true, parentId: 'b' }),
      t({ id: 'c', isSummary: true, finish: '2026-09-01', progress: 0 }),
    ];
    // Neither b nor c can contain today, so the first unfinished phase opens.
    expect(openingExpandedIds(open, '2026-06-15')).toEqual(['b', 'b1']);
  });
  it('returns nothing without phases', () => {
    expect(openingExpandedIds([t({ id: 'x' })], '2026-06-15')).toEqual([]);
  });
});

describe('opening a large plan by its critical path (#5134)', () => {
  // a > a1 > work (critical); b > b1 > work (not); c holds finished critical work.
  const plan = [
    t({ id: 'a', isSummary: true }),
    t({ id: 'a1', isSummary: true, parentId: 'a' }),
    t({ id: 'a1x', parentId: 'a1', isCritical: true }),
    t({ id: 'b', isSummary: true, start: '2026-06-01', finish: '2026-07-01' }),
    t({ id: 'b1', isSummary: true, parentId: 'b' }),
    t({ id: 'b1x', parentId: 'b1' }),
    t({ id: 'c', isSummary: true }),
    t({ id: 'cx', parentId: 'c', isCritical: true, isComplete: true }),
  ];
  const filler = (n: number) =>
    Array.from({ length: n }, (_, i) => t({ id: `f${i}`, parentId: 'b1' }));

  it('opens every level above unfinished critical work and folds the rest', () => {
    expect(criticalExpandedIds(plan)).toEqual(['a', 'a1']);
  });
  it('stops before the level that would pass the row limit, and opens it at the limit', () => {
    // 3 roots, then a's 1 child, then a1's 1 child.
    expect(criticalExpandedIds(plan, 5)).toEqual(['a', 'a1']);
    expect(criticalExpandedIds(plan, 4)).toEqual(['a']);
    expect(criticalExpandedIds(plan, 3)).toEqual([]);
  });
  it('counts a long phase as the ten rows its cap shows', () => {
    const long = [
      t({ id: 'p', isSummary: true }),
      ...Array.from({ length: 50 }, (_, i) => t({ id: `x${i}`, parentId: 'p', isCritical: true })),
    ];
    expect(criticalExpandedIds(long, 11)).toEqual(['p']);
    expect(criticalExpandedIds(long, 10)).toEqual([]);
  });
  it('applies above 1,000 loaded tasks only, and opens by date when nothing is critical', () => {
    const today = '2026-06-15';
    const at = [...plan, ...filler(1000 - plan.length)];
    expect(openingPhaseIds(at, today)).toEqual(['b', 'b1']);
    const over = [...at, t({ id: 'one-more', parentId: 'b1' })];
    expect(openingPhaseIds(over, today)).toEqual(['a', 'a1']);
    const calm = over.map((x) => ({ ...x, isCritical: false }));
    expect(openingPhaseIds(calm, today)).toEqual(['b', 'b1']);
  });
});

describe('capChildren', () => {
  const rows = [
    { id: 'p', parentId: null as string | null },
    ...Array.from({ length: 13 }, (_, i) => ({ id: `c${i}`, parentId: 'p' as string | null })),
    { id: 'g', parentId: 'c12' as string | null },
  ];
  const parentOf = (r: { parentId: string | null }) => r.parentId;
  it('keeps 10 children, hides the rest and their descendants, and counts them', () => {
    const r = capChildren(rows, parentOf, new Set());
    expect(r.rows.map((x) => x.id)).toEqual([
      'p',
      ...Array.from({ length: 10 }, (_, i) => `c${i}`),
    ]);
    expect(r.hiddenByParent.get('p')).toBe(3);
  });
  it('shows everything once the parent is revealed', () => {
    const r = capChildren(rows, parentOf, new Set(['p']));
    expect(r.rows).toHaveLength(rows.length);
    expect(r.hiddenByParent.size).toBe(0);
  });
});

describe('capChildren exemption', () => {
  const rows = [
    { id: 'p', parentId: null as string | null },
    ...Array.from({ length: 13 }, (_, i) => ({ id: `c${i}`, parentId: 'p' as string | null })),
  ];
  it('keeps an exempt row past the cap without revealing its siblings', () => {
    const r = capChildren(rows, (x) => x.parentId, new Set(), undefined, new Set(['p', 'c11']));
    const ids = r.rows.map((x) => x.id);
    expect(ids).toContain('c11');
    expect(ids).not.toContain('c10');
    expect(r.hiddenByParent.get('p')).toBe(2);
  });
});

describe('gridWarnings', () => {
  const rows = [
    t({ id: '1', status: 'IN_PROGRESS' }),
    t({ id: '2', status: 'IN_PROGRESS', plannedStart: '2026-01-01' }),
    t({ id: '3', blockedReason: 'waiting on vendor' }),
    t({ id: 's', isSummary: true, status: 'IN_PROGRESS' }),
  ];
  it('counts leaf tasks, blocked, and no-committed-start; ignores summaries', () => {
    expect(gridWarnings(rows)).toEqual({ total: 3, noCommittedStart: 1, blocked: 1 });
  });
  it('prints only non-zero warnings in the footer', () => {
    expect(gridFooterText({ total: 3, noCommittedStart: 1, blocked: 1 })).toBe(
      '3 tasks · 1 blocked',
    );
    expect(gridFooterText({ total: 1, noCommittedStart: 0, blocked: 0 })).toBe('1 task');
  });
});

describe('the v2 grid fit (#4503)', () => {
  const fit = (pane: number, explicit = {}) => ({
    hidden: v2HiddenColumns(pane, 66),
    taskWidth: v2TaskWidth(pane, 66, explicit),
  });

  it('keeps every default column when 40% holds them', () => {
    // 0.4 * 1662 = 665; 665 - (66 + 346) = 253.
    expect(fit(1662)).toEqual({ hidden: [], taskWidth: 253 });
  });

  it('gives up Mode and Float first, then Finish', () => {
    expect(fit(1182)).toEqual({ hidden: ['mode', 'totalFloat'], taskWidth: 213 });
    expect(fit(1022)).toEqual({ hidden: ['mode', 'totalFloat', 'finish'], taskWidth: 223 });
  });

  it('lets the grid pass 40% rather than squeeze the name', () => {
    expect(fit(700)).toEqual({ hidden: ['mode', 'totalFloat', 'finish'], taskWidth: 208 });
  });

  it('never changes which other columns are hidden when the reader toggles one', () => {
    const before = fit(1182).hidden;
    expect(fit(1182, { mode: true })).toEqual({ hidden: before, taskWidth: 208 });
    expect(fit(1182, { owner: false }).hidden).toEqual(before);
  });

  it('leaves the Timeline its fixed width and its Mode column at every pane size', () => {
    for (const pane of [700, 1022, 1182, 1662, 2400]) {
      expect(v2HiddenColumns(pane, 66, 'timeline')).toEqual([]);
      // 632 - 346 - 66, the same Task width the Timeline had before the 40% grid.
      expect(v2TaskWidth(pane, 66, {}, 'timeline')).toBe(220);
    }
  });

  it('falls back to the fixed width until the pane is measured', () => {
    expect(fit(0)).toEqual({ hidden: [], taskWidth: 220 });
  });
});
