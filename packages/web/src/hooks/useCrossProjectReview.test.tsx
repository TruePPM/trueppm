import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAllPages } from '@/api/pagination';
import { usePendingEdges } from './useCrossProjectReview';

vi.mock('@/api/pagination', () => ({ fetchAllPages: vi.fn() }));

const row = (id: string, pending = true) => ({
  id,
  predecessor: 't-up',
  successor: 't-down',
  dep_type: 'FS',
  lag: 0,
  pending_acceptance: pending,
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('usePendingEdges', () => {
  beforeEach(() => {
    vi.mocked(fetchAllPages).mockReset();
  });

  it('reads pending links by either end, so an upstream-only proposer sees theirs', async () => {
    vi.mocked(fetchAllPages).mockResolvedValue([row('d1')]);
    const ids = ['up'];
    const { result } = renderHook(() => usePendingEdges(ids), { wrapper });

    await waitFor(() => expect(result.current).toHaveLength(1));
    expect(fetchAllPages).toHaveBeenCalledWith('/dependencies/', {
      involves_project: 'up',
      pending_acceptance: 'true',
    });
  });

  it('draws a link once when both ends are open, and never an accepted one', async () => {
    vi.mocked(fetchAllPages).mockResolvedValue([row('d1'), row('d2', false)]);
    const ids = ['up', 'down'];
    const { result } = renderHook(() => usePendingEdges(ids), { wrapper });

    await waitFor(() => expect(fetchAllPages).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.map((e) => e.id)).toEqual(['d1']));
  });
});
