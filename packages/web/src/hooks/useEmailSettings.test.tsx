import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { useEmailHealth } from './useEmailSettings';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api', () => ({ apiClient: { get } }));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient();
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('useEmailHealth', () => {
  it('reads the deliverability path, not the deprecated 0.4 alias', async () => {
    get.mockResolvedValue({ data: { available: false } });
    const { result } = renderHook(() => useEmailHealth(), { wrapper });
    await act(async () => {
      await result.current.refetch();
    });
    expect(get).toHaveBeenCalledWith('/health/email/deliverability/');
  });
});
