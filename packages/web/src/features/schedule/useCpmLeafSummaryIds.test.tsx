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

beforeEach(() => fetchAllPagesMock.mockReset());

describe('useCpmLeafSummaryIds (#5225)', () => {
  it('asks the server for the critical CPM leaf set when a critical row has children', async () => {
    fetchAllPagesMock.mockResolvedValue([{ id: 'story' }]);
    const tasks = [
      task({ id: 'story', isCritical: true, isSummary: true }),
      task({ id: 'epic', parentId: 'story', taskType: 'epic' }),
    ];
    const { result } = renderHook(() => useCpmLeafSummaryIds('p1', tasks), { wrapper });
    await waitFor(() => expect(result.current.has('story')).toBe(true));
    expect(fetchAllPagesMock).toHaveBeenCalledWith('/tasks/', {
      project: 'p1',
      is_critical: true,
      is_cpm_rollup: false,
    });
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
