import { render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { postMock, currentUser } = vi.hoisted(() => ({
  postMock: vi.fn(),
  currentUser: { value: { id: 7 } as { id: number } | null },
}));
vi.mock('@/api/client', () => ({ apiClient: { post: postMock, patch: vi.fn() } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: currentUser.value }),
}));

import {
  memoryOutboxStorage,
  queueLogTime,
  retryOutboxEntry,
  setOutboxOwner,
  setOutboxStorage,
  useOutboxStore,
  type LogTimePayload,
} from '@/lib/pwa/outbox';
import { OutboxReplayer } from './OutboxReplayer';

function payload(over: Partial<LogTimePayload> = {}): LogTimePayload {
  return {
    taskId: 't1',
    taskName: 'Pour slab',
    minutes: 60,
    entryDate: '2026-12-02',
    note: '',
    idempotencyKey: 'key-1',
    ...over,
  };
}

function refused(status: number): AxiosError {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { detail: 'You cannot log time here.' },
  });
}

let store: ReturnType<typeof memoryOutboxStorage>;

function mount() {
  const qc = new QueryClient();
  if (currentUser.value) qc.setQueryData(['current-user'], currentUser.value);
  return render(
    <QueryClientProvider client={qc}>
      <OutboxReplayer />
    </QueryClientProvider>,
  );
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { value, configurable: true });
}

beforeEach(() => {
  store = memoryOutboxStorage();
  setOutboxStorage(store);
  setOutboxOwner(undefined);
  useOutboxStore.setState({ entries: [] });
  postMock.mockReset();
  currentUser.value = { id: 7 };
  setOnline(true);
});

afterEach(() => {
  setOutboxStorage(null);
  setOnline(true);
});

describe('OutboxReplayer', () => {
  it('drains a write queued while the browser still reports a connection, with no online event', async () => {
    postMock.mockResolvedValue({ data: {} });
    mount();
    await waitFor(() => expect(useOutboxStore.getState().entries).toEqual([]));
    const e = await queueLogTime('7', payload());
    await waitFor(() => expect(store.rows.get(e.id)?.state).toBe('synced'));
    expect(postMock).toHaveBeenCalledWith(
      '/tasks/t1/time-entries/',
      expect.anything(),
      { headers: { 'Idempotency-Key': 'key-1' } },
    );
  });

  it('"Try again" while online sends the refused entry at once, under a new key', async () => {
    postMock.mockRejectedValueOnce(refused(403));
    const e = await queueLogTime('7', payload({ idempotencyKey: 'first' }));
    mount();
    await waitFor(() => expect(store.rows.get(e.id)?.state).toBe('failed'));

    postMock.mockResolvedValue({ data: {} });
    await retryOutboxEntry(e.id);
    await waitFor(() => expect(store.rows.get(e.id)?.state).toBe('synced'));
    expect(postMock).toHaveBeenCalledTimes(2);
    const secondKey = (postMock.mock.calls[1][2] as { headers: Record<string, string> }).headers[
      'Idempotency-Key'
    ];
    expect(secondKey).not.toBe('first');
  });

  it('deletes another user’s entries on confirmation, even offline, and sends nothing', async () => {
    setOnline(false);
    await queueLogTime('8', payload({ idempotencyKey: 'theirs' }));
    const mine = await queueLogTime('7', payload({ idempotencyKey: 'mine' }));
    mount();
    await waitFor(() => expect([...store.rows.keys()]).toEqual([mine.id]));
    expect(postMock).not.toHaveBeenCalled();
    expect(useOutboxStore.getState().entries.map((x) => x.userId)).toEqual(['7']);
  });

  it('does nothing until the live session confirms a user', async () => {
    currentUser.value = null;
    await queueLogTime('7', payload());
    mount();
    window.dispatchEvent(new Event('online'));
    await new Promise((r) => setTimeout(r, 20));
    expect(postMock).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(1);
  });
});
