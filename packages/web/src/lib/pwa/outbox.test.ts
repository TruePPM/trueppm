import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { postMock, patchMock, getMock, deleteMock } = vi.hoisted(() => ({
  postMock: vi.fn(),
  patchMock: vi.fn(),
  getMock: vi.fn(),
  deleteMock: vi.fn(),
}));
vi.mock('@/api/client', () => ({
  apiClient: { post: postMock, patch: patchMock, get: getMock, delete: deleteMock },
}));

import {
  discardForeignEntries,
  discardOutboxEntry,
  LOG_TIME_TTL_MS,
  OUTBOX_DRAIN_REQUESTED_EVENT,
  memoryOutboxStorage,
  OUTBOX_ENTRY_ID_PREFIX,
  pruneSynced,
  queueLogTime,
  queueSetStatus,
  refreshOutbox,
  retryOutboxEntry,
  setOutboxOwner,
  setOutboxStorage,
  SYNCED_DISPLAY_MS,
  useOutboxStore,
  type LogTimePayload,
} from './outbox';
import {
  drainOutbox,
  isTransientSendFailure,
  OutboxIdentityError,
  OutboxUndoUnavailableError,
  retryDelayMs,
  sendOutboxEntry,
  undoQueuedTimeEntry,
} from './outboxReplay';
import { PWA_PURGED_EVENT } from './pwaStore';
import { useAuthStore } from '@/stores/authStore';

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

function httpError(status: number, code?: string): AxiosError {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: code ? { detail: `refused ${status}`, code } : { detail: `refused ${status}` },
  });
}

let store: ReturnType<typeof memoryOutboxStorage>;

beforeEach(() => {
  store = memoryOutboxStorage();
  setOutboxStorage(store);
  // Forget any identity a previous test confirmed (a purge also hides the mirror,
  // so the owner filter is lifted after it).
  window.dispatchEvent(new Event(PWA_PURGED_EVENT));
  setOutboxOwner(undefined);
  useOutboxStore.setState({ entries: [] });
  postMock.mockReset();
  patchMock.mockReset();
  getMock.mockReset();
  deleteMock.mockReset();
});

/** `/auth/me/` answers `id` for a request that carried `token`. */
function meAnswers(id: number, token: string) {
  return { data: { id }, config: { headers: { Authorization: `Bearer ${token}` } } };
}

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

describe('outbox owner and drain requests', () => {
  it('asks for a drain when a write is queued and when one is put back in the queue', async () => {
    const onRequest = vi.fn();
    window.addEventListener(OUTBOX_DRAIN_REQUESTED_EVENT, onRequest);
    try {
      const e = await queueLogTime('7', logPayload(), T0);
      expect(onRequest).toHaveBeenCalledTimes(1);
      await store.put({ ...e, state: 'failed' });
      await retryOutboxEntry(e.id);
      expect(onRequest).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(OUTBOX_DRAIN_REQUESTED_EVENT, onRequest);
    }
  });

  it('mirrors only the owner’s entries, and nothing after a purge until an owner is set', async () => {
    await queueLogTime('7', logPayload(), T0);
    await queueLogTime('8', logPayload({ idempotencyKey: 'k8' }), T0 + 1);
    setOutboxOwner('7');
    await refreshOutbox();
    expect(useOutboxStore.getState().entries.map((e) => e.userId)).toEqual(['7']);
    window.dispatchEvent(new Event(PWA_PURGED_EVENT)); // a sign-in keeps the rows
    await refreshOutbox();
    expect(useOutboxStore.getState().entries).toHaveLength(0);
  });

  it('deletes every entry another user queued once a user is confirmed', async () => {
    const mine = await queueLogTime('7', logPayload(), T0);
    await queueLogTime('8', logPayload({ idempotencyKey: 'k8' }), T0 + 1);
    await discardForeignEntries('7');
    expect([...store.rows.keys()]).toEqual([mine.id]);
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

  it('puts a deadlock 409 (`code: conflict`) back to pending on a status change, not conflict', async () => {
    const s = await queueSetStatus(
      '7',
      { taskId: 't1', taskName: 'A', status: 'COMPLETE', baseVersion: 3 },
      T0,
    );
    const l = await queueLogTime('7', logPayload(), T0 + 1);
    const send = vi.fn(() => Promise.reject(httpError(409, 'conflict')));
    const result = await drainOutbox('7', send, now);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ retry: true, attempts: 1, synced: 0 });
    expect(store.rows.get(s.id)).toMatchObject({ state: 'pending', attempts: 1 });
    expect(store.rows.get(l.id)).toMatchObject({ state: 'pending', attempts: 0 });
    expect(isTransientSendFailure(httpError(409, 'conflict'))).toBe(true);
  });

  it('puts a deadlock 409 back to pending on a time entry instead of failing it', async () => {
    const l = await queueLogTime('7', logPayload(), T0);
    const result = await drainOutbox('7', () => Promise.reject(httpError(409, 'conflict')), now);
    expect(result.retry).toBe(true);
    expect(store.rows.get(l.id)).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('still marks a status change conflict on a 409 with another code', async () => {
    const s = await queueSetStatus(
      '7',
      { taskId: 't1', taskName: 'A', status: 'COMPLETE', baseVersion: 3 },
      T0,
    );
    const result = await drainOutbox(
      '7',
      () => Promise.reject(httpError(409, 'sync_conflict')),
      now,
    );
    expect(result.retry).toBe(false);
    expect(store.rows.get(s.id)?.state).toBe('conflict');
    expect(isTransientSendFailure(httpError(409, 'sync_conflict'))).toBe(false);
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

  it('stops at a 401 mid-replay: what went out stays synced, the rest waits for the next session', async () => {
    const a = await queueLogTime('7', logPayload({ idempotencyKey: 'a' }), T0);
    const b = await queueLogTime('7', logPayload({ idempotencyKey: 'b' }), T0 + 1);
    const c = await queueLogTime('7', logPayload({ idempotencyKey: 'c' }), T0 + 2);
    const send = vi
      .fn<(e: unknown) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(httpError(401));
    const result = await drainOutbox('7', send, now);
    expect(send).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ synced: 1, retry: true, attempts: 1 });
    expect(store.rows.get(a.id)?.state).toBe('synced');
    expect(store.rows.get(b.id)).toMatchObject({ state: 'pending', attempts: 1 });
    expect(store.rows.get(c.id)).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('a purge mid-drain stops it and never writes the purged rows back', async () => {
    await queueLogTime('7', logPayload({ idempotencyKey: 'a' }), T0);
    await queueLogTime('7', logPayload({ idempotencyKey: 'b' }), T0 + 1);
    const send = vi.fn(() => {
      // Sign-out lands while the first request is in flight.
      store.rows.clear();
      window.dispatchEvent(new Event(PWA_PURGED_EVENT));
      return Promise.resolve();
    });
    await drainOutbox('7', send, now);
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.rows.size).toBe(0);
  });

  it('re-checks the live user before each send and stops once the session is someone else’s', async () => {
    const a = await queueLogTime('7', logPayload({ idempotencyKey: 'a' }), T0);
    const b = await queueLogTime('7', logPayload({ idempotencyKey: 'b' }), T0 + 1);
    let live = '7';
    const send = vi.fn(() => {
      live = '8'; // a sibling tab signed in as someone else; the refresh swapped the session
      return Promise.resolve();
    });
    await drainOutbox('7', send, now, () => live);
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.rows.get(a.id)?.state).toBe('synced');
    expect(store.rows.get(b.id)?.state).toBe('pending');
  });

  it('holds the trueppm-pwa-outbox Web Lock for the drain where the browser has one', async () => {
    const request = vi.fn((_name: string, cb: () => Promise<void>) => cb());
    Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
    try {
      await queueLogTime('7', logPayload(), T0);
      const result = await drainOutbox('7', () => Promise.resolve(), now);
      expect(request).toHaveBeenCalledWith('trueppm-pwa-outbox', expect.any(Function));
      expect(result).toMatchObject({ synced: 1, retry: false });
    } finally {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('"Try again" on a refused time entry mints a new key and restarts its window', async () => {
    const e = await queueLogTime('7', logPayload({ idempotencyKey: 'old' }), T0);
    await drainOutbox('7', () => Promise.reject(httpError(403)), now);
    expect(store.rows.get(e.id)?.state).toBe('failed');

    // A day later: the old key would replay the cached 403; the new one is fresh.
    const later = T0 + LOG_TIME_TTL_MS + 10;
    await retryOutboxEntry(e.id, later);
    const retried = store.rows.get(e.id);
    expect(retried?.kind === 'log_time' && retried.payload.idempotencyKey).not.toBe('old');
    expect(retried).toMatchObject({ state: 'pending', keyMintedAt: later });
    const send = vi.fn(() => Promise.resolve());
    await drainOutbox('7', send, () => later + 1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.rows.get(e.id)?.state).toBe('synced');
  });

  it('a transient re-send keeps the key it was queued with', async () => {
    const e = await queueLogTime('7', logPayload({ idempotencyKey: 'kept' }), T0);
    await drainOutbox('7', () => Promise.reject(httpError(503)), now);
    const row = store.rows.get(e.id);
    expect(row?.kind === 'log_time' && row.payload.idempotencyKey).toBe('kept');
  });

  it('backs off 5 s doubling, capped at 5 minutes', () => {
    expect(retryDelayMs(1)).toBe(5000);
    expect(retryDelayMs(2)).toBe(10000);
    expect(retryDelayMs(20)).toBe(300000);
  });
});

describe('sendOutboxEntry', () => {
  const AUTH = { pinnedAccessToken: 'tok-a', skipAuthRefresh: true };

  beforeEach(() => {
    useAuthStore.getState().setAccessToken('tok-a');
    getMock.mockResolvedValue(meAnswers(7, 'tok-a'));
  });

  it('sends a time entry with the Idempotency-Key minted when it was queued', async () => {
    postMock.mockResolvedValue({ data: { id: 'srv-1' } });
    const e = await queueLogTime('7', logPayload({ note: 'n' }), T0);
    await expect(sendOutboxEntry(e)).resolves.toBe('srv-1');
    expect(postMock).toHaveBeenCalledWith(
      '/tasks/t1/time-entries/',
      { minutes: 60, entry_date: '2026-12-02', note: 'n' },
      { headers: { 'Idempotency-Key': 'key-1' }, ...AUTH },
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
      { headers: { 'X-Source': 'my_work', 'X-Base-Version': '3' }, ...AUTH },
    );
  });

  it('sends nothing when /auth/me/ says the token now belongs to someone else', async () => {
    // A sibling tab signed in as user 8; this tab's token was refreshed to theirs.
    useAuthStore.getState().setAccessToken('tok-b');
    getMock.mockResolvedValue(meAnswers(8, 'tok-b'));
    const e = await queueLogTime('7', logPayload(), T0);
    await expect(sendOutboxEntry(e)).rejects.toBeInstanceOf(OutboxIdentityError);
    expect(postMock).not.toHaveBeenCalled();
  });

  it('pins the token /auth/me/ answered for, not one the store picked up since', async () => {
    getMock.mockResolvedValue(meAnswers(7, 'tok-confirmed'));
    postMock.mockResolvedValue({ data: {} });
    const e = await queueLogTime('7', logPayload(), T0);
    await sendOutboxEntry(e);
    expect(postMock.mock.calls[0][2]).toMatchObject({
      pinnedAccessToken: 'tok-confirmed',
      skipAuthRefresh: true,
    });
  });

  // The API client's refresh-and-replay would store whatever token the shared
  // cookie mints (after a sibling's sign-in, another user's) and resend the write
  // under it. The send opts out, the drain backs off, and the next send confirms
  // identity again first.
  it('a 401 on a send is not replayed: the entry waits and identity is confirmed again first', async () => {
    const e = await queueLogTime('7', logPayload(), T0);
    postMock.mockRejectedValueOnce(httpError(401));
    const first = await drainOutbox('7', sendOutboxEntry, () => T0 + 1);
    expect(first).toMatchObject({ synced: 0, retry: true, attempts: 1 });
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(postMock.mock.calls[0][2]).toMatchObject({ skipAuthRefresh: true });
    expect(store.rows.get(e.id)?.state).toBe('pending');
    expect(getMock).toHaveBeenCalledTimes(1);

    // Meanwhile the session became user 8's: the next drain asks again and stops.
    getMock.mockResolvedValue(meAnswers(8, 'tok-b'));
    await drainOutbox('7', sendOutboxEntry, () => T0 + 2);
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(store.rows.get(e.id)?.state).toBe('pending');
  });

  it('reuses a confirmation while the token is unchanged', async () => {
    postMock.mockResolvedValue({ data: {} });
    await queueLogTime('7', logPayload({ idempotencyKey: 'a' }), T0);
    await queueLogTime('7', logPayload({ idempotencyKey: 'b' }), T0 + 1);
    await drainOutbox('7', sendOutboxEntry, () => T0 + 2);
    expect(postMock).toHaveBeenCalledTimes(2);
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});

describe('undoQueuedTimeEntry', () => {
  it('discards an entry that has not been sent', async () => {
    const e = await queueLogTime('7', logPayload(), T0);
    await expect(undoQueuedTimeEntry(`${OUTBOX_ENTRY_ID_PREFIX}${e.id}`)).resolves.toBe(
      'discarded',
    );
    expect(store.rows.size).toBe(0);
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('deletes a synced entry on the server, even after its row was pruned', async () => {
    const e = await queueLogTime('7', logPayload(), T0);
    await drainOutbox(
      '7',
      () => Promise.resolve('srv-5'),
      () => T0 + 1,
    );
    expect(store.rows.get(e.id)).toMatchObject({ state: 'synced', serverId: 'srv-5' });
    await pruneSynced(T0 + 1 + SYNCED_DISPLAY_MS);
    expect(store.rows.size).toBe(0);

    deleteMock.mockResolvedValue({});
    await expect(undoQueuedTimeEntry(`${OUTBOX_ENTRY_ID_PREFIX}${e.id}`)).resolves.toBe('deleted');
    expect(deleteMock).toHaveBeenCalledWith('/me/time-entries/srv-5/');
  });

  it('refuses, rather than claim a removal, when the entry may be on the server', async () => {
    const e = await queueLogTime('7', logPayload(), T0);
    store.rows.set(e.id, { ...store.rows.get(e.id)!, state: 'syncing' });
    await expect(undoQueuedTimeEntry(e.id)).rejects.toBeInstanceOf(OutboxUndoUnavailableError);
    expect(store.rows.size).toBe(1);
    expect(deleteMock).not.toHaveBeenCalled();
  });
});

describe('the mirror before an owner is known', () => {
  it('shows nothing from page load until the replayer resolves whose entries these are', async () => {
    vi.resetModules();
    const fresh = await import('./outbox');
    const rows = fresh.memoryOutboxStorage();
    fresh.setOutboxStorage(rows);
    await fresh.queueLogTime('8', logPayload(), T0);
    expect(rows.rows.size).toBe(1);
    expect(fresh.useOutboxStore.getState().entries).toEqual([]);
    fresh.setOutboxOwner('8');
    await fresh.refreshOutbox();
    expect(fresh.useOutboxStore.getState().entries).toHaveLength(1);
    fresh.setOutboxStorage(null);
  });
});

describe('drainOutbox — storage failures', () => {
  it('backs off with an increasing count while storage keeps failing, and resets once it works', async () => {
    const broken = memoryOutboxStorage();
    broken.getAll = () => Promise.reject(new Error('blocked'));
    setOutboxStorage(broken);
    const a = await drainOutbox('7', () => Promise.resolve());
    const b = await drainOutbox('7', () => Promise.resolve());
    expect(a).toMatchObject({ retry: true, attempts: 1 });
    expect(b).toMatchObject({ retry: true, attempts: 2 });
    expect(retryDelayMs(b.attempts)).toBeGreaterThan(retryDelayMs(a.attempts));

    setOutboxStorage(store);
    await expect(drainOutbox('7', () => Promise.resolve())).resolves.toMatchObject({
      retry: false,
    });
    setOutboxStorage(broken);
    await expect(drainOutbox('7', () => Promise.resolve())).resolves.toMatchObject({
      attempts: 1,
    });
  });
});
