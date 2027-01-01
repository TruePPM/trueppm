import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { RECALCULATION_DEBOUNCE_MS } from '@/hooks/useAfterRecalculation';
import { MAX_MOVE_PAGES } from '@/hooks/useBaselineMoves';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { REFUSED_POLL_INTERVAL_MS, useWsConnectionStore } from '@/stores/wsConnectionStore';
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
  return { ...hook, setBaselineMoves, client };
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
    // No causes: the chart shows none, and they would cost the server a CPM pass a page.
    expect(get).toHaveBeenCalledWith(
      '/projects/p/baselines/b1/variance/?min_days=3&causes=false&order=move_size',
      { signal: expect.any(AbortSignal) as AbortSignal },
    );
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

  it('keeps the last answer when a refresh fails, and says it is out of date', async () => {
    get.mockResolvedValueOnce({ data: { results: [row('a', 3)], next: null } });
    get.mockRejectedValueOnce(new Error('429'));
    get.mockResolvedValue({ data: { results: [], next: null } });
    const { result, setBaselineMoves, client } = setup();
    await waitFor(() => expect(result.current.label).toBe('Moved from baseline'));

    await act(() => client.invalidateQueries({ queryKey: ['baselines'] }));
    await waitFor(() => expect(result.current.label).toBe('Moved from baseline (out of date)'));
    expect(result.current.entry).toBe('Moved from baseline (out of date)');
    expect(setBaselineMoves.mock.lastCall![0]).toMatchObject({ all: false });
    expect(result.current.slipShown).toBe(true);

    // The next read that works clears it.
    await act(() => client.invalidateQueries({ queryKey: ['baselines'] }));
    await waitFor(() => expect(result.current.note).toBe('Nothing listed moved from baseline'));
  });

  it('does not say nothing moved as news when the refresh failed', async () => {
    get.mockResolvedValueOnce({ data: { results: [], next: null } });
    get.mockRejectedValueOnce(new Error('429'));
    const { result, client } = setup({ threshold: 3 });
    await waitFor(() => expect(result.current.drawable).toBe(true));
    await act(() => client.invalidateQueries({ queryKey: ['baselines'] }));
    await waitFor(() =>
      expect(result.current.entry).toBe('Nothing listed moved 3+ days from baseline (out of date)'),
    );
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

  it('re-reads once per burst of recalculations', async () => {
    get.mockResolvedValue({ data: { results: [row('a', 3)], next: null } });
    const { result } = setup();
    await waitFor(() => expect(result.current.drawable).toBe(true));
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) {
        act(() => useSchedulerStore.getState().setCpmComplete());
        act(() => void vi.advanceTimersByTime(RECALCULATION_DEBOUNCE_MS - 1));
      }
      expect(get).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls for a caller the live socket refuses, such as a Viewer', async () => {
    get.mockResolvedValue({ data: { results: [row('a', 3)], next: null } });
    const before = useWsConnectionStore.getState().state;
    vi.useFakeTimers();
    try {
      act(() => useWsConnectionStore.getState().markRefused());
      setup();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(get).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(REFUSED_POLL_INTERVAL_MS));
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      act(() => useWsConnectionStore.setState({ state: before }));
      vi.useRealTimers();
    }
  });

  it('a newer read aborts the page loop of the one before it', async () => {
    const signals: AbortSignal[] = [];
    let release: (() => void) | undefined;
    const next = 'http://h/api/v1/projects/p/baselines/b1/variance/?page=2';
    get.mockImplementation((_path: string, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise((resolve, reject) => {
        // As axios does: an aborted request rejects.
        signal.addEventListener('abort', () => reject(new Error('canceled')));
        release = () => resolve({ data: { results: [row('a', 3)], next } });
      });
    });
    vi.useFakeTimers();
    try {
      setup();
      const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
      await settle();
      expect(signals).toHaveLength(1);
      release?.();
      await settle();
      expect(signals).toHaveLength(2); // page 2 of the first read

      act(() => useSchedulerStore.getState().setCpmComplete());
      await act(() => vi.advanceTimersByTimeAsync(RECALCULATION_DEBOUNCE_MS));
      expect(signals.map((s) => s.aborted)).toEqual([true, true, false]);
      // Nothing of the aborted read goes on to a page 3.
      await settle();
      expect(get).toHaveBeenCalledTimes(3);
      expect(get.mock.lastCall![0]).not.toContain('page=');
    } finally {
      vi.useRealTimers();
    }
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
