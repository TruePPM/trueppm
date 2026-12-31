import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useWbsStore } from '@/stores/wbsStore';
import type { Task } from '@/types';
import { useFoldAll } from './useFoldAll';

const ROW = 10;
const task = (id: string, parentId: string | null, isSummary = false) =>
  ({ id, parentId, isSummary }) as Task;
const TASKS = [
  task('p1', null, true),
  task('a', 'p1'),
  task('b', 'p1'),
  task('p2', null, true),
  task('c', 'p2'),
  task('d', 'p2'),
];
const SUMMARIES: ReadonlySet<string> = new Set(['p1', 'p2']);

type Options = Partial<Parameters<typeof useFoldAll>[0]>;

function setup(over: Options = {}) {
  // Plain objects: jsdom has no layout, so a real element's scrollTop stays 0.
  const list = { scrollTop: 0 } as HTMLDivElement;
  const canvas = { scrollTop: 0 } as HTMLDivElement;
  const listRef = { current: list };
  const canvasRef = { current: canvas };
  const liveRef = { current: null };
  const hook = renderHook(() => {
    const expanded = useWbsStore((s) => s.expandedIds);
    return useFoldAll({
      allTasks: TASKS,
      visibleTasks: TASKS.filter((t) => !t.parentId || expanded.has(t.parentId)),
      summaryIds: SUMMARIES,
      hiddenByCap: new Map(),
      recurringGroups: new Map(),
      rowsReady: true,
      shellV2: false,
      noStartOnly: false,
      rowHeight: ROW,
      listRef,
      canvasRef,
      liveRef,
      ...over,
    });
  });
  return { hook, list, canvas };
}

describe('useFoldAll', () => {
  beforeEach(() => useWbsStore.getState().expandAll(TASKS.map((t) => t.id)));
  afterEach(() => act(() => useWbsStore.getState().collapseAll()));

  it('puts the nearest listed ancestor of the top row at the top of both panes', () => {
    const { hook, list, canvas } = setup();
    // Part way into "c", the fifth row.
    list.scrollTop = canvas.scrollTop = 4 * ROW + 5;

    act(() => hook.result.current.setAllFolds(false));

    // Only p1 and p2 are left, and "c" belongs to the second.
    expect(list.scrollTop).toBe(ROW);
    expect(canvas.scrollTop).toBe(ROW);
  });

  it('follows the top row down when rows open above it, and only once per fold', () => {
    useWbsStore.getState().expandAll([]);
    const { hook, list, canvas } = setup();
    list.scrollTop = canvas.scrollTop = ROW;

    act(() => hook.result.current.setAllFolds(true));

    expect(list.scrollTop).toBe(3 * ROW);
    expect(canvas.scrollTop).toBe(3 * ROW);

    list.scrollTop = canvas.scrollTop = 7;
    act(() => useWbsStore.getState().toggle('p1'));
    expect(list.scrollTop).toBe(7);
    expect(canvas.scrollTop).toBe(7);
  });

  it('offers nothing while the rows are still loading', () => {
    const { hook } = setup({ rowsReady: false });
    expect(hook.result.current.foldAll).toBeUndefined();
    expect(hook.result.current.foldDisabled).toBe(true);
  });

  it.each<[string, Options]>([
    ['rows held back by the cap', { hiddenByCap: new Map([['p1', 2]]) }],
    [
      'a closed recurring series',
      { recurringGroups: new Map([['s', { isOpen: false } as never]]) },
    ],
  ])('does not count the outline as all open with %s', (_, over) => {
    const { hook } = setup(over);
    expect(hook.result.current.foldAll?.allOpen).toBe(false);
  });

  it('turns folding off under the shell v2 no-committed-start filter', () => {
    const { hook } = setup({ shellV2: true, noStartOnly: true });
    expect(hook.result.current.foldAll?.disabled).toBe(true);
    expect(hook.result.current.foldDisabled).toBe(true);
  });
});
