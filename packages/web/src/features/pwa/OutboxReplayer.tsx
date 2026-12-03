/**
 * Drives the PWA outbox replay (ADR-1523 §6). Renders nothing.
 *
 * Drains on app start and on every `online` event, once the live session has
 * confirmed who is signed in (`/auth/me/`), because authority is never cached:
 * an entry is only ever sent as the user who queued it. After a transient
 * failure it retries with backoff; after entries sync it refreshes My Work and
 * the timesheet, and prunes the `synced` entries once their badge has shown.
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { invalidateMyWork } from '@/hooks/myWorkQueryKeys';
import { pruneSynced, refreshOutbox, SYNCED_DISPLAY_MS } from '@/lib/pwa/outbox';
import { drainOutbox, retryDelayMs } from '@/lib/pwa/outboxReplay';

export function OutboxReplayer() {
  const queryClient = useQueryClient();
  const { user } = useCurrentUser();
  const userId = user ? String(user.id) : null;

  // Show what a previous session left queued, even before anyone is confirmed.
  useEffect(() => {
    void refreshOutbox();
  }, []);

  useEffect(() => {
    if (!userId) return undefined;
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];

    async function run() {
      if (cancelled || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
      const result = await drainOutbox(userId as string);
      if (cancelled) return;
      if (result.synced > 0) {
        invalidateMyWork(queryClient);
        void queryClient.invalidateQueries({ queryKey: ['timesheet'] });
        timers.push(setTimeout(() => void pruneSynced(), SYNCED_DISPLAY_MS));
      }
      if (result.retry) timers.push(setTimeout(() => void run(), retryDelayMs(result.attempts)));
    }

    void pruneSynced().then(run);
    const onOnline = () => void run();
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
      timers.forEach(clearTimeout);
    };
  }, [userId, queryClient]);

  return null;
}
