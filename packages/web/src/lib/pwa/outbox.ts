/**
 * The PWA outbox: offline writes that survive a reload (ADR-1523 §6, #1427).
 *
 * Two kinds, and only these — every other write stays online-only:
 * - `log_time` → `POST /tasks/{id}/time-entries/` carrying an `Idempotency-Key`
 *   minted **when the entry is queued**, so a replay after a lost response does
 *   not log the hours twice. The server keeps a key for 24 h, so an entry older
 *   than {@link LOG_TIME_TTL_MS} is marked `expired` instead of being sent, and
 *   waits for the user to send or discard it.
 * - `set_status` → `PATCH /tasks/{id}/` with `X-Base-Version` = the task's
 *   `server_version` when queued (ADR-0217). A 409 marks it `conflict` and it is
 *   not retried: the server's value stands. A second offline status change on the
 *   same task replaces the first (last write wins on this device, ADR-0220).
 *
 * Lifecycle: `pending` → `syncing` → `synced` (pruned shortly after, once the row
 * has shown "Synced"), or `failed` / `conflict` / `expired`, each kept until the
 * user acts. A network error, 401, 429 or 5xx leaves the entry `pending`.
 *
 * Bound to the user: every entry carries `userId`. An explicit sign-out clears the
 * store (`purgePwaUserData`); a sign-in keeps it, because the same user signing
 * back in after an expired session must not lose hours logged offline, and the
 * replayer deletes every entry whose user is not the one the live session
 * confirmed ({@link discardForeignEntries}) — so another user's entries are never
 * replayed under someone else's session, and the mirror shows only the confirmed
 * owner's entries ({@link setOutboxOwner}).
 *
 * Storage is the `outbox` store of the `trueppm-pwa` IndexedDB database. A small
 * Zustand mirror ({@link useOutboxStore}) lets React read it synchronously; every
 * write here refreshes it.
 */
import { create } from 'zustand';
import {
  idbAvailable,
  loadMyWorkSnapshot,
  pwaDb,
  PWA_PURGED_EVENT,
  type StoredOutboxEntry,
} from '@/lib/pwa/pwaStore';
import { isSameUser } from '@/lib/userId';
import type { TaskStatus } from '@/types';

/** The server's idempotency-key retention (`IDEMPOTENCY_RETENTION_HOURS`, 24 h). */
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
  /**
   * The id the server gave a synced `log_time` entry, so Undo can delete what was
   * actually created rather than only the local row.
   */
  serverId?: string;
  /** The server's reason for a `failed` entry. */
  error?: string;
  /** The user chose "Send anyway" on an expired entry. */
  forceSend?: boolean;
  /**
   * When a `log_time` entry's current Idempotency-Key was minted, if not at
   * `createdAt`: "Try again" on a refused entry mints a fresh key, and the 24 h
   * window the server keeps a key for starts again from then.
   */
  keyMintedAt?: number;
}

export interface LogTimePayload {
  taskId: string;
  taskName: string;
  minutes: number;
  entryDate: string;
  note: string;
  idempotencyKey: string;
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
  | (OutboxBase & { kind: 'set_status'; payload: SetStatusPayload });

/** States that still mean "will be sent": counted in the reconnect banner. */
export function isQueued(entry: OutboxEntry): boolean {
  return entry.state === 'pending' || entry.state === 'syncing';
}

/** States that wait for the user (the dead-letter view). */
export function needsAttention(entry: OutboxEntry): boolean {
  return entry.state === 'failed' || entry.state === 'conflict' || entry.state === 'expired';
}

export function isOutboxPlaceholderId(id: string): boolean {
  return id.startsWith(OUTBOX_ENTRY_ID_PREFIX);
}

// ── Storage ──────────────────────────────────────────────────────────────────

/** The persistence the outbox needs; IndexedDB in the app, a Map in unit tests. */
export interface OutboxStorage {
  getAll(): Promise<OutboxEntry[]>;
  put(entry: OutboxEntry): Promise<void>;
  /** Overwrite the row only if it still exists; false when it is gone (purged, discarded). */
  update(entry: OutboxEntry): Promise<boolean>;
  remove(id: string): Promise<void>;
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
  async update(entry) {
    if (!idbAvailable()) return false;
    // One readwrite transaction, so a purge cannot land between the check and the put.
    const tx = (await pwaDb()).transaction('outbox', 'readwrite');
    const exists = (await tx.store.getKey(entry.id)) !== undefined;
    if (exists) await tx.store.put(entry);
    await tx.done;
    return exists;
  },
  async remove(id) {
    if (!idbAvailable()) return;
    await (await pwaDb()).delete('outbox', id);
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
    update: (e) => {
      if (!rows.has(e.id)) return Promise.resolve(false);
      rows.set(e.id, { ...e });
      return Promise.resolve(true);
    },
    remove: (id) => {
      rows.delete(id);
      return Promise.resolve();
    },
  };
}

// ── React mirror ─────────────────────────────────────────────────────────────

interface OutboxStoreState {
  entries: OutboxEntry[];
}

/** Synchronous mirror of the outbox for rendering. Read it; never write it directly. */
export const useOutboxStore = create<OutboxStoreState>(() => ({ entries: [] }));

function byAge(a: OutboxEntry, b: OutboxEntry): number {
  return a.createdAt - b.createdAt;
}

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
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Mint an idempotency key for a time entry (the same key covers its replays). */
export function mintIdempotencyKey(): string {
  return newId();
}

export async function queueLogTime(
  userId: string,
  payload: LogTimePayload,
  now: number = Date.now(),
): Promise<OutboxEntry> {
  const entry: OutboxEntry = {
    id: newId(),
    kind: 'log_time',
    userId,
    createdAt: now,
    state: 'pending',
    attempts: 0,
    payload,
  };
  await storage.put(entry);
  await refreshOutbox();
  requestOutboxDrain();
  return entry;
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
 * Overwrite an entry's row only if it still exists, so a drain that read the outbox
 * before a purge or a Discard cannot write the row back. Returns whether it did.
 */
export async function updateOutboxEntry(entry: OutboxEntry): Promise<boolean> {
  return storage.update(entry);
}

/** Discard one entry (the user's choice, or the Undo on a queued time entry). */
export async function discardOutboxEntry(id: string): Promise<void> {
  await storage.remove(
    id.startsWith(OUTBOX_ENTRY_ID_PREFIX) ? id.slice(OUTBOX_ENTRY_ID_PREFIX.length) : id,
  );
  await refreshOutbox();
}

/**
 * Put a `failed` or `expired` entry back in the queue and ask for a drain now.
 *
 * - "Send anyway" on an expired time entry is the user accepting that the server no
 *   longer remembers its key, so it is sent once more without the TTL check.
 * - "Try again" on a `failed` time entry mints a NEW Idempotency-Key: the server
 *   refused the first request and logged nothing, and it replays any non-5xx
 *   response for a key it still holds, so re-sending the old key would return the
 *   cached refusal for 24 h. A transient re-send never comes through here, so it
 *   keeps its key.
 */
export async function retryOutboxEntry(id: string, now: number = Date.now()): Promise<void> {
  const entry = (await storage.getAll()).find((e) => e.id === id);
  if (!entry) return;
  const base = {
    state: 'pending' as const,
    error: undefined,
    forceSend: entry.state === 'expired' ? true : entry.forceSend,
  };
  const next: OutboxEntry =
    entry.kind === 'log_time' && entry.state === 'failed'
      ? {
          ...entry,
          ...base,
          keyMintedAt: now,
          payload: { ...entry.payload, idempotencyKey: mintIdempotencyKey() },
        }
      : { ...entry, ...base };
  await storage.put(next);
  await refreshOutbox();
  requestOutboxDrain();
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

/** All entries, oldest first (storage read, not the mirror). */
export async function listOutbox(): Promise<OutboxEntry[]> {
  return (await storage.getAll()).sort(byAge);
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
 * owner of the My Work snapshot — the same trust ADR-1523 §4 places in it, and
 * the drain re-checks the id against the live session before anything is sent.
 */
export async function resolveOutboxUserId(confirmedUserId: string | null): Promise<string | null> {
  if (confirmedUserId) return confirmedUserId;
  const snap = await loadMyWorkSnapshot();
  return snap?.userId ?? null;
}
