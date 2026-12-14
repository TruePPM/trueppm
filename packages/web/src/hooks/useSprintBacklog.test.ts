import { describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock },
}));

import { useSprintBacklog } from './useSprintBacklog';

describe('useSprintBacklog', () => {
  it('reads assignment units as a number, not the wire decimal string', async () => {
    getMock.mockResolvedValue({
      data: {
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            id: 't1',
            name: 'Sprint task',
            wbs_path: '1',
            status: 'NOT_STARTED',
            story_points: 3,
            is_critical: false,
            assignments: [{ resource_id: 'r1', resource_name: 'Ada', units: '0.50' }],
          },
        ],
      },
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);

    const { result } = renderHook(() => useSprintBacklog('proj-1', 'sprint-1'), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.[0].assignments[0].units).toBe(0.5);
  });

  it('shows a dash, not an id fragment, when a task has no short id', async () => {
    getMock.mockResolvedValue({
      data: {
        results: [
          { id: 'abcdef12-0000-0000-0000-000000000000', name: 'No id' },
          { id: 'b', name: 'Numbered', short_id: '7' },
        ],
      },
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);

    const { result } = renderHook(() => useSprintBacklog('p1', 's1'), { wrapper });

    await waitFor(() => expect(result.current.data).toHaveLength(2));
    expect(result.current.data?.map((t) => t.short_id)).toEqual(['—', 'T-7']);
  });
});
