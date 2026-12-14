import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useTaskAssignments } from './useTaskAssignments';

const get = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { get: (...a: unknown[]) => get(...a) as unknown } }));

describe('useTaskAssignments', () => {
  it('converts the decimal-string units on the wire to a number (#4484)', async () => {
    get.mockResolvedValue({
      data: { results: [{ id: 'a1', resource: 'r1', resource_name: 'Ada', units: '1.00' }] },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(() => useTaskAssignments('t1'), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children),
    });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(result.current.data?.[0].units).toBe(1);
  });
});
