/**
 * Replays the PWA outbox (ADR-1523 §6) against the live session.
 *
 * Runs on app start and on the `online` event, from `OutboxReplayer`. Entries go
 * **oldest first** and the drain stops at the first transient failure (no
 * response, 401, 429, 5xx), so a later write never lands before an earlier one.
 * Authority is never cached: each request goes through the normal API client,
 * which refreshes the session first, and the caller passes the user id the live
 * session confirmed — entries queued by anyone else are deleted, never sent.
 *
 * Concurrency: two tabs draining at once would send a status change twice and
 * turn the second into a false conflict, so the drain holds a Web Lock where the
 * browser has one, and a module-level promise always.
 *
 * Identity is re-checked before every send, not once per drain: a sign-in in
 * another tab shares the refresh cookie, so a refresh mid-drain can swap the
 * session to another user. A purge (sign-out, sign-in) aborts the drain, and every
 * row write after a send goes through `updateOutboxEntry`, which never re-creates a
 * row the purge deleted.
 */
import axios from 'axios';
import { apiClient } from '@/api/client';
import { isSameUser } from '@/lib/userId';
import { PWA_PURGED_EVENT } from '@/lib/pwa/pwaStore';
import {
  LOG_TIME_TTL_MS,
  listOutbox,
  refreshOutbox,
  removeOutboxEntries,
  updateOutboxEntry,
  type OutboxEntry,
} from '@/lib/pwa/outbox';

export interface DrainResult {
  /** Entries the server accepted in this drain. */
  synced: number;
  /** True when a transient failure stopped the drain; try again later. */
  retry: boolean;
  /** Attempts of the entry that stopped the drain, for backoff. */
  attempts: number;
}

export type OutboxSender = (entry: OutboxEntry) => Promise<void>;

/** The id the live session holds right now, or null when none is confirmed. */
export type CurrentUserReader = () => string | null;

/** Bumped by every purge; a drain that sees it move stops sending. */
let purgeGeneration = 0;
if (typeof window !== 'undefined') {
  window.addEventListener(PWA_PURGED_EVENT, () => {
    purgeGeneration += 1;
  });
}

/** Send one entry with its replay-safety headers. */
export const sendOutboxEntry: OutboxSender = async (entry) => {
  if (entry.kind === 'log_time') {
    const p = entry.payload;
    await apiClient.post(
      `/tasks/${p.taskId}/time-entries/`,
      { minutes: p.minutes, entry_date: p.entryDate, note: p.note },
      { headers: { 'Idempotency-Key': p.idempotencyKey } },
    );
    return;
  }
  const p = entry.payload;
  const headers: Record<string, string> = { 'X-Source': 'my_work' };
  if (p.baseVersion !== null) headers['X-Base-Version'] = String(p.baseVersion);
  await apiClient.patch(`/tasks/${p.taskId}/`, { status: p.status }, { headers });
};

function httpStatus(error: unknown): number | undefined {
  return axios.isAxiosError(error) ? error.response?.status : undefined;
}

function isTransient(status: number | undefined): boolean {
  return status === undefined || status === 401 || status === 429 || status >= 500;
}

function failureMessage(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const data: unknown = error.response?.data;
    if (data && typeof data === 'object' && 'detail' in data) {
      const detail = (data as { detail: unknown }).detail;
      if (typeof detail === 'string' && detail) return detail;
    }
  }
  return 'The server refused this change.';
}

async function drainOnce(
  userId: string,
  send: OutboxSender,
  now: () => number,
  currentUser: CurrentUserReader,
): Promise<DrainResult> {
  const result: DrainResult = { synced: 0, retry: false, attempts: 0 };
  const generation = purgeGeneration;
  const all = await listOutbox();
  const foreign = all.filter((e) => !isSameUser(e.userId, userId));
  if (foreign.length > 0) await removeOutboxEntries(foreign.map((e) => e.id));

  for (const entry of all) {
    if (foreign.includes(entry)) continue;
    // `syncing` left behind by a closed tab is resent: both kinds are replay-safe.
    if (entry.state !== 'pending' && entry.state !== 'syncing') continue;

    // Stop, without writing anything, once the session is no longer the one this
    // drain started for: purged (signed out or in), or now another user's.
    if (purgeGeneration !== generation) break;
    const live = currentUser();
    if (live === null || !isSameUser(live, userId)) break;

    if (
      entry.kind === 'log_time' &&
      !entry.forceSend &&
      now() - (entry.keyMintedAt ?? entry.createdAt) > LOG_TIME_TTL_MS
    ) {
      await updateOutboxEntry({ ...entry, state: 'expired' });
      continue;
    }

    // Gone since the snapshot (discarded, purged): never send it.
    if (!(await updateOutboxEntry({ ...entry, state: 'syncing' }))) continue;
    await refreshOutbox();
    try {
      await send(entry);
      await updateOutboxEntry({ ...entry, state: 'synced', syncedAt: now(), error: undefined });
      result.synced += 1;
    } catch (error) {
      const status = httpStatus(error);
      if (isTransient(status)) {
        const attempts = entry.attempts + 1;
        await updateOutboxEntry({ ...entry, state: 'pending', attempts });
        result.retry = true;
        result.attempts = attempts;
        break;
      }
      if (status === 409 && entry.kind === 'set_status') {
        await updateOutboxEntry({ ...entry, state: 'conflict' });
      } else {
        await updateOutboxEntry({ ...entry, state: 'failed', error: failureMessage(error) });
      }
    }
  }
  await refreshOutbox();
  return result;
}

let inFlight: Promise<DrainResult> | null = null;

/**
 * Send every queued entry that belongs to `userId`. Never throws; concurrent
 * calls share one drain. `currentUser` is read before each send (default: the
 * drain's own user, for callers with no live session to consult).
 */
export function drainOutbox(
  userId: string,
  send: OutboxSender = sendOutboxEntry,
  now: () => number = Date.now,
  currentUser: CurrentUserReader = () => userId,
): Promise<DrainResult> {
  if (inFlight) return inFlight;
  const run = async (): Promise<DrainResult> => {
    try {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
      if (locks) {
        // `request` is typed `Promise<any>`; carry the result out through the closure.
        let locked: DrainResult | null = null;
        await locks.request('trueppm-pwa-outbox', async () => {
          locked = await drainOnce(userId, send, now, currentUser);
        });
        if (locked) return locked;
        return { synced: 0, retry: true, attempts: 0 };
      }
      return await drainOnce(userId, send, now, currentUser);
    } catch {
      return { synced: 0, retry: true, attempts: 0 };
    }
  };
  inFlight = run().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Backoff before the next attempt after a transient failure: 5 s doubling, capped at 5 min. */
export function retryDelayMs(attempts: number): number {
  return Math.min(5000 * 2 ** Math.max(0, attempts - 1), 5 * 60 * 1000);
}
