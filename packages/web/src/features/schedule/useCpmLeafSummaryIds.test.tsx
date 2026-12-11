import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
import { useCpmLeafSummaryIds } from './useCpmLeafSummaryIds';

const { fetchAllPagesMock } = vi.hoisted(() => ({ fetchAllPagesMock: vi.fn() }));
vi.mock('@/api/pagination', () => ({ fetchAllPages: fetchAllPagesMock }));

const task = (over: Partial<Task>) =>
  ({ id: 't', isCritical: false, isSummary: false, parentId: null, ...over }) as Task;

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

// Braces matter: a returned function is run by vitest as a teardown.
beforeEach(() => {
  fetchAllPagesMock.mockReset();
});

describe('useCpmLeafSummaryIds (#5225)', () => {
  it('asks the server for the critical CPM leaf set when a critical row has children', async () => {
    fetchAllPagesMock.mockResolvedValue([{ id: 'story' }]);
    const tasks = [
      task({ id: 'story', isCritical: true, isSummary: true }),
      task({ id: 'epic', parentId: 'story', taskType: 'epic' }),
      // A critical leaf is not a candidate, so it must stay out of `id__in`.
      task({ id: 'leaf', isCritical: true }),
      task({ id: 'phase', isCritical: true, isSummary: true }),
    ];
    const { result } = renderHook(() => useCpmLeafSummaryIds('p1', tasks), { wrapper });
    await waitFor(() => expect(result.current.has('story')).toBe(true));
    expect(fetchAllPagesMock).toHaveBeenCalledWith('/tasks/', {
      project: 'p1',
      is_critical: true,
      is_cpm_rollup: false,
      id__in: 'phase,story',
    });
  });

  it('splits a long candidate list into several requests and merges the answers', async () => {
    fetchAllPagesMock.mockImplementation((_path: string, params: { id__in: string }) =>
      Promise.resolve(params.id__in.split(',').map((id) => ({ id }))),
    );
    const tasks = Array.from({ length: 101 }, (_, i) =>
      task({ id: `s${i}`, isCritical: true, isSummary: true }),
    );
    const { result } = renderHook(() => useCpmLeafSummaryIds('p1', tasks), { wrapper });
    await waitFor(() => expect(result.current.size).toBe(101));
    expect(fetchAllPagesMock).toHaveBeenCalledTimes(2);
  });

  it('refetches when a candidate child changes, not when an unrelated row does', async () => {
    fetchAllPagesMock.mockResolvedValue([]);
    // One client for the whole test: `wrapper` would build a new one per rerender.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const story = task({ id: 'story', isCritical: true, isSummary: true });
    const child = task({ id: 'child', parentId: 'story', taskType: 'epic' });
    const other = task({ id: 'other', status: 'NOT_STARTED' });
    const { rerender } = renderHook(
      ({ tasks }: { tasks: Task[] }) => useCpmLeafSummaryIds('p1', tasks),
      {
        initialProps: { tasks: [story, child, other] },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(fetchAllPagesMock).toHaveBeenCalledTimes(1));

    const retyped: Task = { ...child, taskType: 'task' };
    rerender({ tasks: [story, retyped, other] });
    await waitFor(() => expect(fetchAllPagesMock).toHaveBeenCalledTimes(2));

    rerender({ tasks: [story, retyped, { ...other, status: 'COMPLETE' }] });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(fetchAllPagesMock).toHaveBeenCalledTimes(2);
  });

  it('does not refetch when the same rows arrive in a different order', async () => {
    fetchAllPagesMock.mockResolvedValue([]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const a = task({ id: 'a', isCritical: true, isSummary: true });
    const b = task({ id: 'b', isCritical: true, isSummary: true });
    const aChild = task({ id: 'a1', parentId: 'a', taskType: 'epic' });
    const bChild = task({ id: 'b1', parentId: 'b', taskType: 'epic' });
    const { rerender } = renderHook(
      ({ tasks }: { tasks: Task[] }) => useCpmLeafSummaryIds('p1', tasks),
      {
        initialProps: { tasks: [a, aChild, b, bChild] },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(fetchAllPagesMock).toHaveBeenCalledTimes(1));
    expect(fetchAllPagesMock).toHaveBeenCalledWith(
      '/tasks/',
      expect.objectContaining({ id__in: 'a,b' }),
    );

    rerender({ tasks: [bChild, b, aChild, a] });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(fetchAllPagesMock).toHaveBeenCalledTimes(1);
  });

  it('asks nothing when no critical row has children', () => {
    const { result } = renderHook(
      () => useCpmLeafSummaryIds('p1', [task({ isCritical: true }), task({ isSummary: true })]),
      { wrapper },
    );
    expect(result.current.size).toBe(0);
    expect(fetchAllPagesMock).not.toHaveBeenCalled();
  });
});
