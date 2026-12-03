/**
 * Route the two offline-capable writes (ADR-1523 §6) into the persistent outbox.
 *
 * A write goes to the outbox when the browser reports no network, or when it was
 * attempted online and got no HTTP response at all. A `log_time` carries the same
 * Idempotency-Key in both attempts, so a request that did reach the server before
 * its response was lost is not logged twice when the outbox replays it.
 */
import type { QueryClient } from '@tanstack/react-query';
import { isNetworkFailure } from '@/lib/pwa/pwaStore';
import {
  queueLogTime,
  queueSetStatus,
  resolveOutboxUserId,
  type LogTimePayload,
  type OutboxEntry,
  type SetStatusPayload,
} from '@/lib/pwa/outbox';

/** The browser reports no network (`navigator.onLine === false`). */
export function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** Whether a failed online attempt should fall back to the outbox. */
export function shouldQueueAfter(error: unknown): boolean {
  return isNetworkFailure(error);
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

export async function queueLogTimeOffline(
  queryClient: QueryClient,
  payload: LogTimePayload,
): Promise<OutboxEntry> {
  return queueLogTime(await ownerOrThrow(queryClient), payload);
}

export async function queueStatusOffline(
  queryClient: QueryClient,
  payload: SetStatusPayload,
): Promise<OutboxEntry> {
  return queueSetStatus(await ownerOrThrow(queryClient), payload);
}
