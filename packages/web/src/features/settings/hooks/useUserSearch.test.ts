import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));

import { useUserSearch } from './useUserSearch';

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, { client }, children);
}

describe('useUserSearch', () => {
  beforeEach(() => getMock.mockReset());

  it('sends the term as `search`', async () => {
    getMock.mockResolvedValue({ data: [{ id: 7, username: 'ann' }] });
    const { result } = renderHook(() => useUserSearch('ann'), { wrapper });

    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(getMock).toHaveBeenCalledExactlyOnceWith('/users/search/', {
      params: { search: 'ann' },
    });
  });

  it('asks for nothing until two characters are typed', () => {
    renderHook(() => useUserSearch(' a '), { wrapper });
    expect(getMock).not.toHaveBeenCalled();
  });
});
