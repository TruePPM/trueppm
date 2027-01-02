import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useSaveAllocation } from './useAllocation';

vi.mock('@/api/client', () => ({
  apiClient: { post: vi.fn().mockResolvedValue({ data: { verdict: {}, saved: true } }) },
}));

it('a saved booking refetches the roster and every load figure that counts bookings', async () => {
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const { result } = renderHook(() => useSaveAllocation(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });

  result.current.mutate({
    project: 'p1',
    resource: 'r1',
    share_pct: 60,
    start: '2026-03-02',
    end: '2026-03-27',
  });

  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(invalidate.mock.calls.map(([filter]) => filter?.queryKey)).toEqual(
    expect.arrayContaining([
      ['project-resource-pool', 'p1'],
      ['people-load'],
      ['capacity-what-if'],
      ['project-overview', 'p1'],
    ]),
  );
});
