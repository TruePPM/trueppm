import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DBSchema } from 'idb';

const { openDBMock } = vi.hoisted(() => ({ openDBMock: vi.fn() }));
vi.mock('idb', () => ({ openDB: openDBMock }));

import { createOfflineDbGetter } from './offlineDb';

interface S extends DBSchema {
  q: { key: string; value: { id: string } };
}

type Callbacks = {
  blocked: () => void;
  blocking: (c: number, n: number | null, e: Event) => void;
  terminated: () => void;
};

describe('createOfflineDbGetter', () => {
  beforeEach(() => {
    openDBMock.mockReset();
    vi.stubGlobal('indexedDB', {});
  });

  it('resolves null (in-memory fallback) instead of hanging when an older tab blocks the open, and reopens next call', async () => {
    let cb!: Callbacks;
    openDBMock.mockImplementationOnce((_n: string, _v: number, c: Callbacks) => {
      cb = c;
      return new Promise(() => undefined); // stays pending behind the older tab
    });
    const get = createOfflineDbGetter<S>('x', 1, () => undefined);
    const first = get();
    cb.blocked();
    await expect(first).resolves.toBeNull();

    const db = { close: vi.fn() };
    openDBMock.mockResolvedValueOnce(db);
    await expect(get()).resolves.toBe(db);
  });

  it('closes a connection that opens after the block was reported', async () => {
    let cb!: Callbacks;
    let finish!: (db: { close: () => void }) => void;
    openDBMock.mockImplementationOnce((_n: string, _v: number, c: Callbacks) => {
      cb = c;
      return new Promise((r) => (finish = r));
    });
    const get = createOfflineDbGetter<S>('x', 1, () => undefined);
    const first = get();
    cb.blocked();
    await first;
    const late = { close: vi.fn() };
    finish(late);
    await Promise.resolve();
    await Promise.resolve();
    expect(late.close).toHaveBeenCalledOnce();
  });

  it('lets go at once when a newer version wants the database, and reopens on next use', async () => {
    let cb!: Callbacks;
    const db = { close: vi.fn() };
    openDBMock.mockImplementationOnce((_n: string, _v: number, c: Callbacks) => {
      cb = c;
      return Promise.resolve(db);
    });
    const get = createOfflineDbGetter<S>('x', 1, () => undefined);
    await expect(get()).resolves.toBe(db);
    const target = { close: vi.fn() };
    cb.blocking(1, 2, { target } as unknown as Event);
    expect(target.close).toHaveBeenCalledOnce();

    const next = { close: vi.fn() };
    openDBMock.mockResolvedValueOnce(next);
    await expect(get()).resolves.toBe(next);
  });

  it('reopens after the browser terminates the connection and resolves null on an open failure', async () => {
    let cb!: Callbacks;
    openDBMock.mockImplementationOnce((_n: string, _v: number, c: Callbacks) => {
      cb = c;
      return Promise.resolve({ close: vi.fn() });
    });
    const get = createOfflineDbGetter<S>('x', 1, () => undefined);
    await get();
    cb.terminated();
    openDBMock.mockRejectedValueOnce(new Error('denied'));
    await expect(get()).resolves.toBeNull();
    openDBMock.mockResolvedValueOnce({ close: vi.fn() });
    await expect(get()).resolves.not.toBeNull();
  });

  it('resolves null when IndexedDB does not exist', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const get = createOfflineDbGetter<S>('x', 1, () => undefined);
    await expect(get()).resolves.toBeNull();
    expect(openDBMock).not.toHaveBeenCalled();
  });
});
