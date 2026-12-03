import { openDB, type DBSchema, type IDBPDatabase, type OpenDBCallbacks } from 'idb';

/**
 * Open a lazily-cached offline-queue IndexedDB with the same protection the PWA
 * store has (`pwaStore.ts`): an older tab can neither hang the open nor block
 * another tab's upgrade.
 *
 * - `blocked`: an older tab still holds the previous version open, so the open
 *   would stay pending until it lets go, possibly never. Resolve `null` now (the
 *   caller degrades to in-memory only, like a browser with no IndexedDB), and
 *   close the connection if it opens later. The failure is not cached, so the
 *   next call opens afresh.
 * - `blocking`: a newer version wants this database. Close at once so its upgrade
 *   is not blocked by us, and reopen on next use.
 * - `terminated`: the browser dropped the connection (storage cleared): reopen.
 *
 * Returns a getter; it yields `null` when IndexedDB is missing, blocked or fails.
 */
export function createOfflineDbGetter<S extends DBSchema>(
  name: string,
  version: number,
  upgrade: NonNullable<OpenDBCallbacks<S>['upgrade']>,
): () => Promise<IDBPDatabase<S> | null> {
  let cached: Promise<IDBPDatabase<S> | null> | null = null;

  const open = (): Promise<IDBPDatabase<S> | null> =>
    new Promise((resolve) => {
      let settled = false;
      openDB<S>(name, version, {
        upgrade,
        blocked() {
          if (settled) return;
          settled = true;
          cached = null;
          resolve(null);
        },
        blocking(_current, _next, event) {
          (event.target as IDBDatabase | null)?.close();
          cached = null;
        },
        terminated() {
          cached = null;
        },
      }).then(
        (database) => {
          if (settled) {
            database.close();
            return;
          }
          settled = true;
          resolve(database);
        },
        () => {
          if (settled) return;
          settled = true;
          cached = null;
          resolve(null);
        },
      );
    });

  return () => {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    cached ??= open();
    return cached;
  };
}
