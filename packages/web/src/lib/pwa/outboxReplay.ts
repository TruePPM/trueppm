/**
 * Replays the PWA outbox (ADR-1523 §6) against the live session.
 *
 * Runs on app start and on the `online` event, from `OutboxReplayer`. Entries go
 * **oldest first** and the drain stops at the first transient failure (no
 * response, 401, 408, 429, 5xx), so a later write never lands before an earlier one.
 * Each row is taken from storage just before it is sent, never from a list read when the
 * drain began: what the person typed in between is what goes.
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
 * session to another user. The check is bound to the token the request actually
 * carries: {@link sendOutboxEntry} asks `/auth/me/` who the current token belongs
 * to whenever it is not the token last confirmed, pins the request to that token
 * (`pinnedAccessToken`), and turns off the client's 401 refresh-and-replay for it
 * (`skipAuthRefresh`) — that replay would store whatever token the cookie mints,
 * possibly another user's, and resend the write under it. A 401 is transient here:
 * the drain backs off, and the next send confirms identity again first. A purge
 * (sign-out, sign-in) aborts the drain, and every row write after a send goes
 * through `settle`, which never re-creates a row the purge deleted.
 *
 * Storage failures (IndexedDB blocked or refusing) back off like a transient
 * network failure, with a count of their own, so a broken database is not polled
 * every 5 seconds forever.
 */
import axios from 'axios';
import { apiClient } from '@/api/client';
import { isSameUser } from '@/lib/userId';
import { isRetryableConflict } from '@/lib/retryableConflict';
import { useAuthStore } from '@/stores/authStore';
import { PWA_PURGED_EVENT } from '@/lib/pwa/pwaStore';
import {
  claimNext,
  refreshOutbox,
  settle,
  type OutboxEntry,
  type SendOutcome,
  type TimeEntryOnServer,
} from '@/lib/pwa/outbox';
import { ENTRY_GONE } from '@/lib/pwa/timeQueue';
import { extractValidationMessage } from '@/lib/apiError';
import { deleteTimeEntryRequest, patchTimeEntry, postTimeEntry } from '@/lib/timeEntryRequests';

export interface DrainResult {
  /** Entries the server accepted in this drain. */
  synced: number;
  /** True when a transient failure stopped the drain; try again later. */
  retry: boolean;
  /** Attempts of the entry that stopped the drain, for backoff. */
  attempts: number;
  /** Task names of entries not logged because they were deleted on another device. */
  deletedElsewhere: string[];
}

/** Send one entry; resolves with the `server_version` of the time entry it wrote. */
export type OutboxSender = (entry: OutboxEntry) => Promise<number | undefined | void>;

/** The id the live session holds right now, or null when none is confirmed. */
export type CurrentUserReader = () => string | null;

/** Bumped by every purge; a drain that sees it move stops sending. */
let purgeGeneration = 0;

/** The access token `/auth/me/` last said belongs to `userId`. */
let confirmed: { token: string; userId: string } | null = null;

if (typeof window !== 'undefined') {
  window.addEventListener(PWA_PURGED_EVENT, () => {
    purgeGeneration += 1;
    confirmed = null;
  });
}

/** The live token is not the queuing user's (or none could be confirmed). Transient. */
export class OutboxIdentityError extends Error {
  constructor() {
    super('The signed-in session is not the one that queued this change.');
    this.name = 'OutboxIdentityError';
  }
}

function bearerOf(headers: unknown): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const raw = (headers as Record<string, unknown>).Authorization;
  return typeof raw === 'string' && raw.startsWith('Bearer ') ? raw.slice('Bearer '.length) : null;
}

/**
 * The access token to send `userId`'s entry with, confirmed to be theirs.
 *
 * Reuses the last confirmation while the store still holds that same token;
 * otherwise asks `/auth/me/` through the normal path (a 401 there refreshes and
 * replays the GET, which is safe) and takes the token the answering request
 * actually carried, so the identity checked and the token sent are the same one.
 */
async function tokenConfirmedFor(userId: string): Promise<string> {
  const current = useAuthStore.getState().accessToken;
  if (current && confirmed?.token === current && isSameUser(confirmed.userId, userId)) {
    return current;
  }
  confirmed = null;
  const me = await apiClient.get<{ id: number | string }>('/auth/me/');
  const token = bearerOf(me.config?.headers) ?? useAuthStore.getState().accessToken;
  if (!token || !isSameUser(me.data.id, userId)) throw new OutboxIdentityError();
  confirmed = { token, userId };
  return token;
}

/**
 * Request options that send a queued write as `userId` and no one else: the token
 * `/auth/me/` confirmed is theirs, pinned, with the client's 401 refresh-and-replay
 * off. Every offline queue replays through this, not only the PWA outbox. Throws
 * {@link OutboxIdentityError} when the live session is not `userId`'s; pair a 401
 * from the send with {@link noteSendUnauthorized}.
 */
export async function authForSend(
  userId: string,
): Promise<{ pinnedAccessToken: string; skipAuthRefresh: true }> {
  return { pinnedAccessToken: await tokenConfirmedFor(userId), skipAuthRefresh: true };
}

/** The pinned token went stale (a 401): confirm identity again before the next send. */
export function noteSendUnauthorized(): void {
  confirmed = null;
}

/** Send one entry with its replay-safety headers, as the user who queued it. */
export const sendOutboxEntry: OutboxSender = async (entry) => {
  const auth = await authForSend(entry.userId);
  try {
    if (entry.kind === 'log_time')
      return (await postTimeEntry(entry.payload, auth))?.server_version;
    if (entry.kind === 'edit_time') {
      return (await patchTimeEntry(entry.payload, auth))?.server_version;
    }
    if (entry.kind === 'delete_time') {
      await deleteTimeEntryRequest(entry.payload, auth);
      return undefined;
    }
    const p = entry.payload;
    const headers: Record<string, string> = { 'X-Source': 'my_work' };
    // A status change whose response was lost is resent with the same base version
    // after it landed. The server's `check_field_conflict` counts only fields whose
    // value the payload changes, so resending the status the row already holds is
    // not a conflict. It still answers 409 when the intervening history cannot be
    // reconstructed (fail-closed), and that rare 409 shows as a conflict here.
    if (p.baseVersion !== null) headers['X-Base-Version'] = String(p.baseVersion);
    await apiClient.patch(`/tasks/${p.taskId}/`, { status: p.status }, { headers, ...auth });
    return undefined;
  } catch (error) {
    // The pinned token went stale: confirm again (through a refresh) before the next send.
    if (httpStatus(error) === 401) noteSendUnauthorized();
    throw error;
  }
};

function httpStatus(error: unknown): number | undefined {
  return axios.isAxiosError(error) ? error.response?.status : undefined;
}

/**
 * True when a failed offline-queue send should keep the op and stop the flush: the
 * identity could not be confirmed (or is someone else's), the request got no
 * response, or the server answered 401, 408, 429, 5xx or a retryable 409 `conflict` (a
 * deadlock abort that saved nothing). A definite other 4xx is the server refusing
 * the change, which is terminal.
 */
export function isTransientSendFailure(error: unknown): boolean {
  if (error instanceof OutboxIdentityError) return true;
  return axios.isAxiosError(error) && isTransientError(error);
}

function isTransientError(error: unknown): boolean {
  return isTransient(httpStatus(error)) || isRetryableConflict(error);
}

function isTransient(status: number | undefined): boolean {
  return (
    status === undefined || status === 401 || status === 408 || status === 429 || status >= 500
  );
}

function bodyOf(error: unknown): { code?: unknown; current?: unknown } {
  const data: unknown = axios.isAxiosError(error) ? error.response?.data : undefined;
  return typeof data === 'object' && data !== null ? data : {};
}

/** True when the entry already reads what this edit would make it: an earlier try landed. */
function alreadyApplied(
  changes: Extract<OutboxEntry, { kind: 'edit_time' }>['payload']['changes'],
  current: TimeEntryOnServer,
): boolean {
  return (
    (changes.minutes === undefined || changes.minutes === current.minutes) &&
    (changes.entry_date === undefined || changes.entry_date === current.entry_date) &&
    (changes.note === undefined || changes.note === current.note)
  );
}

/** What a failed send means for its row (ADR-1810 §6). */
function outcomeOf(entry: OutboxEntry, error: unknown): SendOutcome {
  // A retryable 409 `conflict` is a deadlock abort, not "someone changed this
  // first": nothing was saved, so it goes back to pending like a 5xx.
  if (isTransientError(error)) return { type: 'retry' };
  const status = httpStatus(error);
  const { code: rawCode, current } = bodyOf(error);
  const code = typeof rawCode === 'string' ? rawCode : undefined;
  const missing = status === 404 || status === 410;

  if (entry.kind === 'set_status' && status === 409) return { type: 'refused', state: 'conflict' };
  if (entry.kind === 'delete_time' && missing) return { type: 'done' };
  if (entry.kind === 'log_time' && code === 'entry_deleted') return { type: 'gone' };
  if (entry.kind === 'edit_time') {
    if (missing) {
      const message = 'This entry was deleted.';
      return { type: 'refused', state: 'failed', error: message, code: ENTRY_GONE };
    }
    if (code === 'entry_changed' && current) {
      const theirs = current as TimeEntryOnServer;
      if (alreadyApplied(entry.payload.changes, theirs)) {
        return { type: 'done', serverVersion: theirs.server_version };
      }
      return { type: 'refused', state: 'conflict', code, current: theirs };
    }
  }
  const message = extractValidationMessage(error, 'The server refused this change.');
  return { type: 'refused', state: 'failed', error: message, code };
}

async function drainOnce(
  userId: string,
  send: OutboxSender,
  now: () => number,
  currentUser: CurrentUserReader,
): Promise<DrainResult> {
  const result: DrainResult = { synced: 0, retry: false, attempts: 0, deletedElsewhere: [] };
  const generation = purgeGeneration;
  const handled = new Set<string>();
  // Stop, without sending anything, once the session is no longer the one this drain
  // started for: purged (signed out or in), or now another user's.
  const sessionEnded = () => {
    const live = currentUser();
    return purgeGeneration !== generation || live === null || !isSameUser(live, userId);
  };

  while (!sessionEnded()) {
    // `syncing` left behind by a closed tab is taken again: every kind is replay-safe.
    const entry = await claimNext(userId, now(), handled);
    if (!entry) break;
    if (sessionEnded()) {
      await settle(entry.id, { type: 'retry' }, now());
      break;
    }
    handled.add(entry.id);
    let outcome: SendOutcome;
    try {
      const serverVersion = (await send(entry)) ?? undefined;
      outcome = { type: 'done', serverVersion };
    } catch (error) {
      outcome = outcomeOf(entry, error);
    }
    await settle(entry.id, outcome, now());
    if (outcome.type === 'done') result.synced += 1;
    if (outcome.type === 'gone') result.deletedElsewhere.push(entry.payload.taskName);
    if (outcome.type === 'retry') {
      result.retry = true;
      result.attempts = entry.attempts;
      break;
    }
  }
  await refreshOutbox();
  return result;
}

let inFlight: Promise<DrainResult> | null = null;
/** Consecutive drains that failed on storage itself (IndexedDB), for backoff. */
let storageFailures = 0;
let exclusiveTail: Promise<unknown> = Promise.resolve();

/**
 * Run `fn` with no drain running: after every earlier exclusive section in this
 * tab, and holding the `trueppm-pwa-outbox` Web Lock against other tabs where the
 * browser has one.
 */
function outboxExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks) return fn();
    // `request` is typed `Promise<any>`; carry the result out through a box.
    const box: { value?: T } = {};
    await locks.request('trueppm-pwa-outbox', async () => {
      box.value = await fn();
    });
    return box.value as T;
  };
  const next = exclusiveTail.then(run, run);
  exclusiveTail = next.catch(() => undefined);
  return next;
}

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
      const result = await outboxExclusive(() => drainOnce(userId, send, now, currentUser));
      storageFailures = 0;
      return result;
    } catch {
      // Only storage throws out of a drain (send failures are caught per entry).
      storageFailures += 1;
      return { synced: 0, retry: true, attempts: storageFailures, deletedElsewhere: [] };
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
