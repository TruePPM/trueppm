import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useSprintBacklog } from './useSprintBacklog';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get } }));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('useSprintBacklog', () => {
  it('shows a dash, not an id fragment, when a task has no short id', async () => {
    get.mockResolvedValue({
      data: {
        results: [
          { id: 'abcdef12-0000-0000-0000-000000000000', name: 'No id' },
          { id: 'b', name: 'Numbered', short_id: '7' },
        ],
      },
    });

    const { result } = renderHook(() => useSprintBacklog('p1', 's1'), { wrapper });

    await waitFor(() => expect(result.current.data).toHaveLength(2));
    expect(result.current.data?.map((t) => t.short_id)).toEqual(['—', 'T-7']);
  });
});
