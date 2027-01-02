import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDeleteTimeEntry } from './useTimeEntry';
import { memoryOutboxStorage, queueLogTime, setOutboxStorage } from '@/lib/pwa/outbox';

const deleteMock = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { delete: deleteMock } }));

const qc = new QueryClient();
function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: qc }, children);
}

describe('undoing a time entry offline (#5618)', () => {
  let store: ReturnType<typeof memoryOutboxStorage>;
  beforeEach(() => {
    store = memoryOutboxStorage();
    setOutboxStorage(store);
    qc.setQueryData(['current-user'], { id: 7 });
    onlineManager.setOnline(false);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  });
  afterEach(() => {
    onlineManager.setOnline(true);
    setOutboxStorage(null);
    vi.restoreAllMocks();
  });

  async function undo(entryId: string) {
    const { result } = renderHook(() => useDeleteTimeEntry(), { wrapper });
    await act(() => result.current.mutateAsync({ entryId, entryDate: '2026-04-01' }));
  }

  it('drops a queued one at once instead of pausing until the connection returns', async () => {
    await queueLogTime('7', {
      entryId: 'abc',
      taskId: 't1',
      taskName: 'Pour slab',
      minutes: 60,
      entryDate: '2026-04-01',
      note: '',
      idempotencyKey: 'k',
    });
    await undo('outbox:abc');
    expect(store.rows.size).toBe(0);
  });

  it('keeps the delete of one the server holds on this device', async () => {
    await undo('srv-1');
    expect([...store.rows.values()]).toMatchObject([
      { kind: 'delete_time', state: 'pending', attempts: 0, payload: { entryId: 'srv-1' } },
    ]);
    expect(deleteMock).not.toHaveBeenCalled();
  });
});
