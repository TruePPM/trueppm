import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));

import { invalidateCommitmentHealth } from '@/lib/gettingStartedCache';
import { useProgramsHealthSummary } from './useProgramsHealthSummary';

const row = (id: string, band: string, reason: string | null = null) => ({
  id,
  name: id,
  health_band: band,
  health_reason: reason,
});
const page = (results: unknown[], next: string | null = null) => ({
  data: { count: 9, next, previous: null, results },
});

describe('useProgramsHealthSummary', () => {
  let qc: QueryClient;
  const render = () =>
    renderHook(() => useProgramsHealthSummary(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: qc }, children),
    });
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    getMock.mockReset();
  });

  it('reads every page, and an unknown band as not computable', async () => {
    getMock
      .mockResolvedValueOnce(
        page(
          [row('a', 'critical'), row('b', 'not_computable', 'no_projects')],
          'http://api/api/v1/programs/health-summary/?page=2',
        ),
      )
      .mockResolvedValueOnce(page([row('c', 'a_later_band')]));
    const { result } = render();
    await waitFor(() => expect(result.current.data).toHaveLength(3));
    expect(getMock.mock.calls.map((c) => c[0] as string)).toEqual([
      '/programs/health-summary/',
      '/programs/health-summary/?page=2',
    ]);
    expect(result.current.data?.map((r) => [r.healthBand, r.healthReason])).toEqual([
      ['critical', null],
      ['not_computable', 'no_projects'],
      ['not_computable', null],
    ]);
  });

  it('reports a failed read as an error with no rows', async () => {
    getMock.mockRejectedValue(new Error('boom'));
    const { result } = render();
    await waitFor(() => expect(result.current.error?.message).toBe('boom'));
    expect(result.current.data).toBeUndefined();
  });

  it('refetches with the project bands when a commitment moves', async () => {
    getMock.mockResolvedValueOnce(page([row('a', 'on_track')]));
    const { result } = render();
    await waitFor(() => expect(result.current.data?.[0].healthBand).toBe('on_track'));
    getMock.mockResolvedValueOnce(page([row('a', 'critical')]));
    invalidateCommitmentHealth(qc, 'some-project');
    await waitFor(() => expect(result.current.data?.[0].healthBand).toBe('critical'));
  });
});
