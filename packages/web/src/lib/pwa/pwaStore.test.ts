import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InfiniteData } from '@tanstack/react-query';
import type { MyWorkPage } from '@/hooks/useMyWork';
import type { WeeklyResponse } from '@/features/timesheet/weekModel';

// jsdom has no IndexedDB, so `idb` is replaced by in-memory stores with the methods the
// module uses. The stores are what the assertions read.
type Row = { key?: string; userId?: string; weekStart?: string };
const stores = vi.hoisted(() => new Map<string, Map<string, unknown>>());
const openDBMock = vi.hoisted(() => vi.fn());
vi.mock('idb', () => ({ openDB: openDBMock }));

function rowsOf(name: string): Map<string, unknown> {
  const rows = stores.get(name) ?? new Map<string, unknown>();
  stores.set(name, rows);
  return rows;
}
const keyOf = (key: unknown) => JSON.stringify(key);
function objectStore(name: string) {
  return {
    get: (key: unknown) => Promise.resolve(rowsOf(name).get(keyOf(key))),
    getAll: () => Promise.resolve([...rowsOf(name).values()]),
    getAllKeys: () =>
      Promise.resolve([...rowsOf(name).keys()].map((k) => JSON.parse(k) as unknown)),
    put: (value: Row) => {
      rowsOf(name).set(keyOf(value.key ?? [value.userId, value.weekStart]), value);
      return Promise.resolve();
    },
    delete: (key: unknown) => {
      rowsOf(name).delete(keyOf(key));
      return Promise.resolve();
    },
    clear: () => {
      rowsOf(name).clear();
      return Promise.resolve();
    },
  };
}
openDBMock.mockImplementation(() =>
  Promise.resolve({
    get: (name: string, key: unknown) => objectStore(name).get(key),
    getAllKeys: (name: string) => objectStore(name).getAllKeys(),
    put: (name: string, value: Row) => objectStore(name).put(value),
    delete: (name: string, key: unknown) => objectStore(name).delete(key),
    clear: (name: string) => objectStore(name).clear(),
    transaction: (name: string) => ({ store: objectStore(name), done: Promise.resolve() }),
  }),
);
const rows = rowsOf('myWorkSnapshot');
const weeks = rowsOf('timesheetWeeks');

const {
  discardForeignWeeks,
  loadDeviceOwner,
  loadMyWorkSnapshot,
  loadTimesheetWeek,
  MAX_SAVED_WEEKS,
  purgePwaUserData,
  pwaPurgeGeneration,
  saveMyWorkSnapshot,
  saveTimesheetWeek,
  SNAPSHOT_TTL_MS,
} = await import('./pwaStore');

const DATA = { pages: [], pageParams: [] } as unknown as InfiniteData<MyWorkPage>;
const SAVED_AT = 1_700_000_000_000;

beforeAll(() => {
  // `idbAvailable()` checks for the global; its value is never used once `idb` is mocked.
  vi.stubGlobal('indexedDB', {});
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  stores.forEach((r) => r.clear());
});

describe('loadMyWorkSnapshot — 7-day TTL (ADR-1523 §4)', () => {
  it('returns a snapshot read within the TTL', async () => {
    await saveMyWorkSnapshot('42', DATA, SAVED_AT);
    const snap = await loadMyWorkSnapshot(SAVED_AT + SNAPSHOT_TTL_MS);
    expect(snap).toMatchObject({ userId: '42', savedAt: SAVED_AT });
  });

  it('returns null for a snapshot read after the TTL', async () => {
    await saveMyWorkSnapshot('42', DATA, SAVED_AT);
    await expect(loadMyWorkSnapshot(SAVED_AT + SNAPSHOT_TTL_MS + 1)).resolves.toBeNull();
  });

  it('deletes an expired snapshot from the device when it reads one', async () => {
    await saveMyWorkSnapshot('42', DATA, SAVED_AT);
    await loadMyWorkSnapshot(SAVED_AT + SNAPSHOT_TTL_MS + 1);
    expect(rows.has('"me"')).toBe(false);
  });

  it('keeps a fresh snapshot on the device after reading it', async () => {
    await saveMyWorkSnapshot('42', DATA, SAVED_AT);
    await loadMyWorkSnapshot(SAVED_AT + 1);
    expect(rows.has('"me"')).toBe(true);
  });
});

describe('purgePwaUserData', () => {
  it('deletes the saved snapshot', async () => {
    await saveMyWorkSnapshot('42', DATA, SAVED_AT);
    await purgePwaUserData();
    expect(rows.size).toBe(0);
  });
});

describe('saved timesheet weeks (ADR-1810 §6)', () => {
  const WEEK = { results: [] } as unknown as WeeklyResponse;
  const save = (user: string, monday: string, at = SAVED_AT) =>
    saveTimesheetWeek(user, monday, WEEK, pwaPurgeGeneration(), at);

  it('returns a person only their own week, for 7 days, and deletes it after that', async () => {
    await save('42', '2026-06-15');
    await expect(loadTimesheetWeek('7', '2026-06-15', SAVED_AT)).resolves.toBeNull();
    await expect(
      loadTimesheetWeek('42', '2026-06-15', SAVED_AT + SNAPSHOT_TTL_MS),
    ).resolves.toMatchObject({ userId: '42', savedAt: SAVED_AT });
    await expect(
      loadTimesheetWeek('42', '2026-06-15', SAVED_AT + SNAPSHOT_TTL_MS + 1),
    ).resolves.toBeNull();
    expect(weeks.size).toBe(0);
  });

  it('keeps the last weeks saved, and sweeps expired ones on save', async () => {
    await save('42', '2026-01-05', SAVED_AT - SNAPSHOT_TTL_MS - 1);
    for (let i = 0; i < MAX_SAVED_WEEKS + 1; i += 1) await save('42', `week-${i}`, SAVED_AT + i);
    expect(weeks.size).toBe(MAX_SAVED_WEEKS);
    expect(weeks.has(JSON.stringify(['42', 'week-0']))).toBe(false);
  });

  it('a purge removes them, keeping the outbox or not, and refuses a save already under way', async () => {
    for (const keepOutbox of [true, false]) {
      await save('42', '2026-06-15');
      const before = pwaPurgeGeneration();
      await purgePwaUserData({ keepOutbox });
      expect(weeks.size).toBe(0);
      await saveTimesheetWeek('42', '2026-06-15', WEEK, before);
      expect(weeks.size).toBe(0);
    }
  });

  it('deletes another person’s weeks once someone is confirmed', async () => {
    await save('42', '2026-06-15');
    await save('7', '2026-06-15');
    await discardForeignWeeks('7');
    expect([...weeks.keys()]).toEqual([JSON.stringify(['7', '2026-06-15'])]);
  });

  it('knows whose device this is from the weeks alone, unless two people have some', async () => {
    await expect(loadDeviceOwner()).resolves.toBeNull();
    await save('42', '2026-06-15');
    await expect(loadDeviceOwner()).resolves.toBe('42');
    await save('7', '2026-06-15');
    await expect(loadDeviceOwner()).resolves.toBeNull();
  });

  it('an upgrade only adds the new store, so queued rows are kept', () => {
    const [, version, callbacks] = openDBMock.mock.calls[0] as [
      string,
      number,
      { upgrade: (db: unknown) => void },
    ];
    expect(version).toBe(3);
    const created: string[] = [];
    callbacks.upgrade({
      objectStoreNames: { contains: (n: string) => n === 'outbox' || n === 'myWorkSnapshot' },
      createObjectStore: (n: string) => created.push(n),
    });
    expect(created).toEqual(['timesheetWeeks']);
  });
});
