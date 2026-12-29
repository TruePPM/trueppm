import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useResourceAssignments } from './useResourceAssignments';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));

const row = (id: string) => ({
  id,
  task: `t-${id}`,
  task_name: `Task ${id}`,
  project: 'p1',
  project_name: 'P',
  status: 'NOT_STARTED',
  percent_complete: 0,
  units: '1.00',
});

describe('useResourceAssignments', () => {
  it('follows next so assignments past the first page are listed', async () => {
    getMock
      .mockResolvedValueOnce({
        data: {
          results: [row('a1')],
          next: 'http://x/api/v1/resources/r1/assignments/?page=2',
        },
      })
      .mockResolvedValueOnce({ data: { results: [row('a2')], next: null } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useResourceAssignments('r1'), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.map((a) => a.id)).toEqual(['a1', 'a2']);
  });
});
