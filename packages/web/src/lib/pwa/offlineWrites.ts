/**
 * Route the offline-capable writes (ADR-1523 §6, ADR-1810 §6) into the persistent outbox.
 *
 * A write goes to the outbox when the browser reports no network, or when it was
 * attempted online and may have reached the server without an answer. A time entry
 * carries the same id and Idempotency-Key in both attempts, so a request that did land
 * is not logged twice when the outbox replays it.
 */
import type { QueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { isNetworkFailure } from '@/lib/pwa/pwaStore';
import {
  entryIdFromPlaceholder,
  hasQueuedTime,
  queueDeleteTime,
  queueEditTime,
  queueLogTime,
  queueSetStatus,
  resolveOutboxUserId,
  type DeleteTimePayload,
  type EditTimePayload,
  type LogTimePayload,
  type OutboxEntry,
  type SetStatusPayload,
} from '@/lib/pwa/outbox';
import {
  deleteTimeEntryRequest,
  patchTimeEntry,
  postTimeEntry,
  type TimeEntryResponse,
} from '@/lib/timeEntryRequests';

/** The browser reports no network (`navigator.onLine === false`). */
export function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** Whether a failed online attempt should fall back to the outbox. */
export function shouldQueueAfter(error: unknown): boolean {
  return isNetworkFailure(error);
}

/**
 * Whether a time write that failed may still have been saved: no answer at all, or a
 * proxy answering for a server that took too long. Asking the person to log it again
 * would give it a new id, and so could log it twice; the outbox repeats it under this one.
 */
function timeMayHaveLanded(error: unknown): boolean {
  if (isNetworkFailure(error)) return true;
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  return status === 408 || status === 502 || status === 503 || status === 504;
}

function confirmedUserId(queryClient: QueryClient): string | null {
  const user = queryClient.getQueryData<{ id: number | string }>(['current-user']);
  return user ? String(user.id) : null;
}

async function ownerOrThrow(queryClient: QueryClient): Promise<string> {
  const userId = await resolveOutboxUserId(confirmedUserId(queryClient));
  if (!userId) throw new Error('No signed-in user to save this change for');
  return userId;
}

export async function queueStatusOffline(
  queryClient: QueryClient,
  payload: SetStatusPayload,
): Promise<OutboxEntry> {
  return queueSetStatus(await ownerOrThrow(queryClient), payload);
}

// ── Time entries ─────────────────────────────────────────────────────────────

/** Writes to one entry run one after another, so a change never overtakes its create. */
const tails = new Map<string, Promise<unknown>>();

function inOrder<T>(entryId: string, write: () => Promise<T>): Promise<T> {
  const next = (tails.get(entryId) ?? Promise.resolve()).then(write, write);
  tails.set(entryId, next);
  const release = () => {
    if (tails.get(entryId) === next) tails.delete(entryId);
  };
  next.then(release, release);
  return next;
}

/**
 * Entries whose create the server refused. A change typed before the refusal came back
 * still carries the id, and has to create the entry rather than edit one that is not there.
 */
const refusedCreates = new Set<string>();

/**
 * Run `direct`, or `queue` when offline, when earlier changes to the entry still wait (a
 * direct request would overtake them; a create has none), or when `direct` may have
 * landed unanswered.
 */
async function directOrQueued<T>(
  queryClient: QueryClient,
  entryId: string,
  direct: () => Promise<T>,
  queue: (userId: string, attempted: boolean) => Promise<unknown>,
  { isNew = false }: { isNew?: boolean } = {},
): Promise<{ queued: boolean; data?: T }> {
  if (browserOffline()) {
    await queue(await ownerOrThrow(queryClient), false);
    return { queued: true };
  }
  const userId = isNew
    ? null
    : await resolveOutboxUserId(confirmedUserId(queryClient)).catch(() => null);
  if (userId && (await hasQueuedTime(userId, entryId).catch(() => false))) {
    await queue(userId, false);
    return { queued: true };
  }
  try {
    return { queued: false, data: await direct() };
  } catch (error) {
    if (!timeMayHaveLanded(error)) throw error;
    try {
      await queue(await ownerOrThrow(queryClient), true);
    } catch {
      // Nowhere to keep it: the caller shows the failure and keeps what was typed.
      throw error;
    }
    return { queued: true };
  }
}

type NewTime = LogTimePayload & { entryId: string };

async function createNow(
  queryClient: QueryClient,
  payload: NewTime,
): Promise<{ queued: boolean; data?: TimeEntryResponse }> {
  const { entryId } = payload;
  try {
    const result = await directOrQueued(
      queryClient,
      entryId,
      () => postTimeEntry(payload),
      (userId, attempted) => queueLogTime(userId, payload, undefined, { attempted }),
      { isNew: true },
    );
    refusedCreates.delete(entryId);
    return result;
  } catch (error) {
    refusedCreates.add(entryId);
    throw error;
  }
}

/** Create a time entry under the id in `payload`, now or once back online. */
export function createTime(
  queryClient: QueryClient,
  payload: NewTime,
): Promise<{ queued: boolean; data?: TimeEntryResponse }> {
  return inOrder(payload.entryId, () => createNow(queryClient, payload));
}

/**
 * Change a time entry, now or once back online. Sent directly it carries no base
 * version, so the last write wins as it always has; queued, it carries the version the
 * person saw, because someone may have changed the entry by the time it is sent.
 */
export function editTime(
  queryClient: QueryClient,
  payload: EditTimePayload,
  idempotencyKey: string,
): Promise<{ queued: boolean }> {
  const { entryId } = payload;
  return inOrder(entryId, () => {
    if (refusedCreates.has(entryId)) {
      const { taskId, taskName, category, labels, minutes, entryDate } = payload;
      const note = payload.changes.note ?? payload.note ?? '';
      const target = { taskId, taskName, category, labels, minutes, entryDate, note };
      return createNow(queryClient, { ...target, entryId, idempotencyKey });
    }
    return directOrQueued(
      queryClient,
      entryId,
      () => patchTimeEntry({ ...payload, baseVersion: null }),
      (userId, attempted) => queueEditTime(userId, payload, undefined, { attempted }),
    );
  });
}

/**
 * Delete a time entry, now or once back online. One that never left the device is just
 * dropped. `payload.entryId` may be the placeholder id a queued entry is returned under.
 * `missing` is true when the server no longer had it, which is what was asked for.
 */
export function deleteTime(
  queryClient: QueryClient,
  payload: DeleteTimePayload,
): Promise<{ queued: boolean; missing: boolean }> {
  const entryId = entryIdFromPlaceholder(payload.entryId);
  return inOrder(entryId, async () => {
    try {
      const { queued } = await directOrQueued(
        queryClient,
        entryId,
        () => deleteTimeEntryRequest({ entryId }),
        (userId, attempted) =>
          queueDeleteTime(userId, { ...payload, entryId }, undefined, { attempted }),
      );
      return { queued, missing: false };
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (status === 404 || status === 410) return { queued: false, missing: true };
      throw error;
    }
  });
}
