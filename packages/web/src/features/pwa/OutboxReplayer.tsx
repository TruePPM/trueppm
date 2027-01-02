/**
 * Drives the PWA outbox replay (ADR-1523 §6). Renders nothing.
 *
 * Drains on app start, on every `online` event, and whenever a write lands in the
 * outbox or the user puts one back in the queue (`requestOutboxDrain`: a write
 * queued after a request got no response while the browser still reports a
 * connection, "Try again", "Send anyway") — always once the live session has
 * confirmed who is signed in (`/auth/me/`), because authority is never cached: an
 * entry is only ever sent as the user who queued it, and that is re-checked before
 * each send (a reconnect asks again if nobody is confirmed yet). On confirmation it deletes every entry another user queued, even
 * offline, since a sign-in keeps the outbox. After a transient failure it retries
 * with backoff; after entries sync it refreshes My Work and the timesheet, and
 * prunes the `synced` entries once their badge has shown.
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { toast } from '@/components/Toast';
import { invalidateTime } from '@/features/timeentry/timeQueryKeys';
import { discardForeignWeeks } from '@/lib/pwa/pwaStore';
import {
  discardForeignEntries,
  OUTBOX_DRAIN_REQUESTED_EVENT,
  pruneSynced,
  refreshOutbox,
  resolveOutboxUserId,
  setOutboxOwner,
  SYNCED_DISPLAY_MS,
} from '@/lib/pwa/outbox';
import { drainOutbox, retryDelayMs } from '@/lib/pwa/outboxReplay';

export function OutboxReplayer() {
  const queryClient = useQueryClient();
  const { user } = useCurrentUser();
  const userId = user ? String(user.id) : null;

  // Show what a previous session left queued, even before anyone is confirmed —
  // but only the entries of the owner the shell trusts (the confirmed user, else
  // the My Work snapshot's): after a sign-in purged the snapshot, nothing shows
  // until `/auth/me/` says whose entries these may be.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // Storage may be unavailable or blocked: then the snapshot owner is unknown
      // and the mirror shows only the confirmed user's entries (or none).
      const owner = await resolveOutboxUserId(userId).catch(() => userId);
      if (cancelled) return;
      setOutboxOwner(owner);
      await refreshOutbox();
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  // A cold offline launch fails `/auth/me/`, and nothing asks again on reconnect:
  // TanStack Query assumes it started online, so the `online` event is no change to
  // it and `refetchOnReconnect` never fires. Without this the outbox waits for a
  // reload to learn who is signed in.
  useEffect(() => {
    if (userId) return undefined;
    const confirm = () => void queryClient.refetchQueries({ queryKey: ['current-user'] });
    window.addEventListener('online', confirm);
    return () => window.removeEventListener('online', confirm);
  }, [userId, queryClient]);

  useEffect(() => {
    if (!userId) return undefined;
    const confirmedUserId: string = userId;
    let cancelled = false;
    let running = false;
    let again = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const pruneTimers: ReturnType<typeof setTimeout>[] = [];
    // Read live, before every send: a sibling tab's sign-in can swap the session.
    const currentUser = () => {
      const live = queryClient.getQueryData<{ id: number | string }>(['current-user']);
      return live ? String(live.id) : null;
    };

    async function run() {
      if (cancelled || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
      // A request during a drain (a write queued mid-drain is not in its snapshot)
      // runs one more drain when this one ends.
      if (running) {
        again = true;
        return;
      }
      running = true;
      clearTimeout(retryTimer);
      let result;
      try {
        result = await drainOutbox(confirmedUserId, undefined, undefined, currentUser);
      } finally {
        running = false;
      }
      if (cancelled) return;
      if (result.synced > 0) {
        invalidateTime(queryClient);
        pruneTimers.push(
          setTimeout(() => void pruneSynced().catch(() => undefined), SYNCED_DISPLAY_MS),
        );
      }
      for (const task of result.deletedElsewhere) {
        toast.info(`${task}: You deleted this entry on another device.`);
      }
      if (again) {
        again = false;
        void run();
      } else if (result.retry) {
        retryTimer = setTimeout(() => void run(), retryDelayMs(result.attempts));
      }
    }

    void discardForeignWeeks(confirmedUserId);
    // A storage failure here must not skip the first drain or go unhandled. The
    // drain removes foreign entries itself before sending anything, so running it
    // without this cleanup is safe, and it backs off on storage errors.
    void discardForeignEntries(confirmedUserId)
      .then(() => pruneSynced())
      .catch(() => undefined)
      .then(run);
    const onRequest = () => void run();
    window.addEventListener('online', onRequest);
    window.addEventListener(OUTBOX_DRAIN_REQUESTED_EVENT, onRequest);
    return () => {
      cancelled = true;
      window.removeEventListener('online', onRequest);
      window.removeEventListener(OUTBOX_DRAIN_REQUESTED_EVENT, onRequest);
      clearTimeout(retryTimer);
      pruneTimers.forEach(clearTimeout);
    };
  }, [userId, queryClient]);

  return null;
}
