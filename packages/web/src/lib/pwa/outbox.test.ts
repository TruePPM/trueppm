import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { postMock, patchMock } = vi.hoisted(() => ({ postMock: vi.fn(), patchMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { post: postMock, patch: patchMock } }));

import {
  discardOutboxEntry,
  LOG_TIME_TTL_MS,
  memoryOutboxStorage,
  OUTBOX_ENTRY_ID_PREFIX,
  pruneSynced,
  queueLogTime,
  queueSetStatus,
  retryOutboxEntry,
  setOutboxStorage,
  SYNCED_DISPLAY_MS,
  useOutboxStore,
  type LogTimePayload,
} from './outbox';
import { drainOutbox, retryDelayMs, sendOutboxEntry } from './outboxReplay';
import { PWA_PURGED_EVENT } from './pwaStore';

const T0 = 1_800_000_000_000;

function logPayload(over: Partial<LogTimePayload> = {}): LogTimePayload {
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

function httpError(status: number): AxiosError {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { detail: `refused ${status}` },
  });
}

let store: ReturnType<typeof memoryOutboxStorage>;

beforeEach(() => {
  store = memoryOutboxStorage();
  setOutboxStorage(store);
  useOutboxStore.setState({ entries: [] });
  postMock.mockReset();
  patchMock.mockReset();
});

afterEach(() => setOutboxStorage(null));

describe('outbox storage', () => {
  it('persists a queued time entry as pending and mirrors it for rendering', async () => {
    const entry = await queueLogTime('7', logPayload(), T0);
    expect(store.rows.get(entry.id)).toMatchObject({
      kind: 'log_time',
      userId: '7',
      state: 'pending',
      attempts: 0,
      createdAt: T0,
    });
    expect(useOutboxStore.getState().entries).toHaveLength(1);
  });

  it('replaces an unsent status change on the same task, keeping the first base version', async () => {
    await queueSetStatus(
      '7',
      { taskId: 't1', taskName: 'A', status: 'IN_PROGRESS', baseVersion: 3 },
      T0,
    );
    await queueSetStatus(
      '7',
      { taskId: 't1', taskName: 'A', status: 'COMPLETE', baseVersion: 4 },
      T0 + 5,
    );
    const rows = [...store.rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      createdAt: T0,
      payload: { status: 'COMPLETE', baseVersion: 3 },
    });
  });

  it('discards by entry id or by the placeholder id a queued time entry is returned under', async () => {
    const a = await queueLogTime('7', logPayload(), T0);
    const b = await queueLogTime('7', logPayload({ idempotencyKey: 'key-2' }), T0 + 1);
    await discardOutboxEntry(a.id);
    await discardOutboxEntry(`${OUTBOX_ENTRY_ID_PREFIX}${b.id}`);
    expect(store.rows.size).toBe(0);
    expect(useOutboxStore.getState().entries).toHaveLength(0);
  });

  it('prunes synced entries only after they have been shown', async () => {
    const e = await queueLogTime('7', logPayload(), T0);
    await store.put({ ...e, state: 'synced', syncedAt: T0 });
    await pruneSynced(T0 + SYNCED_DISPLAY_MS - 1);
    expect(store.rows.size).toBe(1);
    await pruneSynced(T0 + SYNCED_DISPLAY_MS);
    expect(store.rows.size).toBe(0);
  });

  it('clears the mirror when the PWA data is purged (sign-out)', async () => {
    await queueLogTime('7', logPayload(), T0);
    window.dispatchEvent(new Event(PWA_PURGED_EVENT));
    expect(useOutboxStore.getState().entries).toHaveLength(0);
  });
});

describe('drainOutbox', () => {
  const now = () => T0 + 1000;

  it('replays oldest first and marks each synced', async () => {
    const order: string[] = [];
    await queueLogTime('7', logPayload({ idempotencyKey: 'second' }), T0 + 2);
    await queueLogTime('7', logPayload({ idempotencyKey: 'first' }), T0 + 1);
    const result = await drainOutbox(
      '7',
      (e) => {
        if (e.kind === 'log_time') order.push(e.payload.idempotencyKey);
        return Promise.resolve();
      },
      now,
    );
    expect(order).toEqual(['first', 'second']);
    expect(result).toMatchObject({ synced: 2, retry: false });
    expect([...store.rows.values()].every((e) => e.state === 'synced')).toBe(true);
  });

  it('never sends another user’s queue: entries of a different user are deleted', async () => {
    await queueLogTime('7', logPayload(), T0);
    const send = vi.fn(() => Promise.resolve());
    await drainOutbox('8', send, now);
    expect(send).not.toHaveBeenCalled();
    expect(store.rows.size).toBe(0);
  });

  it('stops at a transient failure and keeps the entry pending with one more attempt', async () => {
    const a = await queueLogTime('7', logPayload({ idempotencyKey: 'a' }), T0);
    const b = await queueLogTime('7', logPayload({ idempotencyKey: 'b' }), T0 + 1);
    const send = vi.fn(() => Promise.reject(httpError(503)));
    const result = await drainOutbox('7', send, now);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ retry: true, attempts: 1, synced: 0 });
    expect(store.rows.get(a.id)).toMatchObject({ state: 'pending', attempts: 1 });
    expect(store.rows.get(b.id)).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('treats no response (still offline) as transient', async () => {
    const a = await queueLogTime('7', logPayload(), T0);
    await drainOutbox('7', () => Promise.reject(new AxiosError('Network Error')), now);
    expect(store.rows.get(a.id)?.state).toBe('pending');
  });

  it('marks a 409 on a status change as a conflict and a 403 as failed, without retrying', async () => {
    const s = await queueSetStatus(
      '7',
      { taskId: 't1', taskName: 'A', status: 'COMPLETE', baseVersion: 3 },
      T0,
    );
    const l = await queueLogTime('7', logPayload(), T0 + 1);
    const send = vi.fn((e: { kind: string }) =>
      Promise.reject(httpError(e.kind === 'set_status' ? 409 : 403)),
    );
    const result = await drainOutbox('7', send, now);
    expect(result.retry).toBe(false);
    expect(store.rows.get(s.id)?.state).toBe('conflict');
    expect(store.rows.get(l.id)).toMatchObject({ state: 'failed', error: 'refused 403' });
  });

  it('expires a time entry older than the idempotency window instead of sending it', async () => {
    const e = await queueLogTime('7', logPayload(), T0);
    const send = vi.fn(() => Promise.resolve());
    await drainOutbox('7', send, () => T0 + LOG_TIME_TTL_MS + 1);
    expect(send).not.toHaveBeenCalled();
    expect(store.rows.get(e.id)?.state).toBe('expired');

    // "Send anyway" is the user accepting the risk: it sends past the window.
    await retryOutboxEntry(e.id);
    await drainOutbox('7', send, () => T0 + LOG_TIME_TTL_MS + 2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.rows.get(e.id)?.state).toBe('synced');
  });

  it('backs off 5 s doubling, capped at 5 minutes', () => {
    expect(retryDelayMs(1)).toBe(5000);
    expect(retryDelayMs(2)).toBe(10000);
    expect(retryDelayMs(20)).toBe(300000);
  });
});

describe('sendOutboxEntry', () => {
  it('sends a time entry with the Idempotency-Key minted when it was queued', async () => {
    postMock.mockResolvedValue({ data: {} });
    const e = await queueLogTime('7', logPayload({ note: 'n' }), T0);
    await sendOutboxEntry(e);
    expect(postMock).toHaveBeenCalledWith(
      '/tasks/t1/time-entries/',
      { minutes: 60, entry_date: '2026-12-02', note: 'n' },
      { headers: { 'Idempotency-Key': 'key-1' } },
    );
  });

  it('sends a status change with X-Base-Version and the My Work source', async () => {
    patchMock.mockResolvedValue({ data: {} });
    const e = await queueSetStatus(
      '7',
      { taskId: 't1', taskName: 'A', status: 'COMPLETE', baseVersion: 3 },
      T0,
    );
    await sendOutboxEntry(e);
    expect(patchMock).toHaveBeenCalledWith(
      '/tasks/t1/',
      { status: 'COMPLETE' },
      { headers: { 'X-Source': 'my_work', 'X-Base-Version': '3' } },
    );
  });
});
