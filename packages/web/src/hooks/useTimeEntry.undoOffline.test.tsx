import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDeleteTimeEntry } from './useTimeEntry';

const discard = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('@/lib/pwa/outboxReplay', () => ({
  OutboxUndoUnavailableError: class extends Error {},
  undoQueuedTimeEntry: discard,
}));

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: new QueryClient() }, children);
}

describe('undoing a queued time entry offline (#5618)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it('discards it at once instead of pausing until the connection returns', async () => {
    onlineManager.setOnline(false);
    const { result } = renderHook(() => useDeleteTimeEntry(), { wrapper });
    await act(() => result.current.mutateAsync({ entryId: 'outbox:abc', entryDate: '2026-04-01' }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(discard).toHaveBeenCalledWith('outbox:abc');
  });
});
