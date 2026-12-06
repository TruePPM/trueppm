import { describe, expect, it, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';

import { useReconcileStore } from '@/stores/reconcileStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import type { Task } from '@/types';

import { RELOAD_EXPECT_WINDOW_MS, useScheduleReconciliation } from './useScheduleReconciliation';

function task(id: string, start: string, finish: string): Task {
  return { id, name: id, start, finish } as Task;
}

function mount(initial: Task[], qc = new QueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: qc }, children);
  return renderHook(({ tasks }) => useScheduleReconciliation('p1', tasks), {
    initialProps: { tasks: initial },
    wrapper,
  });
}

const A = task('a', '2026-01-05', '2026-01-09');
const A_MOVED = task('a', '2026-01-12', '2026-01-16');

beforeEach(() => {
  useReconcileStore.setState({
    projectId: null,
    entries: {},
    unitemizedRun: null,
    reloadExpectedAt: null,
    reviewFilterActive: false,
  });
  useWsConnectionStore.setState({ state: 'live' });
});

describe('useScheduleReconciliation — unexplained snapshot moves (#4949)', () => {
  it('states a reload when a poll moves dates while the socket is down', () => {
    useWsConnectionStore.setState({ state: 'stale' });
    const { rerender } = mount([A]);
    expect(useReconcileStore.getState().unitemizedRun).toBeNull(); // first read is not a move
    rerender({ tasks: [A_MOVED] });
    const run = useReconcileStore.getState().unitemizedRun;
    expect(run).toMatchObject({ count: null, source: 'reloaded' });
    // Never per-task rows (ADR-0784 §D5).
    expect(useReconcileStore.getState().entries).toEqual({});
  });

  it('states a reload after resync_required even once the socket is live again', () => {
    const { rerender } = mount([A]);
    act(() => useReconcileStore.getState().expectReload());
    rerender({ tasks: [A_MOVED] });
    expect(useReconcileStore.getState().unitemizedRun?.source).toBe('reloaded');
    expect(useReconcileStore.getState().reloadExpectedAt).toBeNull();
  });

  it('says nothing for a live-socket refetch (a delta explains it, or the §7 arming run)', () => {
    const { rerender } = mount([A]);
    rerender({ tasks: [A_MOVED] });
    expect(useReconcileStore.getState().unitemizedRun).toBeNull();
  });

  it('ignores an expired reload mark', () => {
    const { rerender } = mount([A]);
    useReconcileStore.setState({ reloadExpectedAt: Date.now() - RELOAD_EXPECT_WINDOW_MS - 1 });
    rerender({ tasks: [A_MOVED] });
    expect(useReconcileStore.getState().unitemizedRun).toBeNull();
  });

  it('says nothing when the snapshot changes no date', () => {
    useWsConnectionStore.setState({ state: 'stale' });
    const { rerender } = mount([A]);
    rerender({ tasks: [{ ...A, name: 'renamed' }] });
    expect(useReconcileStore.getState().unitemizedRun).toBeNull();
  });

  it("says nothing while the planner's own write is in flight", () => {
    useWsConnectionStore.setState({ state: 'stale' });
    const { rerender } = mount([A, task('b', '2026-01-01', '2026-01-02')]);
    act(() =>
      useReconcileStore
        .getState()
        .registerPreview({ taskId: 'b', taskName: 'b', field: 'finish', value: '2026-01-03' }),
    );
    rerender({ tasks: [A_MOVED, task('b', '2026-01-01', '2026-01-03')] });
    expect(useReconcileStore.getState().unitemizedRun).toBeNull();
  });

  it('says nothing while a task mutation is pending (an optimistic patch moved the dates)', () => {
    useWsConnectionStore.setState({ state: 'stale' });
    const qc = new QueryClient();
    vi.spyOn(qc, 'isMutating').mockReturnValue(1);
    const { rerender } = mount([A], qc);
    rerender({ tasks: [A_MOVED] });
    expect(useReconcileStore.getState().unitemizedRun).toBeNull();
  });
});
