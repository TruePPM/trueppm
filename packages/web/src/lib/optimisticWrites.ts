import type { QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * Rollback for optimistic writes that can overlap.
 *
 * Restoring the snapshot a mutation took in `onMutate` is wrong as soon as two writes
 * are in flight: the later snapshot already holds the earlier optimistic value, and the
 * earlier one predates the later write. So each optimistically written field keeps one
 * record shared by every in-flight write on it: the last confirmed value, and the values
 * still waiting for an answer. Whenever a write settles, the field shows the newest value
 * still waiting, or else the confirmed one. A cache value this ledger did not paint came
 * from the server (refetch, WebSocket delta) and is never overwritten.
 */

type Fields = Record<string, unknown>;

interface FieldRecord {
  /** Last value the server is known to hold. */
  confirmed: unknown;
  /** Order of the write that set `confirmed`; older writes no longer paint. */
  confirmedSeq: number;
  /** What this ledger last left in the cache. */
  painted: unknown;
  /** Writes still in flight, oldest first. */
  pending: { seq: number; value: unknown }[];
}

/** cache key -> row and field -> record. A record lives only while a write is in flight. */
const ledgers = new WeakMap<QueryClient, Map<string, Map<string, FieldRecord>>>();
let sequence = 0;
/** Cache entries that owe a refetch once no write on them is in flight. */
const refetchOwed = new WeakSet<Map<string, FieldRecord>>();
/** cache key -> whether a refetch was asked for while the entry is held. */
const holds = new WeakMap<QueryClient, Map<string, boolean>>();

const entryId = (queryKey: QueryKey) => JSON.stringify(queryKey);

/**
 * Refetch a cache entry after a refusal, but never over a change the user still has on
 * screen: while writes are in flight, or the entry is held by {@link holdRefetch}, the
 * refetch waits for them. Any number of requests made meanwhile become one refetch.
 */
export function refetchAfterRefusal(queryClient: QueryClient, queryKey: QueryKey): void {
  const id = entryId(queryKey);
  const held = holds.get(queryClient);
  if (held?.has(id)) {
    held.set(id, true);
    return;
  }
  const records = ledgers.get(queryClient)?.get(id);
  if (records && records.size > 0) {
    refetchOwed.add(records);
    return;
  }
  void queryClient.invalidateQueries({ queryKey });
}

/**
 * Hold back {@link refetchAfterRefusal} on an entry whose accepted optimistic values the
 * server cannot confirm yet, because it derives them in a later step. The caller must
 * end the hold with {@link releaseRefetch}, on a timer if nothing else can.
 */
export function holdRefetch(queryClient: QueryClient, queryKey: QueryKey): void {
  let held = holds.get(queryClient);
  if (!held) holds.set(queryClient, (held = new Map<string, boolean>()));
  const id = entryId(queryKey);
  if (!held.has(id)) held.set(id, false);
}

/** End a hold. Refetches once if anything asked for it meanwhile, or if `refetch` is set. */
export function releaseRefetch(
  queryClient: QueryClient,
  queryKey: QueryKey,
  refetch: boolean,
): void {
  const held = holds.get(queryClient);
  const id = entryId(queryKey);
  const asked = held?.get(id) ?? false;
  held?.delete(id);
  if (asked || refetch) refetchAfterRefusal(queryClient, queryKey);
}

/** Where the optimistically written row lives, in any cache shape. */
export interface OptimisticTarget<T extends object> {
  queryKey: QueryKey;
  /** Identifies the row within the cache entry. */
  rowId: string;
  /** The cached row as it is now, or undefined when it is not there. */
  read: () => T | undefined;
  /** Merge these fields into the cached row; a no-op when the row is gone. */
  write: (patch: Partial<T>) => void;
}

export interface OptimisticWrite {
  /** The server accepted this write. */
  commit: () => void;
  /**
   * The server refused it. Puts back only what this write changed. Once no write on
   * the cache entry is in flight any more, the entry is refetched as a backstop,
   * whether the last one to settle was accepted or refused, and after any
   * {@link holdRefetch} on it has ended.
   */
  rollback: () => void;
}

/**
 * Apply an optimistic patch and return the handle that settles it. Call `commit` or
 * `rollback` exactly once, from the mutation's `onSuccess` / `onError`.
 */
export function beginOptimisticWrite<T extends object>(
  queryClient: QueryClient,
  target: OptimisticTarget<T>,
  patch: Partial<T> | ((row: T) => Partial<T>),
): OptimisticWrite {
  const { queryKey, rowId, read, write } = target;
  const before = read();
  if (before === undefined) return { commit: () => {}, rollback: () => {} };
  const values = (typeof patch === 'function' ? patch(before) : patch) as Fields;
  const fields = Object.keys(values);
  const seq = ++sequence;

  let caches = ledgers.get(queryClient);
  if (!caches) ledgers.set(queryClient, (caches = new Map<string, Map<string, FieldRecord>>()));
  const cacheId = entryId(queryKey);
  let records = caches.get(cacheId);
  if (!records) caches.set(cacheId, (records = new Map<string, FieldRecord>()));

  write(values as Partial<T>);
  // Read back: the cache may keep an equal, older reference (structural sharing).
  const after = (read() ?? before) as Fields;
  for (const field of fields) {
    const key = JSON.stringify([rowId, field]);
    const held = (before as Fields)[field];
    let record = records.get(key);
    if (!record) {
      record = { confirmed: held, confirmedSeq: 0, painted: held, pending: [] };
      records.set(key, record);
    } else if (!Object.is(held, record.painted)) {
      // The server moved the field while earlier writes were in flight.
      record.confirmed = held;
    }
    record.painted = after[field];
    record.pending.push({ seq, value: values[field] });
  }

  let settled = false;
  const settle = (accepted: boolean) => {
    if (settled) return;
    settled = true;
    const row = read() as Fields | undefined;
    const restore: Fields = {};
    for (const field of fields) {
      const record = records.get(JSON.stringify([rowId, field]));
      if (!record) continue;
      record.pending = record.pending.filter((p) => p.seq !== seq);
      if (accepted && seq > record.confirmedSeq) {
        record.confirmed = values[field];
        record.confirmedSeq = seq;
      }
      const newest = record.pending.filter((p) => p.seq > record.confirmedSeq).at(-1);
      const target = newest ? newest.value : record.confirmed;
      if (row && Object.is(row[field], record.painted) && !Object.is(row[field], target)) {
        restore[field] = target;
      }
    }
    if (Object.keys(restore).length > 0) write(restore as Partial<T>);
    const now = read() as Fields | undefined;
    for (const field of fields) {
      const key = JSON.stringify([rowId, field]);
      const record = records.get(key);
      if (!record) continue;
      if (field in restore && now) record.painted = now[field];
      if (record.pending.length === 0) records.delete(key);
    }
    if (!accepted) refetchOwed.add(records);
    // A later accepted write can rest on a refused one (it was built from the painted
    // value), so the refetch a refusal owes waits for the last settle, of either kind.
    if (records.size === 0 && refetchOwed.delete(records)) {
      refetchAfterRefusal(queryClient, queryKey);
    }
  };

  return { commit: () => settle(true), rollback: () => settle(false) };
}

/** {@link beginOptimisticWrite} for a row of a flat list cache such as `['tasks', projectId]`. */
export function beginRowWrite<T extends { id: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  rowId: string,
  patch: Partial<T> | ((row: T) => Partial<T>),
): OptimisticWrite {
  return beginOptimisticWrite<T>(
    queryClient,
    {
      queryKey,
      rowId,
      read: () => queryClient.getQueryData<T[]>(queryKey)?.find((r) => r.id === rowId),
      write: (values) =>
        queryClient.setQueryData<T[]>(queryKey, (old) =>
          old?.map((r) => (r.id === rowId ? { ...r, ...values } : r)),
        ),
    },
    patch,
  );
}

/** {@link beginOptimisticWrite} for a write that replaces a whole cache entry, e.g. a reorder. */
export function beginValueWrite<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  next: T,
): OptimisticWrite {
  return beginOptimisticWrite<{ value: T }>(
    queryClient,
    {
      queryKey,
      rowId: '',
      read: () => {
        const value = queryClient.getQueryData<T>(queryKey);
        return value === undefined ? undefined : { value };
      },
      write: ({ value }) => {
        queryClient.setQueryData<T>(queryKey, value);
      },
    },
    { value: next },
  );
}

/**
 * Put rows an optimistic removal took out of a list back where they were, leaving every
 * other row as the cache has it now.
 */
export function reinsertRows<T extends { id: string }>(
  before: readonly T[],
  removed: ReadonlySet<string>,
  current: readonly T[],
): T[] {
  const next = [...current];
  const present = new Set(next.map((r) => r.id));
  let at = 0;
  for (const row of before) {
    if (removed.has(row.id) && !present.has(row.id)) {
      next.splice(at, 0, row);
      at += 1;
    } else {
      const index = next.findIndex((r) => r.id === row.id);
      if (index >= 0) at = index + 1;
    }
  }
  return next;
}

/** cache key -> the list order as it was before the removals still in flight. */
type Removals = Map<string, { order: { id: string }[]; open: number }>;
const removals = new WeakMap<QueryClient, Removals>();

/**
 * Take `removed` rows out of a list cache and return the handle that settles it. A
 * removal started while another is in flight never saw that one's rows, so restoring
 * from its own snapshot alone would put them back out of order.
 */
export function beginRowRemoval<T extends { id: string }>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  removed: (rows: readonly T[]) => ReadonlySet<string>,
): OptimisticWrite {
  const before = queryClient.getQueryData<T[]>(queryKey);
  if (!Array.isArray(before)) return { commit: () => {}, rollback: () => {} };
  const gone = removed(before);

  let caches = removals.get(queryClient);
  if (!caches) removals.set(queryClient, (caches = new Map() as Removals));
  const cacheId = entryId(queryKey);
  const held = caches.get(cacheId) ?? { order: before, open: 0 };
  caches.set(cacheId, held);
  const earlier = held.order as T[];
  held.order = reinsertRows(earlier, new Set(earlier.map((r) => r.id)), before);
  held.open += 1;

  queryClient.setQueryData<T[]>(
    queryKey,
    before.filter((r) => !gone.has(r.id)),
  );

  let settled = false;
  const settle = (accepted: boolean) => {
    if (settled) return;
    settled = true;
    if (!accepted) {
      queryClient.setQueryData<T[]>(queryKey, (current) =>
        current ? reinsertRows(held.order as T[], gone, current) : before,
      );
    }
    held.open -= 1;
    if (held.open === 0) caches.delete(cacheId);
  };

  return { commit: () => settle(true), rollback: () => settle(false) };
}
