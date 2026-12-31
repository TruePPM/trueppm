/**
 * Board offline orchestration (ADR-0220): optimistic offline enqueue, last-fetch
 * read snapshot, and the reconnect flush with server-version conflict handling.
 *
 * This is the glue between the durable queue (`cardStatusQueue.ts`), the reactive
 * mirror (`boardOutboxStore.ts`), and the board's TanStack Query cache. It is
 * scoped to card-status moves only; every other write keeps ADR-0205's in-memory
 * pause semantics.
 */
import axios from 'axios';
import { useEffect } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { authForSend, isTransientSendFailure, noteSendUnauthorized } from '@/lib/pwa/outboxReplay';
import { resolveOutboxUserId } from '@/lib/pwa/outbox';
import { toast } from '@/components/Toast/toast';
import { LINK_REFUSAL_TOAST_MS, linkRefusalMessage } from '@/hooks/restoreRefusal';
import type { Task, TaskLink } from '@/types';
import type { BoardColumnDef } from '@/hooks/useBoardConfig';
import { isSlimScheduleCache } from '@/hooks/useScheduleTasks';
import { useBoardOutboxStore } from './boardOutboxStore';
import {
  buildStatusPatchBody,
  collapseLatestPerTask,
  getBoardSnapshot,
  hasServerAdvanced,
  optimisticStatusPatch,
  reparentRequest,
  putBoardSnapshot,
  type CardStatusVars,
} from './cardStatusQueue';

const tasksKey = (projectId: string) => ['tasks', projectId] as const;
const depsKey = (projectId: string) => ['dependencies', projectId] as const;
const configKey = (projectId: string) => ['boardConfig', projectId] as const;

/**
 * Queue a card-status move made while offline: apply the optimistic patch to the
 * cached task list (so the card moves immediately) and persist the op to the
 * durable queue (so it survives a reload and flushes on reconnect).
 *
 * The task's current `serverVersion` is snapshotted as the op's base so the
 * reconnect flush can tell whether the server changed underneath us.
 */
export function queueOfflineCardStatus(queryClient: QueryClient, vars: CardStatusVars): void {
  const key = tasksKey(vars.projectId);
  const tasks = queryClient.getQueryData<Task[]>(key);
  const current = tasks?.find((t) => t.id === vars.taskId);
  const patch = optimisticStatusPatch(vars);
  queryClient.setQueryData<Task[]>(key, (old) =>
    old ? old.map((t) => (t.id === vars.taskId ? { ...t, ...patch } : t)) : old,
  );
  // Stamp the owner so the flush never sends this as a different signed-in user.
  // Synchronous when the shell has confirmed one (the reactive mirror updates in
  // the same tick); a cold offline launch falls back to the snapshot's owner.
  const confirmed = liveUserId(queryClient);
  // One queued row per task: a later move keeps the phase move and sprint that are still
  // waiting to be sent, but never another signed-in user's.
  const waiting = useBoardOutboxStore.getState().opsByTask[vars.taskId];
  const carry = waiting && (!confirmed || waiting.userId === confirmed) ? waiting : undefined;
  const op = {
    ...vars,
    ...(vars.parentId === undefined && carry?.parentId !== undefined
      ? { parentId: carry.parentId }
      : {}),
    ...(vars.sprintId === undefined && carry?.sprintId !== undefined
      ? { sprintId: carry.sprintId }
      : {}),
    baseServerVersion: current?.serverVersion ?? null,
    queuedAt: Date.now(),
  };
  if (confirmed) {
    void useBoardOutboxStore.getState().enqueue({ ...op, userId: confirmed });
    return;
  }
  void resolveOutboxUserId(null)
    .catch(() => null)
    .then((userId) => useBoardOutboxStore.getState().enqueue(userId ? { ...op, userId } : op));
}

function liveUserId(queryClient: QueryClient): string | null {
  const user = queryClient.getQueryData<{ id: number | string }>(['current-user']);
  return user ? String(user.id) : null;
}

/**
 * Replay every queued move for a project against the server, honoring
 * last-write-wins with a server-version conflict guard.
 *
 * We refetch the task list first so we hold the server's *current* version for
 * each task. A task whose server version advanced beyond the queued op's base was
 * edited by someone else while we were offline: we do not clobber it — the
 * refetch has already restored server truth (reverting our optimistic move) and
 * we surface a calm conflict toast. Non-conflicting ops replay the identical
 * requests the online path uses: the reparent, when the phase changed, then the
 * status PATCH.
 */
export async function flushBoardOutbox(queryClient: QueryClient, projectId: string): Promise<void> {
  const store = useBoardOutboxStore.getState();
  let ops = collapseLatestPerTask(
    Object.values(store.opsByTask).filter((o) => o.projectId === projectId),
  ).sort((a, b) => a.queuedAt - b.queuedAt);
  if (ops.length === 0) return;

  // Only the confirmed live user's moves are sent. Another user's (a sibling tab
  // signed in as someone else) are deleted, never sent; with no live user nothing
  // is touched and the next reconnect tries again.
  const live = liveUserId(queryClient);
  if (live === null) return;
  let unowned = 0;
  for (const op of ops) {
    if (op.userId !== live) {
      // A move with no owner stamp (queued before the field existed, or on a cold
      // offline launch) cannot be proven to be the live user's, so it is dropped,
      // never adopted — but the user is told rather than losing it silently.
      if (!op.userId) unowned += 1;
      await store.remove(op.taskId);
    }
  }
  if (unowned > 0) {
    toast.error(
      unowned === 1
        ? "1 offline card move couldn't be saved — please move the card again."
        : `${unowned} offline card moves couldn't be saved — please move those cards again.`,
    );
  }
  ops = ops.filter((op) => op.userId === live);
  if (ops.length === 0) return;

  // Learn the server's current state (and versions) before replaying.
  await queryClient.refetchQueries({ queryKey: tasksKey(projectId) });
  const serverTasks = queryClient.getQueryData<Task[]>(tasksKey(projectId));

  for (const op of ops) {
    const serverTask = serverTasks?.find((t) => t.id === op.taskId);
    const currentVersion = serverTask?.serverVersion ?? null;

    if (hasServerAdvanced(op.baseServerVersion, currentVersion)) {
      // Server changed under us while offline. Yield: the refetch already reverted
      // our optimistic move to server truth; tell the user honestly, don't retry.
      const name = serverTask?.name ?? 'A card';
      toast.info(
        `"${name}" changed on the server while you were offline — your move was reverted to the latest.`,
      );
      await store.remove(op.taskId);
      continue;
    }

    try {
      const auth = await authForSend(live);
      if (op.parentId !== undefined) {
        const [url, body] = reparentRequest(op.projectId, op.taskId, op.parentId);
        await apiClient.post(url, body, auth);
        // The move bumped this row's server version, so a retry of the status write
        // must not read that as someone else's edit, nor move the card again.
        await store.enqueue({ ...op, parentId: undefined, baseServerVersion: null });
      }
      await apiClient.patch(`/tasks/${op.taskId}/`, buildStatusPatchBody(op), auth);
      await store.remove(op.taskId);
    } catch (err) {
      // Identity not confirmed, no response, 401/429/5xx: transient. Keep the op
      // and stop; the next reconnect confirms identity first.
      if (isTransientSendFailure(err)) {
        if (axios.isAxiosError(err) && err.response?.status === 401) noteSendUnauthorized();
        break;
      }
      // Terminal replay failure: surface the same message the online path uses and
      // drop the op — the end-of-flush invalidation reconciles the card to server
      // truth rather than leaving a stuck pending badge.
      const refusal = linkRefusalMessage(err);
      if (refusal) toast.error(refusal, LINK_REFUSAL_TOAST_MS);
      else toast.error("Couldn't move the card — try again.");
      await store.remove(op.taskId);
    }
  }

  await queryClient.invalidateQueries({ queryKey: tasksKey(projectId) });
}

/**
 * Wire a board view into the offline subsystem: hydrate the queue, seed the board
 * from the last cached fetch when opened offline, persist fresh fetches for next
 * time, and flush queued moves whenever the browser reconnects.
 *
 * Call once per mounted board (it owns global `online` wiring for `projectId`).
 */
export function useBoardOffline(projectId: string | null | undefined): void {
  const queryClient = useQueryClient();
  const hydrate = useBoardOutboxStore((s) => s.hydrate);

  // Hydrate the durable queue into the reactive mirror once.
  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // Seed the board from the last successful fetch when we open it offline with an
  // empty cache (criterion 1). Bounded to the first-fetch-missing case so a live
  // cache is never overwritten with stale snapshot data.
  useEffect(() => {
    if (!projectId) return;
    if (typeof navigator !== 'undefined' && navigator.onLine) return;
    if (queryClient.getQueryData<Task[]>(tasksKey(projectId))) return;
    let cancelled = false;
    void getBoardSnapshot(projectId).then((snapshot) => {
      if (cancelled || !snapshot) return;
      if (queryClient.getQueryData<Task[]>(tasksKey(projectId))) return;
      queryClient.setQueryData<Task[]>(tasksKey(projectId), snapshot.tasks);
      queryClient.setQueryData<TaskLink[]>(depsKey(projectId), snapshot.dependencies);
      if (snapshot.boardConfig) {
        queryClient.setQueryData<BoardColumnDef[]>(configKey(projectId), snapshot.boardConfig);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [projectId, queryClient]);

  // Persist the board's current state on every successful fetch so it is available
  // for the next offline open. Subscribe to the query cache and snapshot when the
  // task list for this project has data.
  useEffect(() => {
    if (!projectId) return;
    const cache = queryClient.getQueryCache();
    const persist = () => {
      const tasks = queryClient.getQueryData<Task[]>(tasksKey(projectId));
      if (!tasks || tasks.length === 0) return;
      // The slim Schedule bootstrap (#3382) shares this cache key. Its rows omit 66
      // of the list's fields and are marked slim only in `useScheduleTasks`' module
      // state — a snapshot of them would be seeded back above as FULL rows on the
      // next offline open (no flag survives IndexedDB), and every board reader
      // would treat the omitted defaults as the stored values. Wait for the full
      // rows; if the hydration read fails there is no good snapshot to take.
      if (isSlimScheduleCache(projectId)) return;
      // An unanswered query is not an empty answer (#3214, the #3213 shape).
      // These three queries settle independently — `['tasks']`, `['dependencies']`
      // and `['boardConfig']` are separate fetches — and this callback fires on the
      // tasks one, so it routinely runs while the other two are still in flight.
      // A `?? []` / `?? null` here would launder "deps have not loaded yet" into
      // "this project has no dependencies", and `putBoardSnapshot` is a whole-record
      // `db.put` keyed on projectId, so that guess would overwrite the last good
      // snapshot. The seed effect above then feeds it straight back in as a hard
      // answer (`setQueryData(depsKey, snapshot.dependencies)`), and the next offline
      // open shows a board with every dependency edge silently missing.
      const dependencies = queryClient.getQueryData<TaskLink[]>(depsKey(projectId));
      if (!dependencies) return;
      const boardConfig = queryClient.getQueryData<BoardColumnDef[]>(configKey(projectId));
      if (!boardConfig) return;
      void putBoardSnapshot({ projectId, tasks, dependencies, boardConfig, savedAt: Date.now() });
    };
    persist();
    const unsubscribe = cache.subscribe((event) => {
      // Subscribe to all three keys, not just tasks. The guards above make the write
      // wait for the last of the three to settle, so a tasks-only subscription would
      // mean a deps or config answer landing after the final tasks event never
      // produces a snapshot at all — turning the guard into a silent disable of
      // offline seeding rather than a delay of it.
      const key = event.query.queryKey as readonly unknown[];
      if (key[1] !== projectId) return;
      if (key[0] === 'tasks' || key[0] === 'dependencies' || key[0] === 'boardConfig') persist();
    });
    return unsubscribe;
  }, [projectId, queryClient]);

  // Flush queued moves on reconnect.
  useEffect(() => {
    if (!projectId) return;
    const onOnline = () => {
      void flushBoardOutbox(queryClient, projectId);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [projectId, queryClient]);
}
