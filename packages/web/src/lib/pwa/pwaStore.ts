/**
 * Offline read of My Work (ADR-1523 §4, #1427).
 *
 * The service worker caches no API response (ADR-1523 §2), so the offline read is
 * page-owned: each successful `/me/work/` load is written to IndexedDB with the
 * user it belongs to and the time it was saved, and read back only when the
 * network is unreachable. A 4xx/5xx is a real answer and never replaced by it.
 *
 * Bound to the user: purged whenever a session ends or is replaced (`clearTokens`
 * and `clearUserData`, which every sign-out and sign-in path calls), on user switch
 * (the signed-in id differs from the snapshot's), and when read after
 * {@link SNAPSHOT_TTL_MS} (deleted on that read). A cold offline launch cannot confirm identity, so it
 * shows the snapshot on the persisted `isAuthenticated` hint alone — the same
 * trust the shell already places in that hint — and the logout purge is what
 * keeps that safe on a shared device.
 *
 * Storage only (no React), so the session bridge can import the purge without a
 * cycle; the hook is `useMyWorkWithOfflineSnapshot`. `idb` is opened lazily inside functions so importing this module in a test or
 * non-browser environment never touches IndexedDB.
 */
import type { InfiniteData } from '@tanstack/react-query';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import axios from 'axios';
// Type-only: a value import would close a cycle through the API client, which
// imports the query client, which imports this module for the logout purge.
import type { MyWorkPage } from '@/hooks/useMyWork';

export const PWA_DB_NAME = 'trueppm-pwa';
/** Seven days: a week-old list is still useful on a job site; older is misleading. */
export const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface MyWorkSnapshot {
  key: 'me';
  userId: string;
  savedAt: number;
  data: InfiniteData<MyWorkPage>;
}

/**
 * A queued offline write (ADR-1523 §6). Kept structurally loose here — the
 * outbox module (`outbox.ts`) owns the typed kinds — so this storage module has
 * no dependency on it.
 */
export interface StoredOutboxEntry {
  id: string;
  kind: string;
  userId: string;
  createdAt: number;
  state: string;
  attempts: number;
  payload: unknown;
}

interface PwaDb extends DBSchema {
  myWorkSnapshot: { key: string; value: MyWorkSnapshot };
  outbox: { key: string; value: StoredOutboxEntry };
}

/** Fired on `window` after a purge, so in-memory mirrors of the stores re-read them. */
export const PWA_PURGED_EVENT = 'trueppm:pwa-purged';

let dbPromise: Promise<IDBPDatabase<PwaDb>> | null = null;

/**
 * The `trueppm-pwa` database. Version 2 adds the `outbox` store (ADR-1523 §6);
 * the upgrade only creates what is missing, so a version-1 database keeps its
 * snapshot.
 */
export function pwaDb(): Promise<IDBPDatabase<PwaDb>> {
  dbPromise ??= openDB<PwaDb>(PWA_DB_NAME, 2, {
    upgrade(database) {
      if (!database.objectStoreNames.contains('myWorkSnapshot')) {
        database.createObjectStore('myWorkSnapshot', { keyPath: 'key' });
      }
      if (!database.objectStoreNames.contains('outbox')) {
        database.createObjectStore('outbox', { keyPath: 'id' });
      }
    },
  });
  return dbPromise;
}

const db = pwaDb;

export function idbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

export async function saveMyWorkSnapshot(
  userId: string,
  data: InfiniteData<MyWorkPage>,
  now: number = Date.now(),
): Promise<void> {
  if (!idbAvailable()) return;
  try {
    await (await db()).put('myWorkSnapshot', { key: 'me', userId, savedAt: now, data });
  } catch {
    // Storage full or blocked: the offline read is a convenience, not a contract.
  }
}

/**
 * The stored snapshot, or null when absent, expired, or storage is unavailable.
 * An expired record is deleted here rather than left on disk until the next
 * logout or overwrite: the TTL is a retention bound, not just a display filter.
 */
export async function loadMyWorkSnapshot(now: number = Date.now()): Promise<MyWorkSnapshot | null> {
  if (!idbAvailable()) return null;
  try {
    const database = await db();
    const snap = await database.get('myWorkSnapshot', 'me');
    if (!snap) return null;
    if (now - snap.savedAt > SNAPSHOT_TTL_MS) {
      await database.delete('myWorkSnapshot', 'me');
      return null;
    }
    return snap;
  } catch {
    return null;
  }
}

/**
 * Delete everything the PWA stored for the signed-in user (logout, sign-in, user
 * switch): the My Work snapshot **and** the outbox of queued writes. Dropping the
 * outbox is what stops a signed-out user's queued time entries and status changes
 * from replaying under the next user's session (ADR-1523 §6). Never throws.
 */
export async function purgePwaUserData(): Promise<void> {
  if (!idbAvailable()) return;
  try {
    const database = await db();
    await database.clear('myWorkSnapshot');
    await database.clear('outbox');
  } catch {
    // Nothing stored, or storage unavailable: nothing to purge.
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PWA_PURGED_EVENT));
}

/** True when the request never got an HTTP response (offline, DNS, refused). */
export function isNetworkFailure(error: unknown): boolean {
  return axios.isAxiosError(error) && error.response === undefined;
}
