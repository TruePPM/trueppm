import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// How the `trueppm-pwa` database open fails: an older tab blocking the upgrade, a
// newer tab asking us to let go, and a refused open. jsdom has no IndexedDB, so
// `openDB` is driven by hand and each test decides what the open does.
type OpenCallbacks = {
  blocked?: (current: number, next: number | null, event: unknown) => void;
  blocking?: (current: number, next: number | null, event: unknown) => void;
  terminated?: () => void;
};
const { openDBMock } = vi.hoisted(() => ({ openDBMock: vi.fn() }));
vi.mock('idb', () => ({ openDB: openDBMock }));

beforeAll(() => {
  vi.stubGlobal('indexedDB', {});
});
afterAll(() => {
  vi.unstubAllGlobals();
});

async function freshModule() {
  vi.resetModules();
  return import('./pwaStore');
}

function fakeDb() {
  return { close: vi.fn(), get: vi.fn(() => Promise.resolve(undefined)) };
}

beforeEach(() => {
  openDBMock.mockReset();
});

describe('pwaDb — open failure modes', () => {
  it('rejects instead of hanging when an older tab blocks the upgrade, and retries next call', async () => {
    const { pwaDb, PwaDbBlockedError, loadMyWorkSnapshot } = await freshModule();
    // The blocked open never settles on its own: the old tab never lets go.
    openDBMock.mockImplementationOnce((_name: string, _v: number, cbs: OpenCallbacks) => {
      cbs.blocked?.(1, 2, {});
      return new Promise(() => undefined);
    });
    await expect(pwaDb()).rejects.toBeInstanceOf(PwaDbBlockedError);

    // Callers that swallow storage failures answer instead of waiting forever.
    openDBMock.mockImplementationOnce((_name: string, _v: number, cbs: OpenCallbacks) => {
      cbs.blocked?.(1, 2, {});
      return new Promise(() => undefined);
    });
    await expect(loadMyWorkSnapshot()).resolves.toBeNull();

    // Once the old tab has gone, the next call opens afresh.
    const db = fakeDb();
    openDBMock.mockResolvedValueOnce(db);
    await expect(pwaDb()).resolves.toBe(db);
    expect(openDBMock).toHaveBeenCalledTimes(3);
  });

  it('closes a connection that opens after the blocked open was already reported', async () => {
    const { pwaDb } = await freshModule();
    const late = fakeDb();
    let release: (v: unknown) => void = () => undefined;
    openDBMock.mockImplementationOnce((_name: string, _v: number, cbs: OpenCallbacks) => {
      cbs.blocked?.(1, 2, {});
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    await expect(pwaDb()).rejects.toThrow();
    release(late);
    await Promise.resolve();
    await Promise.resolve();
    expect(late.close).toHaveBeenCalled();
  });

  it('lets go when a newer version asks (blocking) and reopens on next use', async () => {
    const { pwaDb } = await freshModule();
    let callbacks: OpenCallbacks = {};
    const first = fakeDb();
    openDBMock.mockImplementationOnce((_name: string, _v: number, cbs: OpenCallbacks) => {
      callbacks = cbs;
      return Promise.resolve(first);
    });
    await pwaDb();
    const raw = { close: vi.fn() };
    callbacks.blocking?.(2, 3, { target: raw });
    expect(raw.close).toHaveBeenCalled();

    const second = fakeDb();
    openDBMock.mockResolvedValueOnce(second);
    await expect(pwaDb()).resolves.toBe(second);
  });

  it('does not keep a refused open cached', async () => {
    const { pwaDb } = await freshModule();
    openDBMock.mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(pwaDb()).rejects.toThrow('QuotaExceededError');
    const db = fakeDb();
    openDBMock.mockResolvedValueOnce(db);
    await expect(pwaDb()).resolves.toBe(db);
  });
});
