import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { type ReactNode } from 'react';

const { patchMock } = vi.hoisted(() => ({ patchMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { patch: patchMock } }));

import { useUpdateWorkspaceMember } from './useUpdateWorkspaceMember';

describe('useUpdateWorkspaceMember', () => {
  it('sends the baseline and marks every capacity read stale (#5113)', async () => {
    patchMock.mockResolvedValue({ data: {} });
    const qc = new QueryClient();
    const capacityKeys = [
      ['resource-allocation', 'p1', {}],
      ['utilization', 'p1', '2026-01-01', '2026-02-01'],
      ['resources-heatmap', 'p1', '2026-01-05', 8, 'none'],
      ['resources-summary', 'p1'],
      ['project-resource-pool', 'p1'],
      ['program-resource-contention', 'pg1', {}],
      ['people-load', 8],
    ];
    const unrelated = ['projects'];
    for (const key of [...capacityKeys, unrelated]) qc.setQueryData(key, {});

    const { result } = renderHook(() => useUpdateWorkspaceMember(), {
      wrapper: ({ children }: { children: ReactNode }) =>
        React.createElement(QueryClientProvider, { client: qc }, children),
    });
    await act(() => result.current.mutateAsync({ userId: 'u1', availabilityPercent: 80 }));

    expect(patchMock).toHaveBeenCalledWith('/workspace/members/u1/', { availability_percent: 80 });
    for (const key of capacityKeys) {
      expect(qc.getQueryState(key)?.isInvalidated, key[0] as string).toBe(true);
    }
    expect(qc.getQueryState(unrelated)?.isInvalidated).toBe(false);
  });
});
