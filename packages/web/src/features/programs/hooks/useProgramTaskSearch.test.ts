import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn<(url: string) => unknown>() }));

vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));

import { useProgramTaskSearch } from './useProgramTaskSearch';

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

/** The path and the query parameters of the only request sent. */
function requested(): [string, Record<string, string>] {
  expect(getMock).toHaveBeenCalledOnce();
  const url = new URL(getMock.mock.calls[0][0], 'https://api.test');
  return [url.pathname, Object.fromEntries(url.searchParams)];
}

describe('useProgramTaskSearch', () => {
  beforeEach(() => {
    getMock.mockReset();
    getMock.mockResolvedValue({ data: [{ id: 't1', name: 'Pour' }] });
  });

  it('sends the trimmed term as `search`, and the project to leave out', async () => {
    const { result } = renderHook(() => useProgramTaskSearch('prog', ' pour & cure ', 'proj'), {
      wrapper,
    });
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(requested()).toEqual([
      '/programs/prog/task-search/',
      { search: 'pour & cure', exclude_project: 'proj' },
    ]);
  });

  it('leaves `exclude_project` out when there is none', async () => {
    const { result } = renderHook(() => useProgramTaskSearch('prog', 'pour', null), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requested()[1]).toEqual({ search: 'pour' });
  });

  it.each([
    ['no program', null, 'pour'],
    ['a blank term', 'prog', '   '],
  ])('asks for nothing with %s', (_name, program, term) => {
    renderHook(() => useProgramTaskSearch(program, term, 'proj'), { wrapper });
    expect(getMock).not.toHaveBeenCalled();
  });
});
