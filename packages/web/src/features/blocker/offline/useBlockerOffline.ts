/**
 * Offline blocker orchestration (ADR-0247): optimistic offline enqueue and the
 * mount-independent reconnect flush with server field-merge conflict handling.
 *
 * This is the glue between the durable queue (`blockerQueue.ts`), the reactive
 * mirror (`blockerOutboxStore.ts`), and the task TanStack Query cache. Unlike the
 * board's `useBoardOffline` (mounted only by `BoardView`), the flush is owned by
 * `useBlockerOffline`, mounted once in `AppShell` — so a queued blocker syncs on
 * reconnect even if the user never reopens the blocker drawer or the board.
 */
import { useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { authForSend, isTransientSendFailure, noteSendUnauthorized } from '@/lib/pwa/outboxReplay';
import { resolveOutboxUserId } from '@/lib/pwa/outbox';
import { toast } from '@/components/Toast/toast';
import { handleSyncConflict } from '@/api/conflict';
import type { Task } from '@/types';
import { useBlockerOutboxStore } from './blockerOutboxStore';
import {
  buildBlockerPatchBody,
  collapseLatestPerTask,
  optimisticBlockerPatch,
  type BlockerVars,
} from './blockerQueue';

const tasksKey = (projectId: string) => ['tasks', projectId] as const;

/**
 * Queue a blocker write made while offline: apply the optimistic patch to the
 * cached task list (so the flag/unblock shows immediately) and persist the op to
 * the durable queue (so it survives a reload and flushes on reconnect).
 *
 * The task's current `serverVersion` is snapshotted as the op's base so the
 * flush can opt into ADR-0217 field-level merge; `wasFlagged` records whether an
 * age already exists so the UI can render "queued" for a fresh flag.
 */
export function queueOfflineBlocker(client: QueryClient, vars: BlockerVars): void {
  const key = tasksKey(vars.projectId);
  const tasks = client.getQueryData<Task[]>(key);
  const current = tasks?.find((t) => t.id === vars.taskId);
  const wasFlagged = current?.blockedAgeSeconds != null;
  const patch = optimisticBlockerPatch(vars, wasFlagged);
  client.setQueryData<Task[]>(key, (old) =>
    old ? old.map((t) => (t.id === vars.taskId ? { ...t, ...patch } : t)) : old,
  );
  const op = {
    ...vars,
    baseServerVersion: current?.serverVersion ?? null,
    wasFlagged,
    queuedAt: Date.now(),
  };
  // Stamp the owner so the flush never sends this as a different signed-in user.
  // Synchronous when the shell has confirmed one (the reactive mirror updates in
  // the same tick); a cold offline launch falls back to the snapshot's owner.
  const confirmed = liveUserId(client);
  if (confirmed) {
    void useBlockerOutboxStore.getState().enqueue({ ...op, userId: confirmed });
    return;
  }
  void resolveOutboxUserId(null)
    .catch(() => null)
    .then((userId) => useBlockerOutboxStore.getState().enqueue(userId ? { ...op, userId } : op));
}

function liveUserId(client: QueryClient): string | null {
  const user = client.getQueryData<{ id: number | string }>(['current-user']);
  return user ? String(user.id) : null;
}

/**
 * Replay every queued blocker write against the server, honoring last-write-wins
 * with server field-level merge (ADR-0217).
 *
 * Each op replays the identical PATCH the online path uses, carrying its
 * `baseServerVersion` as `X-Base-Version`: the server merges a disjoint concurrent
 * edit and only 409s when the *blocker fields themselves* were changed under us.
 * On that conflict we yield to the server (drop the op, refetch, calm conflict
 * toast). A transient failure leaves the op queued for the next reconnect flush —
 * never a silent drop.
 */
export async function flushBlockerOutbox(client: QueryClient): Promise<void> {
  const store = useBlockerOutboxStore.getState();
  let ops = collapseLatestPerTask(Object.values(store.opsByTask)).sort(
    (a, b) => a.queuedAt - b.queuedAt,
  );
  if (ops.length === 0) return;

  // Only the confirmed live user's writes are sent. Another user's (a sibling tab
  // signed in as someone else) are deleted, never sent; with no live user nothing
  // is touched and the next reconnect tries again.
  const live = liveUserId(client);
  if (live === null) return;
  let unowned = 0;
  for (const op of ops) {
    if (op.userId !== live) {
      // A write with no owner stamp (queued before the field existed, or on a cold
      // offline launch) cannot be proven to be the live user's, so it is dropped,
      // never adopted — but the user is told rather than losing it silently.
      if (!op.userId) unowned += 1;
      await store.remove(op.taskId);
    }
  }
  if (unowned > 0) {
    toast.error(
      unowned === 1
        ? "1 offline blocker change couldn't be saved — please make it again."
        : `${unowned} offline blocker changes couldn't be saved — please make them again.`,
    );
  }
  ops = ops.filter((op) => op.userId === live);
  if (ops.length === 0) return;

  const affectedProjects = new Set<string>();
  for (const op of ops) {
    affectedProjects.add(op.projectId);
    try {
      const auth = await authForSend(live);
      const config =
        op.baseServerVersion != null
          ? { headers: { 'X-Base-Version': String(op.baseServerVersion) }, ...auth }
          : auth;
      await apiClient.patch(`/tasks/${op.taskId}/`, buildBlockerPatchBody(op), config);
      await store.remove(op.taskId);
      store.markSynced(op.taskId);
    } catch (err) {
      // Identity not confirmed, no response, 401/429/5xx: transient. Keep the op and
      // stop (like the board flush), so the identity call is not repeated per queued
      // op; the next reconnect confirms identity first.
      if (isTransientSendFailure(err)) {
        if (axios.isAxiosError(err) && err.response?.status === 401) noteSendUnauthorized();
        break;
      }
      // Overlapping blocker-field edit landed while we were offline: yield to the
      // server (ADR-0217/0247). Show the conflict toast + refetch, then drop the op.
      const wasConflict = handleSyncConflict(err, () => {
        void client.invalidateQueries({ queryKey: tasksKey(op.projectId) });
      });
      if (wasConflict) await store.remove(op.taskId);
      // Non-conflict (transient/offline) error: keep the op for the next flush.
    }
  }

  // Reconcile server-authoritative fields (real blocked_since/age, server_version).
  for (const projectId of affectedProjects) {
    void client.invalidateQueries({ queryKey: tasksKey(projectId) });
  }
}

/**
 * Wire the app into the blocker-offline subsystem: hydrate the durable queue into
 * the reactive mirror, flush any queued writes immediately if we mount online, and
 * flush again whenever the browser reconnects.
 *
 * Call once, from `AppShell` — it owns the global `online` wiring so a queued
 * blocker is not stranded when the originating drawer/board is unmounted.
 */
export function useBlockerOffline(): void {
  useEffect(() => {
    const isOnline = () => typeof navigator === 'undefined' || navigator.onLine;
    let hydrated = false;
    let flushedFor: string | null = null;
    // The flush needs a confirmed user, and on a fresh load `/auth/me/` is still in
    // flight when hydrate settles. So flush once hydrated AND once per newly
    // confirmed user, whichever comes last; otherwise the writes wait for an
    // `online` event that may never come.
    const flushIfReady = () => {
      const user = liveUserId(queryClient);
      if (!hydrated || !user || user === flushedFor || !isOnline()) return;
      flushedFor = user;
      void flushBlockerOutbox(queryClient);
    };
    void useBlockerOutboxStore
      .getState()
      .hydrate()
      .then(() => {
        hydrated = true;
        flushIfReady();
      });
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey as readonly unknown[];
      if (key[0] === 'current-user') flushIfReady();
    });
    const onOnline = () => void flushBlockerOutbox(queryClient);
    window.addEventListener('online', onOnline);
    return () => {
      unsubscribe();
      window.removeEventListener('online', onOnline);
    };
  }, []);
}
