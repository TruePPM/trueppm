import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildWbsTree, flattenVisible } from '@/features/grid/buildWbsTree';
import { useWbsStore } from '@/stores/wbsStore';
import type { Task } from '@/types';
import { capChildren, shiftIso } from './scheduleV2Opening';
import { useScheduleV2OpeningStore } from './scheduleV2OpeningStore';
import { useOpeningFolds, useRevealRow } from './useOutlineFolds';

const TODAY = new Date().toISOString().slice(0, 10);

function row(id: string, wbs: string, parentId: string | null, over: Partial<Task> = {}): Task {
  return {
    id,
    wbs,
    name: id,
    parentId,
    isSummary: false,
    progress: 0,
    start: shiftIso(TODAY, -5),
    finish: shiftIso(TODAY, 5),
    ...over,
  } as Task;
}
const phase = (id: string, wbs: string, over: Partial<Task> = {}) =>
  row(id, wbs, null, { isSummary: true, ...over });

const PAST = { start: shiftIso(TODAY, -60), finish: shiftIso(TODAY, -30), progress: 100 };
const PLAN = [
  phase('past', '1', PAST),
  row('past1', '1.1', 'past', PAST),
  phase('now', '2'),
  row('now1', '2.1', 'now'),
];

/** The outline as ScheduleView derives it: folds, then the ten-child cap. */
function useOutline({
  tasks,
  rowId = null,
  projectId = 'p1',
  active = true,
}: {
  tasks: Task[];
  rowId?: string | null;
  projectId?: string;
  active?: boolean;
}) {
  const expandedIds = useWbsStore((s) => s.expandedIds);
  const showAll = useScheduleV2OpeningStore((s) => s.showAll);
  const rows = flattenVisible(buildWbsTree(tasks), expandedIds).map((n) => n.task);
  const capped = capChildren(rows, (t) => t.parentId, showAll);
  useOpeningFolds(active, projectId, tasks);
  const reveal = useRevealRow({
    active,
    rowId,
    tasks,
    visibleTasks: capped.rows,
    hiddenByCap: capped.hiddenByParent,
  });
  return { shown: capped.rows.map((t) => t.id), reveal };
}

describe('shell v2 outline folds (#4758)', () => {
  beforeEach(() => {
    act(() => {
      useWbsStore.setState({ expandedIds: new Set() });
      useScheduleV2OpeningStore.getState().reset();
    });
  });

  it('opens on today’s phase only', () => {
    const { result } = renderHook(useOutline, { initialProps: { tasks: PLAN } });
    expect(result.current.shown).toEqual(['past', 'now', 'now1']);
  });

  it('keeps the phases the reader opened when a task is added or deleted', () => {
    const { result, rerender } = renderHook(useOutline, { initialProps: { tasks: PLAN } });
    act(() => useWbsStore.getState().toggle('past'));
    rerender({ tasks: [...PLAN, row('now2', '2.2', 'now')] });
    expect(result.current.shown).toEqual(['past', 'past1', 'now', 'now1', 'now2']);
    rerender({ tasks: PLAN.filter((t) => t.id !== 'now1') });
    expect(result.current.shown).toEqual(['past', 'past1', 'now']);
  });

  it('keeps a phase the reader folded folded when a task is added elsewhere', () => {
    const { result, rerender } = renderHook(useOutline, { initialProps: { tasks: PLAN } });
    act(() => useWbsStore.getState().toggle('now'));
    rerender({ tasks: [...PLAN, row('loose', '3', null)] });
    expect(result.current.shown).toEqual(['past', 'now', 'loose']);
  });

  it('shows the first child put under a task', () => {
    const { result, rerender } = renderHook(useOutline, { initialProps: { tasks: PLAN } });
    const withChild = PLAN.map((t) => (t.id === 'now1' ? { ...t, isSummary: true } : t));
    rerender({ tasks: [...withChild, row('child', '2.1.1', 'now1')] });
    expect(result.current.shown).toEqual(['past', 'now', 'now1', 'child']);
  });

  it('keeps grouped rows on screen inside their new phase', () => {
    const { result, rerender } = renderHook(useOutline, { initialProps: { tasks: PLAN } });
    rerender({
      tasks: [
        ...PLAN.filter((t) => t.id !== 'now1'),
        row('group', '2.1', 'now', { isSummary: true }),
        row('now1', '2.1.1', 'group'),
      ],
    });
    expect(result.current.shown).toEqual(['past', 'now', 'group', 'now1']);
  });

  it('opens a second project, and a plan that arrives late, on their own today', () => {
    const { result, rerender } = renderHook(useOutline, {
      initialProps: { tasks: [] as Task[], projectId: 'p1' },
    });
    rerender({ tasks: PLAN, projectId: 'p1' });
    expect(result.current.shown).toEqual(['past', 'now', 'now1']);
    const other = PLAN.map((t) => ({
      ...t,
      id: `b-${t.id}`,
      parentId: t.parentId && `b-${t.parentId}`,
    }));
    rerender({ tasks: other, projectId: 'p2' });
    expect(result.current.shown).toEqual(['b-past', 'b-now', 'b-now1']);
  });

  it('leaves the folds alone when inactive', () => {
    const { result } = renderHook(useOutline, { initialProps: { tasks: PLAN, active: false } });
    expect(result.current.shown).toEqual(['past', 'now']);
  });

  it('opens the phase the cursor’s new row landed in, and lets it be folded again', () => {
    const { result, rerender } = renderHook(useOutline, {
      initialProps: { tasks: PLAN, rowId: null as string | null },
    });
    // The cursor moves before the refetch brings the row.
    rerender({ tasks: PLAN, rowId: 'past2' });
    const added = [...PLAN, row('past2', '1.2', 'past', PAST)];
    rerender({ tasks: added, rowId: 'past2' });
    expect(result.current.shown).toContain('past2');
    act(() => useWbsStore.getState().toggle('past'));
    rerender({ tasks: [...added], rowId: 'past2' });
    expect(result.current.shown).not.toContain('past2');
  });

  it('follows the cursor’s row into a folded phase that already holds rows', () => {
    const loose = row('loose', '3', null);
    const { result, rerender } = renderHook(useOutline, {
      initialProps: { tasks: [...PLAN, loose], rowId: 'loose' as string | null },
    });
    rerender({ tasks: [...PLAN, { ...loose, wbs: '1.2', parentId: 'past' }], rowId: 'loose' });
    expect(result.current.shown).toContain('loose');
  });

  it('reveals a row a create form added, past the ten-child cap', () => {
    const many = Array.from({ length: 11 }, (_, i) => row(`p${i}`, `1.${i + 2}`, 'past', PAST));
    const { result, rerender } = renderHook(useOutline, { initialProps: { tasks: PLAN } });
    rerender({ tasks: [...PLAN, ...many] });
    act(() => result.current.reveal('p10'));
    expect(result.current.shown).toContain('p10');
  });
});
