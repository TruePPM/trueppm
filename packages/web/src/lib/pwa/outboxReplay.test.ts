import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/client', () => ({ apiClient: {} }));

import {
  discardOutboxEntry,
  isQueued,
  LOG_TIME_TTL_MS,
  logAsNewEntry,
  memoryOutboxStorage,
  queueDeleteTime,
  queueEditTime,
  queueLogTime,
  retryOutboxEntry,
  setOutboxOwner,
  setOutboxStorage,
  TIME_ENTRY_TTL_MS,
  useOutboxStore,
  type OutboxEntry,
} from './outbox';
import { drainOutbox, type OutboxSender } from './outboxReplay';

const T0 = 1_800_000_000_000;
const USER = '7';
const TARGET = { entryId: 'x', taskId: 't1', taskName: 'Pour slab', entryDate: '2026-12-02' };

function refusal(status: number, body: object = {}): AxiosError {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { detail: `refused ${status}`, ...body },
  });
}

const log = (minutes = 60, opts = {}, now = T0) =>
  queueLogTime(USER, { ...TARGET, minutes, note: '', idempotencyKey: 'k' }, now, opts);
const edit = (minutes: number, baseVersion: number | null = 1, now = T0) =>
  queueEditTime(USER, { ...TARGET, minutes, changes: { minutes }, baseVersion }, now);
const clear = (now = T0) => queueDeleteTime(USER, { ...TARGET, minutes: 60 }, now);

let store: ReturnType<typeof memoryOutboxStorage>;
const rows = () => [...store.rows.values()].sort((a, b) => a.createdAt - b.createdAt);
/** kind:state for each row, oldest first. */
const shape = () => rows().map((e) => `${e.kind}:${e.state}`);
const drain = (send: OutboxSender, at = T0 + 1000) => drainOutbox(USER, send, () => at);
const rejectWith = (error: Error) => vi.fn<OutboxSender>(() => Promise.reject(error));
const accept = (version = 1) => vi.fn<OutboxSender>(() => Promise.resolve(version));

beforeEach(() => {
  store = memoryOutboxStorage();
  setOutboxStorage(store);
  setOutboxOwner(undefined);
});
afterEach(() => setOutboxStorage(null));

describe('what each answer does to a time row (ADR-1810 §6)', () => {
  it('200 or 201: done', async () => {
    await log();
    await expect(drain(accept())).resolves.toMatchObject({ synced: 1 });
    expect(shape()).toEqual(['log_time:synced']);
  });

  it.each([404, 410])('%s on a delete: done', async (status) => {
    await clear();
    await expect(drain(rejectWith(refusal(status)))).resolves.toMatchObject({ synced: 1 });
    expect(shape()).toEqual(['delete_time:synced']);
  });

  it('410 entry_deleted: removed, and the person is told', async () => {
    await log();
    const result = await drain(rejectWith(refusal(410, { code: 'entry_deleted' })));
    expect(result).toMatchObject({ synced: 0, retry: false, deletedElsewhere: ['Pour slab'] });
    expect(store.rows.size).toBe(0);
  });

  it('422 entry_id_conflict: failed, and logs again only under a new id', async () => {
    await log();
    await drain(rejectWith(refusal(422, { code: 'entry_id_conflict' })));
    expect(rows()[0]).toMatchObject({ state: 'failed', code: 'entry_id_conflict' });
    await logAsNewEntry('x', T0);
    const [fresh] = rows();
    expect(fresh).toMatchObject({ state: 'pending', attempts: 0, payload: { minutes: 60 } });
    expect(fresh.id).not.toBe('x');
    expect(fresh.payload).toMatchObject({ entryId: fresh.id });
  });

  it('409 time_week_locked: failed with the server’s message and the time kept', async () => {
    await log(75);
    const locked = refusal(409, { code: 'time_week_locked', detail: 'That week is approved.' });
    await drain(rejectWith(locked));
    expect(rows()[0]).toMatchObject({
      state: 'failed',
      error: 'That week is approved.',
      payload: { minutes: 75 },
    });
  });

  it('409 entry_changed: a conflict that holds both values; Use mine and Keep theirs', async () => {
    const current = { minutes: 45, entry_date: '2026-12-02', note: '', server_version: 9 };
    await edit(90, 3);
    await drain(rejectWith(refusal(409, { code: 'entry_changed', current })));
    const [row] = rows();
    expect(row).toMatchObject({ state: 'conflict', current, payload: { minutes: 90 } });

    await retryOutboxEntry(row.id, T0);
    expect(rows()[0]).toMatchObject({ state: 'pending', payload: { baseVersion: 9, minutes: 90 } });
    await discardOutboxEntry(row.id);
    expect(store.rows.size).toBe(0);
  });

  it('409 entry_changed that already reads our value is our own earlier send: done', async () => {
    await edit(90, 3);
    const current = { minutes: 90, entry_date: '2026-12-02', note: '', server_version: 4 };
    await drain(rejectWith(refusal(409, { code: 'entry_changed', current })));
    expect(rows()[0]).toMatchObject({ state: 'synced', serverVersion: 4 });
  });

  it('404 on an edit: failed, "This entry was deleted."', async () => {
    await edit(90);
    await drain(rejectWith(refusal(404)));
    expect(rows()[0]).toMatchObject({ state: 'failed', error: 'This entry was deleted.' });
  });

  it.each([401, 408, 429, 500, 503])('%s: stays queued', async (status) => {
    await log();
    await expect(drain(rejectWith(refusal(status)))).resolves.toMatchObject({ retry: true });
    expect(rows()[0]).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('no network: stays queued', async () => {
    await log();
    await expect(drain(rejectWith(new AxiosError('Network Error')))).resolves.toMatchObject({
      retry: true,
    });
    expect(shape()).toEqual(['log_time:pending']);
  });
});

describe('crash order', () => {
  it('saves the attempt before the request leaves', async () => {
    await log();
    let stored: OutboxEntry | undefined;
    await drain(() => {
      stored = { ...store.rows.get('x')! };
      return Promise.resolve();
    });
    expect(stored).toMatchObject({ state: 'syncing', attempts: 1 });
  });

  it('a row left mid-send by a closed tab is sent again as it was, and a change goes behind it', async () => {
    await log(60);
    store.rows.set('x', { ...store.rows.get('x')!, state: 'syncing', attempts: 1 });
    await edit(120);
    const sent: unknown[] = [];
    await drain((e) => {
      sent.push([e.kind, 'minutes' in e.payload && e.payload.minutes]);
      return Promise.resolve(1);
    });
    expect(sent).toEqual([
      ['log_time', 60],
      ['edit_time', 120],
    ]);
  });

  it('sends what was typed last, not what the drain read when it began', async () => {
    await queueLogTime(
      USER,
      { ...TARGET, entryId: 'first', minutes: 5, note: '', idempotencyKey: 'f' },
      T0 - 1,
    );
    await log(60);
    const sent: number[] = [];
    await drain(async (e) => {
      if (e.kind !== 'log_time') throw new Error(e.kind);
      sent.push(e.payload.minutes);
      // Typed while the first entry is on the wire.
      if (e.id === 'first') await edit(120);
    });
    expect(sent).toEqual([5, 120]);
  });

  it('a change typed while its create is on the wire follows it in the same drain', async () => {
    await log(60);
    const sent: string[] = [];
    await drain(async (e) => {
      sent.push(e.kind);
      if (e.kind === 'log_time') await edit(120);
      return 4;
    });
    expect(sent).toEqual(['log_time', 'edit_time']);
  });

  it('a delete of an entry being sent follows it instead of overtaking it', async () => {
    await log(60);
    const sent: string[] = [];
    await drain(async (e) => {
      sent.push(e.kind);
      if (e.kind === 'log_time') await clear();
    });
    expect(sent).toEqual(['log_time', 'delete_time']);
  });

  it('keeps one entry’s rows in order when the device clock goes back', async () => {
    await log(60, { attempted: true }, T0);
    await edit(120, 1, T0 - 60_000);
    expect(shape()).toEqual(['log_time:pending', 'edit_time:pending']);
  });
});

describe('typing again and clearing', () => {
  it('never sent: the one row is rewritten, or removed', async () => {
    await log(60);
    await edit(90);
    expect(rows()).toMatchObject([{ kind: 'log_time', payload: { minutes: 90 } }]);
    await clear();
    expect(store.rows.size).toBe(0);
  });

  it('sent once: the create is untouched and the change waits behind it', async () => {
    await log(60, { attempted: true });
    await edit(90);
    await edit(120);
    expect(rows()).toMatchObject([
      { kind: 'log_time', payload: { minutes: 60 } },
      { kind: 'edit_time', payload: { minutes: 120 } },
    ]);
    await clear();
    expect(shape()).toEqual(['log_time:pending', 'delete_time:pending']);
  });

  it('clearing a refused create deletes it, in case an earlier try landed', async () => {
    await log();
    await drain(rejectWith(refusal(403)));
    await clear();
    expect(shape()).toEqual(['delete_time:pending']);
  });

  it('the second of two edits is compared with the version the first one made', async () => {
    await edit(90, 3);
    await drain(rejectWith(refusal(503)));
    await edit(120, 3);
    const bases: (number | null)[] = [];
    await drain((e) => {
      if (e.kind === 'edit_time') bases.push(e.payload.baseVersion);
      return Promise.resolve(4);
    });
    expect(bases).toEqual([3, 4]);
  });

  it('two edits that meet a conflict leave one choice, of the last value typed', async () => {
    await edit(90, 3);
    await drain(rejectWith(refusal(503)));
    await edit(120, 3);
    const current = { minutes: 45, entry_date: '2026-12-02', note: '', server_version: 9 };
    await drain(rejectWith(refusal(409, { code: 'entry_changed', current })));
    expect(rows()).toMatchObject([{ state: 'conflict', payload: { minutes: 120 } }]);
  });
});

describe('a row that stops holds those behind it', () => {
  it('a refused create: its change is not sent, not counted as queued, and goes with a retry', async () => {
    await log(60, { attempted: true });
    await edit(120);
    const send = rejectWith(refusal(403));
    await drain(send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(shape()).toEqual(['log_time:failed', 'edit_time:pending']);
    expect(useOutboxStore.getState().entries.filter(isQueued)).toHaveLength(0);

    await retryOutboxEntry('x', T0);
    const again = accept(2);
    await drain(again);
    expect(again.mock.calls.map(([e]) => e.kind)).toEqual(['log_time', 'edit_time']);
  });

  it('other entries still go', async () => {
    await log();
    await queueLogTime(
      USER,
      { ...TARGET, entryId: 'y', minutes: 5, note: '', idempotencyKey: 'y' },
      T0 + 1,
    );
    const send = vi.fn<OutboxSender>((e) =>
      e.id === 'x' ? Promise.reject(refusal(403)) : Promise.resolve(1),
    );
    await expect(drain(send)).resolves.toMatchObject({ synced: 1 });
    expect(shape()).toEqual(['log_time:failed', 'log_time:synced']);
  });

  it('discarding the create discards what was typed over it', async () => {
    await log(60, { attempted: true });
    await edit(120);
    await discardOutboxEntry('x');
    expect(store.rows.size).toBe(0);
  });
});

describe('how long a time row sends itself', () => {
  it('7 days with an entry id, then it asks; Send anyway keeps the id', async () => {
    await log();
    const first = rejectWith(refusal(503));
    await drain(first, T0 + TIME_ENTRY_TTL_MS);
    expect(first).toHaveBeenCalledTimes(1);

    const late = accept();
    await drain(late, T0 + TIME_ENTRY_TTL_MS + 1);
    expect(late).not.toHaveBeenCalled();
    expect(shape()).toEqual(['log_time:expired']);

    await retryOutboxEntry('x', T0 + TIME_ENTRY_TTL_MS + 2);
    await drain(late, T0 + TIME_ENTRY_TTL_MS + 3);
    expect(late.mock.calls[0][0].payload).toMatchObject({ entryId: 'x' });
  });

  it('24 hours for a row an older version of the app left, which has no id', async () => {
    const old = await queueLogTime(
      USER,
      {
        taskId: 't1',
        taskName: 'A',
        minutes: 5,
        entryDate: '2026-12-02',
        note: '',
        idempotencyKey: 'k',
      },
      T0,
    );
    await drain(accept(), T0 + LOG_TIME_TTL_MS + 1);
    expect(store.rows.get(old.id)?.state).toBe('expired');
  });

  it('an expired create holds its change, and Send anyway sends both', async () => {
    await log(60, { attempted: true });
    await edit(120);
    const late = T0 + TIME_ENTRY_TTL_MS + 10;
    await drain(accept(), late);
    expect(shape()).toEqual(['log_time:expired', 'edit_time:pending']);
    await retryOutboxEntry('x', late);
    const send = accept();
    await drain(send, late + 1);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
