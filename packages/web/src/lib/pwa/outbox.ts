/**
 * The PWA outbox: offline writes that survive a reload (ADR-1523 §6, ADR-1810 §6).
 *
 * Four kinds, and only these; every other write stays online-only:
 * - `log_time` → a create carrying the entry's own id, made on this device, and an
 *   `Idempotency-Key`. The server accepts an id once, for good, so sending it twice
 *   cannot log the time twice. It is sent for {@link TIME_ENTRY_TTL_MS}; after that it is
 *   marked `expired` and waits for the user. A row queued by an app version from before
 *   entry ids has none, rests on the key alone, and keeps {@link LOG_TIME_TTL_MS}.
 * - `edit_time` → `PATCH /me/time-entries/{id}/` with `X-Base-Version`, and
 *   `delete_time` → `DELETE` of the same. Rows of one entry go in order, and one that
 *   stops holds those behind it. How they combine is `timeQueue.ts`.
 * - `set_status` → `PATCH /tasks/{id}/` with `X-Base-Version` = the task's
 *   `server_version` when queued (ADR-0217). A 409 marks it `conflict` and it is
 *   not retried: the server's value stands. A second offline status change on the
 *   same task replaces the first (last write wins on this device, ADR-0220).
 *
 * Lifecycle: `pending` → `syncing` → `synced` (pruned shortly after, once the row
 * has shown "Synced"), or `failed` / `conflict` / `expired`, each kept until the
 * user acts. A network error, 401, 408, 429 or 5xx leaves the entry `pending`.
 * `attempts` is saved before each request leaves, so zero means it was never sent.
 *
 * Bound to the user: every entry carries `userId`. An explicit sign-out clears the
 * store (`purgePwaUserData`); a sign-in keeps it, because the same user signing
 * back in after an expired session must not lose hours logged offline, and the
 * replayer deletes every entry whose user is not the one the live session
 * confirmed ({@link discardForeignEntries}) — so another user's entries are never
 * replayed under someone else's session, and the mirror shows only the confirmed
 * owner's entries ({@link setOutboxOwner}).
 *
 * Storage is the `outbox` store of the `trueppm-pwa` IndexedDB database. Every change
 * that depends on what is already queued reads and writes in one transaction
 * ({@link OutboxStorage.transact}). A small Zustand mirror ({@link useOutboxStore}) lets
 * React read it synchronously; every write here refreshes it.
 */
import { create } from 'zustand';
import {
  idbAvailable,
  loadDeviceOwner,
  pwaDb,
  PWA_PURGED_EVENT,
  type StoredOutboxEntry,
} from '@/lib/pwa/pwaStore';
import { mintIdempotencyKey as mintLibKey } from '@/lib/mintIdempotencyKey';
import { isSameUser } from '@/lib/userId';
import type { TaskStatus } from '@/types';
import type { TimeEntryCategory } from '@/api/types';
import {
  byAge,
  entryIdOf,
  heldIds,
  planClaim,
  planDelete,
  planDiscard,
  planDone,
  planEdit,
  planLogAsNew,
  planRefusal,
  planRetry,
  unsettledFor,
  type QueueChange,
} from '@/lib/pwa/timeQueue';

/** How long time that carries an entry id sends itself, and the device keeps its data. */
export const TIME_ENTRY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * The same for a row with no entry id: the server's idempotency-key retention
 * (`IDEMPOTENCY_RETENTION_HOURS`, 24 h).
 */
export const LOG_TIME_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a `synced` entry stays visible (the row's "Synced" badge) before pruning. */
export const SYNCED_DISPLAY_MS = 4000;
/** Prefix of the placeholder id a queued time entry is returned under. */
export const OUTBOX_ENTRY_ID_PREFIX = 'outbox:';

export type OutboxState = 'pending' | 'syncing' | 'synced' | 'failed' | 'conflict' | 'expired';

interface OutboxBase {
  id: string;
  userId: string;
  createdAt: number;
  state: OutboxState;
  attempts: number;
  /** Set when the entry reached `synced`; drives the prune. */
  syncedAt?: number;
  /** The `server_version` a synced time entry got, so a newer read wins over this row. */
  serverVersion?: number;
  /** The server's reason for a `failed` entry. */
  error?: string;
  /** The server's code for it, when it gave one. */
  code?: string;
  /** For a `conflict` on an `edit_time`: the entry as the server holds it. */
  current?: TimeEntryOnServer;
  /**
   * Waiting behind an unsettled row of the same entry, so it will not be sent until the
   * user settles that one. Set on the mirror only, never stored.
   */
  held?: boolean;
  /** The user chose "Send anyway" on an expired entry. */
  forceSend?: boolean;
  /**
   * When a `log_time` entry's current Idempotency-Key was minted, if not at
   * `createdAt`: "Try again" on a refused entry mints a fresh key, and the 24 h
   * window the server keeps a key for starts again from then.
   */
  keyMintedAt?: number;
}

/** The fields of a server time entry that an edit can conflict on. */
export interface TimeEntryOnServer {
  minutes: number;
  entry_date: string;
  note: string;
  server_version: number;
}

/** Names the timesheet needs to draw a row for time the server has not seen. */
export interface TimeRowLabels {
  taskShortId: string;
  projectId: string;
  projectCode: string;
  projectName: string;
}

/** What a time row is about. `taskId` is empty for non-project time with no task. */
interface TimeTarget {
  taskId: string;
  taskName: string;
  category?: TimeEntryCategory;
  labels?: TimeRowLabels;
  minutes: number;
  entryDate: string;
}

export interface LogTimePayload extends TimeTarget {
  /** The entry's primary key, made here. Absent on rows from before entry ids. */
  entryId?: string;
  note: string;
  idempotencyKey: string;
}

/** `minutes` and `entryDate` are the values after the edit; only `changes` is sent. */
export interface EditTimePayload extends TimeTarget {
  entryId: string;
  note?: string;
  changes: { minutes?: number; entry_date?: string; note?: string };
  /** The `server_version` the person saw; null when unknown, which skips the check. */
  baseVersion: number | null;
  /**
   * The day the entry was on before a queued change moved it. The server holds it there
   * until that change lands, so both weeks are about this row.
   */
  fromDate?: string;
}

/** `minutes` is what was deleted, for the panel. */
export interface DeleteTimePayload extends TimeTarget {
  entryId: string;
}

export interface SetStatusPayload {
  taskId: string;
  taskName: string;
  status: TaskStatus;
  /** The task's `server_version` when the change was made; null when unknown. */
  baseVersion: number | null;
}

export type OutboxEntry =
  | (OutboxBase & { kind: 'log_time'; payload: LogTimePayload })
  | (OutboxBase & { kind: 'edit_time'; payload: EditTimePayload })
  | (OutboxBase & { kind: 'delete_time'; payload: DeleteTimePayload })
  | (OutboxBase & { kind: 'set_status'; payload: SetStatusPayload });

/** States that still mean "will be sent": counted in the reconnect banner. */
export function isQueued(entry: OutboxEntry): boolean {
  return !entry.held && (entry.state === 'pending' || entry.state === 'syncing');
}

/** States that wait for the user (the dead-letter view). */
export function needsAttention(entry: OutboxEntry): boolean {
  return entry.state === 'failed' || entry.state === 'conflict' || entry.state === 'expired';
}

export function isOutboxPlaceholderId(id: string): boolean {
  return id.startsWith(OUTBOX_ENTRY_ID_PREFIX);
}

/** The time entry's own id behind a placeholder id (or the id itself). */
export function entryIdFromPlaceholder(id: string): string {
  return isOutboxPlaceholderId(id) ? id.slice(OUTBOX_ENTRY_ID_PREFIX.length) : id;
}

// ── Storage ──────────────────────────────────────────────────────────────────

/** The persistence the outbox needs; IndexedDB in the app, a Map in unit tests. */
export interface OutboxStorage {
  getAll(): Promise<OutboxEntry[]>;
  put(entry: OutboxEntry): Promise<void>;
  remove(id: string): Promise<void>;
  /**
   * Read every row, decide, and write, as one step no other tab or keystroke can land
   * in. `plan` must be synchronous: IndexedDB commits a transaction that is left idle.
   */
  transact<C extends QueueChange>(plan: (rows: OutboxEntry[]) => C): Promise<C>;
}

const idbStorage: OutboxStorage = {
  async getAll() {
    if (!idbAvailable()) return [];
    const rows: StoredOutboxEntry[] = await (await pwaDb()).getAll('outbox');
    return rows as OutboxEntry[];
  },
  async put(entry) {
    if (!idbAvailable()) throw new Error('Offline storage is unavailable on this device');
    await (await pwaDb()).put('outbox', entry);
  },
  async remove(id) {
    if (!idbAvailable()) return;
    await (await pwaDb()).delete('outbox', id);
  },
  async transact(plan) {
    if (!idbAvailable()) throw new Error('Offline storage is unavailable on this device');
    const tx = (await pwaDb()).transaction('outbox', 'readwrite');
    const rows: StoredOutboxEntry[] = await tx.store.getAll();
    const change = plan(rows as OutboxEntry[]);
    // `done` is awaited with the requests, so an aborted write rejects here.
    await Promise.all([
      ...change.remove.map((id) => tx.store.delete(id)),
      ...change.put.map((e) => tx.store.put(e)),
      tx.done,
    ]);
    return change;
  },
};

let storage: OutboxStorage = idbStorage;

/** Swap the persistence (unit tests only); `null` restores IndexedDB. */
export function setOutboxStorage(next: OutboxStorage | null): void {
  storage = next ?? idbStorage;
}

/** An in-memory {@link OutboxStorage}, for tests. */
export function memoryOutboxStorage(): OutboxStorage & { rows: Map<string, OutboxEntry> } {
  const rows = new Map<string, OutboxEntry>();
  return {
    rows,
    getAll: () => Promise.resolve([...rows.values()].map((e) => ({ ...e }))),
    put: (e) => {
      rows.set(e.id, { ...e });
      return Promise.resolve();
    },
    remove: (id) => {
      rows.delete(id);
      return Promise.resolve();
    },
    transact: (plan) => {
      const change = plan([...rows.values()].map((e) => ({ ...e })));
      change.remove.forEach((id) => rows.delete(id));
      change.put.forEach((e) => rows.set(e.id, { ...e }));
      return Promise.resolve(change);
    },
  };
}

// ── React mirror ─────────────────────────────────────────────────────────────

interface OutboxStoreState {
  entries: OutboxEntry[];
}

/** Synchronous mirror of the outbox for rendering. Read it; never write it directly. */
export const useOutboxStore = create<OutboxStoreState>(() => ({ entries: [] }));

/**
 * Whose entries the mirror shows. `null` — nothing — from page load until the
 * replayer resolves an owner, and again after every purge, so the entries of a
 * previous session are never rendered before the live session (or, offline, the
 * My Work snapshot) says whose they may be. `undefined` removes the filter (unit
 * tests only).
 */
let mirrorOwner: string | null | undefined = null;

/**
 * Set whose entries the mirror shows (the replayer, once it knows the owner);
 * `undefined` removes the filter (unit tests).
 */
export function setOutboxOwner(userId: string | null | undefined): void {
  mirrorOwner = userId;
}

/** Re-read the outbox into {@link useOutboxStore}. Never throws. */
export async function refreshOutbox(): Promise<OutboxEntry[]> {
  let entries: OutboxEntry[];
  try {
    entries = (await storage.getAll()).sort(byAge);
  } catch {
    entries = [];
  }
  const owner = mirrorOwner;
  if (owner !== undefined) {
    entries = owner === null ? [] : entries.filter((e) => isSameUser(e.userId, owner));
  }
  const held = heldIds(entries);
  if (held.size > 0) entries = entries.map((e) => (held.has(e.id) ? { ...e, held: true } : e));
  useOutboxStore.setState({ entries });
  return entries;
}

/** Fired on `window` when a write lands in the outbox or is put back in the queue. */
export const OUTBOX_DRAIN_REQUESTED_EVENT = 'trueppm:outbox-drain-requested';

/**
 * Ask the mounted `OutboxReplayer` to drain now. Without this a write queued while
 * the browser still reports a connection (the request got no response) or a
 * "Try again" would wait for the next `online` event or a reload.
 */
export function requestOutboxDrain(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(OUTBOX_DRAIN_REQUESTED_EVENT));
}

if (typeof window !== 'undefined') {
  window.addEventListener(PWA_PURGED_EVENT, () => {
    mirrorOwner = null;
    useOutboxStore.setState({ entries: [] });
  });
}

// ── Writes ───────────────────────────────────────────────────────────────────

function newId(): string {
  return mintLibKey();
}

/** Mint an idempotency key for a time entry (the same key covers its replays). */
export function mintIdempotencyKey(): string {
  return newId();
}

/** Apply a plan, refresh the mirror, and ask for a drain when something may now go. */
async function change<C extends QueueChange>(
  plan: (rows: OutboxEntry[]) => C,
  { drain }: { drain: boolean },
): Promise<C> {
  const applied = await storage.transact(plan);
  await refreshOutbox();
  if (drain) requestOutboxDrain();
  return applied;
}

/**
 * Queue a new time entry. `attempted` says the request already left once without an
 * answer, so the server may hold the entry and this row may only be repeated as it is.
 */
export async function queueLogTime(
  userId: string,
  payload: LogTimePayload,
  now: number = Date.now(),
  { attempted = false }: { attempted?: boolean } = {},
): Promise<OutboxEntry> {
  const entry: OutboxEntry = {
    id: payload.entryId ?? newId(),
    kind: 'log_time',
    userId,
    createdAt: now,
    state: 'pending',
    attempts: attempted ? 1 : 0,
    payload,
  };
  await change(() => ({ put: [entry], remove: [] }), { drain: true });
  return entry;
}

/** Queue a new value for an entry, or fold it into what is already queued for it. */
export async function queueEditTime(
  userId: string,
  payload: EditTimePayload,
  now: number = Date.now(),
  opts: { attempted?: boolean } = {},
): Promise<void> {
  await change((rows) => planEdit(rows, userId, payload, { now, ...opts }), { drain: true });
}

/** Queue a delete, or drop what was queued when none of it ever left the device. */
export async function queueDeleteTime(
  userId: string,
  payload: DeleteTimePayload,
  now: number = Date.now(),
  opts: { attempted?: boolean } = {},
): Promise<void> {
  await change((rows) => planDelete(rows, userId, payload, { now, ...opts }), { drain: true });
}

/**
 * Whether anything for this entry still waits here. When nothing does, its `synced` rows
 * are dropped: a request is about to go straight to the server, and a leftover row would
 * go on showing the older value.
 */
export async function hasQueuedTime(userId: string, entryId: string): Promise<boolean> {
  let waiting = false;
  await change(
    (rows) => {
      waiting = unsettledFor(rows, userId, entryId).length > 0;
      const settled = rows.filter((e) => e.state === 'synced' && entryIdOf(e) === entryId);
      return { put: [], remove: waiting ? [] : settled.map((e) => e.id) };
    },
    { drain: false },
  );
  return waiting;
}

/**
 * Queue a status change. A still-unsent change to the same task by the same user
 * is replaced (last write wins on this device, ADR-0220) but keeps the earlier
 * base version: the server row this device last saw is still the one it read.
 */
export async function queueSetStatus(
  userId: string,
  payload: SetStatusPayload,
  now: number = Date.now(),
): Promise<OutboxEntry> {
  const all = await storage.getAll();
  const prior = all.find(
    (e) =>
      e.kind === 'set_status' &&
      e.userId === userId &&
      e.payload.taskId === payload.taskId &&
      e.state === 'pending',
  );
  if (prior) await storage.remove(prior.id);
  const baseVersion =
    prior?.kind === 'set_status' ? prior.payload.baseVersion : payload.baseVersion;
  const entry: OutboxEntry = {
    id: newId(),
    kind: 'set_status',
    userId,
    createdAt: prior?.createdAt ?? now,
    state: 'pending',
    attempts: 0,
    payload: { ...payload, baseVersion },
  };
  await storage.put(entry);
  await refreshOutbox();
  requestOutboxDrain();
  return entry;
}

/**
 * Take the next row to send, marked `syncing` with its attempt already counted. Null when
 * nothing may go. `handled` are the rows this drain has dealt with.
 */
export async function claimNext(
  userId: string,
  now: number,
  handled: ReadonlySet<string>,
): Promise<OutboxEntry | null> {
  const ttlOf = (e: OutboxEntry) => {
    if (e.kind === 'set_status') return null;
    return entryIdOf(e) === undefined ? LOG_TIME_TTL_MS : TIME_ENTRY_TTL_MS;
  };
  const { result } = await change((rows) => planClaim(rows, userId, { now, handled, ttlOf }), {
    drain: false,
  });
  return result;
}

/** What became of a row that was sent. */
export type SendOutcome =
  | { type: 'done'; serverVersion?: number }
  | { type: 'retry' }
  /** The server says the entry was deleted: nothing is left to log. */
  | { type: 'gone' }
  | {
      type: 'refused';
      state: 'failed' | 'conflict';
      error?: string;
      code?: string;
      current?: TimeEntryOnServer;
    };

/**
 * Record what became of a sent row. Works on the row as stored now, so a purge or a
 * Discard that landed meanwhile is never undone. Returns false when it was gone.
 */
export async function settle(id: string, outcome: SendOutcome, now: number): Promise<boolean> {
  let found = false;
  await storage.transact((rows) => {
    const row = rows.find((e) => e.id === id);
    if (!row) return { put: [], remove: [] };
    found = true;
    switch (outcome.type) {
      case 'done':
        return planDone(rows, row, outcome.serverVersion, now);
      case 'retry':
        return { put: [{ ...row, state: 'pending' as const }], remove: [] };
      case 'gone':
        return { put: [], remove: [id] };
      case 'refused': {
        const { state, error, code, current } = outcome;
        return planRefusal(rows, row, { state, error, code, current });
      }
    }
  });
  return found;
}

/** Discard one entry (the user's choice), by its id or its placeholder id. */
export async function discardOutboxEntry(id: string): Promise<void> {
  await change((rows) => planDiscard(rows, entryIdFromPlaceholder(id)), { drain: false });
}

/**
 * Put a stopped entry back in the queue and ask for a drain now.
 *
 * - "Send anyway" on an expired time entry reuses its entry id, so it cannot be logged
 *   twice. On a row with no id it is the user accepting that the server no longer
 *   remembers its key.
 * - "Try again" on a `failed` time entry mints a NEW Idempotency-Key, so a cached
 *   refusal is never replayed. A transient re-send never comes through here, so it
 *   keeps its key.
 * - "Use mine" on a conflicted edit sends it over the version the person was shown.
 */
export async function retryOutboxEntry(id: string, now: number = Date.now()): Promise<void> {
  await change((rows) => planRetry(rows, id, now), { drain: true });
}

/** Log a refused entry again under a new id, in place of the old row. */
export async function logAsNewEntry(id: string, now: number = Date.now()): Promise<void> {
  await change((rows) => planLogAsNew(rows, id, now), { drain: true });
}

/** Remove `synced` entries shown for at least {@link SYNCED_DISPLAY_MS}. */
export async function pruneSynced(now: number = Date.now()): Promise<void> {
  const all = await storage.getAll();
  let changed = false;
  for (const e of all) {
    if (e.state === 'synced' && now - (e.syncedAt ?? 0) >= SYNCED_DISPLAY_MS) {
      await storage.remove(e.id);
      changed = true;
    }
  }
  if (changed) await refreshOutbox();
}

export async function removeOutboxEntries(ids: string[]): Promise<void> {
  for (const id of ids) await storage.remove(id);
}

/**
 * Delete every entry queued by anyone other than `userId`, the user the live session
 * confirmed. Runs on confirmation even offline: a sign-in keeps the outbox so the
 * same user loses nothing, and this is what keeps a previous user's entries from
 * outliving someone else's sign-in.
 */
export async function discardForeignEntries(userId: string): Promise<void> {
  const foreign = (await storage.getAll()).filter((e) => !isSameUser(e.userId, userId));
  if (foreign.length === 0) return;
  await removeOutboxEntries(foreign.map((e) => e.id));
  await refreshOutbox();
}

/**
 * Whose queue a write made now belongs to. The confirmed `/auth/me/` id when the
 * shell has it; on a cold offline launch, where no identity can be confirmed, the
 * owner of what is saved on this device — the same trust ADR-1523 §4 places in it, and
 * the drain re-checks the id against the live session before anything is sent.
 */
export async function resolveOutboxUserId(confirmedUserId: string | null): Promise<string | null> {
  if (confirmedUserId) return confirmedUserId;
  return loadDeviceOwner();
}
