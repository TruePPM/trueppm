import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MAX_MOVE_PAGES } from '@/hooks/useBaselineMoves';
import type { Task } from '@/types';
import type { GanttEngine } from './engine';
import { baselineMarkItems, useBaselineMarks } from './useBaselineMarks';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api', () => ({ apiClient: { get } }));

const task = (id: string) =>
  ({
    id,
    start: '2026-04-06',
    finish: '2026-04-15',
    isSummary: false,
    isMilestone: false,
  }) as Task;
const DATES = new Map([
  ['a', { start: '2026-04-06', finish: '2026-04-10' }],
  ['b', { start: '2026-04-06', finish: '2026-04-15' }],
]);
const row = (task_id: string, finish: number) => ({
  task_id,
  start_delta_working_days: 0,
  finish_delta_working_days: finish,
});

function setup(over: Partial<Parameters<typeof useBaselineMarks>[0]> = {}) {
  const setBaselineMoves = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const engine = { setBaselineMoves } as unknown as GanttEngine;
  const tasks = [task('a'), task('b')];
  const hook = renderHook(
    () =>
      useBaselineMarks({
        enabled: true,
        engine,
        projectId: 'p',
        baselineId: 'b1',
        baselineLabel: undefined,
        dates: DATES,
        tasks,
        threshold: 1,
        showAll: false,
        ...over,
      }),
    { wrapper },
  );
  return { ...hook, setBaselineMoves };
}

// Braces matter: a returned mock would run as this hook's teardown.
beforeEach(() => {
  get.mockReset();
});

describe('useBaselineMarks', () => {
  it('asks the server with the threshold and hands the engine its answer', async () => {
    get.mockResolvedValue({ data: { results: [row('a', 3)], next: null } });
    const { result, setBaselineMoves } = setup({ threshold: 3 });
    // Nothing is drawn, or named, until the answer is in.
    expect(result.current.drawable).toBe(false);
    await waitFor(() => expect(result.current.drawable).toBe(true));
    expect(get).toHaveBeenCalledWith('/projects/p/baselines/b1/variance/?min_days=3');
    expect(setBaselineMoves).toHaveBeenLastCalledWith({
      byTask: new Map([['a', { start: 0, finish: 3 }]]),
      all: false,
    });
    expect(result.current).toMatchObject({
      label: 'Moved 3+ days from baseline',
      note: undefined,
      slipShown: true,
    });
  });

  it('says so when no listed task moved', async () => {
    get.mockResolvedValue({ data: { results: [row('folded', 9)], next: null } });
    const { result } = setup();
    await waitFor(() => expect(result.current.drawable).toBe(true));
    expect(result.current.note).toBe('Nothing listed moved from baseline');
    expect(result.current.slipShown).toBe(false);
  });

  it('outlines every bar, and says why, when the server cannot answer', async () => {
    get.mockImplementation(() => Promise.reject(new Error('429')));
    const { result, setBaselineMoves } = setup();
    await waitFor(() => expect(result.current.drawable).toBe(true));
    expect(setBaselineMoves).toHaveBeenLastCalledWith({ byTask: new Map(), all: true });
    expect(result.current.label).toBe('Baseline: could not check what moved');
    expect(result.current.note).toBeUndefined();
  });

  it('stops at the page limit and says how many moves it drew', async () => {
    let page = 0;
    get.mockImplementation(() =>
      Promise.resolve({
        data: {
          results: [row(page === 0 ? 'a' : `x${page}`, 3)],
          next: `http://h/api/v1/projects/p/baselines/b1/variance/?min_days=1&page=${++page + 1}`,
        },
      }),
    );
    const { result } = setup();
    await waitFor(() => expect(result.current.drawable).toBe(true));
    expect(get).toHaveBeenCalledTimes(MAX_MOVE_PAGES);
    expect(result.current.label).toBe(`${MAX_MOVE_PAGES} largest moves from baseline`);
  });

  it('asks nothing on shell v1, and nothing while the baseline is hidden', () => {
    const v1 = setup({ enabled: false });
    expect(v1.result.current).toMatchObject({ drawable: true, label: undefined });
    expect(v1.setBaselineMoves).toHaveBeenLastCalledWith(null);
    expect(setup({ baselineId: null }).result.current.drawable).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('baselineMarkItems', () => {
  it('offers the settings only while there are marks to change', () => {
    const base = {
      shown: true,
      phone: false,
      threshold: 3 as const,
      showAll: false,
      onThreshold: vi.fn(),
      onShowAll: vi.fn(),
    };
    const items = baselineMarkItems(base);
    expect(items.map((i) => [i.label, i.checked])).toEqual([
      ['Mark moves of 1+ working day', false],
      ['Mark moves of 3+ working days', true],
      ['Mark moves of 5+ working days', false],
      ['All baseline bars', false],
    ]);
    items[2].onSelect();
    items[3].onSelect();
    expect(base.onThreshold).toHaveBeenCalledWith(5);
    expect(base.onShowAll).toHaveBeenCalledWith(true);
    expect(baselineMarkItems({ ...base, shown: false })).toEqual([]);
    expect(baselineMarkItems({ ...base, phone: true })).toEqual([]);
  });
});
