import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDeleteTimeEntry } from './useTimeEntry';
import { useTimesheetCell } from './useWeekTimesheet';
import { OfflineChangesPanel } from '@/features/pwa/OfflineChangesPanel';
import {
  memoryOutboxStorage,
  queueLogTime,
  setOutboxStorage,
  useOutboxStore,
} from '@/lib/pwa/outbox';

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
    const deleted = { minutes: 60, taskId: 't1', taskName: 'Pour slab' };
    await act(() => result.current.mutateAsync({ entryId, entryDate: '2026-04-01', ...deleted }));
  }

  /** The panel as it reads once every queued row has been refused. */
  function stopAndShowPanel() {
    const rows = [...store.rows.values()].map((row) => ({ ...row, state: 'failed' as const }));
    act(() => useOutboxStore.setState({ entries: rows }));
    render(createElement(OfflineChangesPanel), { wrapper });
  }

  it('says what a stopped delete removed (#3358)', async () => {
    await undo('srv-1');
    stopAndShowPanel();
    expect(screen.getByText('Delete 1:00 on Pour slab · Wed, Apr 1')).toBeInTheDocument();
  });

  it('says what a cleared cell held, not the 0 typed over it (#3358)', async () => {
    const { result } = renderHook(() => useTimesheetCell('2026-03-30'), { wrapper });
    const meta = {
      taskId: 't1',
      taskShortId: 'T-1',
      taskName: 'Pour slab',
      projectId: 'p1',
      projectCode: 'TW',
      projectName: 'Tower',
    };
    await act(() =>
      result.current.mutateAsync({
        meta,
        date: '2026-04-01',
        minutes: 0,
        entryId: 'srv-2',
        previousMinutes: 90,
      }),
    );
    stopAndShowPanel();
    expect(screen.getByText('Delete 1:30 on Pour slab · Wed, Apr 1')).toBeInTheDocument();
  });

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
