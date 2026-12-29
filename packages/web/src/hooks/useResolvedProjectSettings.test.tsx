import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useResolvedProjectSettings } from './useResolvedProjectSettings';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get } }));

describe('useResolvedProjectSettings', () => {
  it('refetches on every visit, since program and workspace saves do not invalidate it', async () => {
    get.mockResolvedValueOnce({ data: { rev: 1 } }).mockResolvedValue({ data: { rev: 2 } });
    // Same default staleTime as the app client, which the hook has to override.
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    const first = renderHook(() => useResolvedProjectSettings('p1'), { wrapper });
    await waitFor(() => expect(first.result.current.data).toEqual({ rev: 1 }));
    first.unmount();

    const second = renderHook(() => useResolvedProjectSettings('p1'), { wrapper });
    await waitFor(() => expect(second.result.current.data).toEqual({ rev: 2 }));
    expect(get).toHaveBeenCalledTimes(2);
  });
});
