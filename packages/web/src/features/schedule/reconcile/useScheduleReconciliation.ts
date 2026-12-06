/**
 * Feeds server-authoritative task dates into the reconciliation store
 * (ADR-0784 §D3, issue #2725).
 *
 * This is the FULL-SNAPSHOT delivery path: the initial load, any explicit cache
 * invalidation, and `useScheduleTasks`' fallback poll (30 s while the
 * WebSocket is down, backing off to 120 s while it is `live`, #2848). The per-task delta path is the
 * `task_dates_updated` handler in `useProjectWebSocket`; both call the same
 * `reconcile()` reducer, so the two cannot drift.
 *
 * Because this path sees every task, it is also the one that prunes entries for
 * deleted tasks — the delta path observes a subset and must not.
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { useReconcileStore } from '@/stores/reconcileStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import type { Task } from '@/types';

import { reconcileKey, type ReconcileEntries, type ReconcileObservation } from './reconcileState';

/** How often an idle view re-checks for previews that timed out. */
const PRUNE_INTERVAL_MS = 15_000;

/**
 * How long a `resync_required` / sequence-gap mark waits for the re-read it
 * asked for (#4949). Past it, a snapshot that moves dates is not pinned on the
 * missed stretch: the socket is live again and deltas explain the moves.
 */
export const RELOAD_EXPECT_WINDOW_MS = 60_000;

type DateSnapshot = Map<string, { start: string | null; finish: string | null }>;

/**
 * Whether a full snapshot moved a date that nothing on the client explains
 * (#4949). A row whose key holds an open entry is explained (the planner's own
 * write, or a cascade the delta path already itemized); a row absent from either
 * snapshot is a create or a delete, not a move.
 */
export function snapshotMovedUnexplained(
  prev: DateSnapshot,
  next: DateSnapshot,
  entries: ReconcileEntries,
): boolean {
  for (const [id, now] of next) {
    const was = prev.get(id);
    if (!was) continue;
    if (was.start !== now.start && !entries[reconcileKey(id, 'start')]) return true;
    if (was.finish !== now.finish && !entries[reconcileKey(id, 'finish')]) return true;
  }
  return false;
}

/**
 * Whether the snapshot is the only way the client learned of its moves. While
 * the socket is `live` every CPM run arrives as a `task_dates_updated` delta, so
 * a live snapshot that differs is a race with a delta, not a missed run, unless
 * frames were lost and the caches dropped (`reloadExpectedAt`).
 */
function snapshotIsTheOnlyNews(reloadExpectedAt: number | null, nowMs: number): boolean {
  if (reloadExpectedAt !== null && nowMs - reloadExpectedAt < RELOAD_EXPECT_WINDOW_MS) return true;
  return useWsConnectionStore.getState().state !== 'live';
}

export function useScheduleReconciliation(projectId: string | null, tasks: Task[] | undefined) {
  const setProject = useReconcileStore((s) => s.setProject);
  const observe = useReconcileStore((s) => s.observe);
  const prune = useReconcileStore((s) => s.prune);
  const queryClient = useQueryClient();
  // The previous snapshot's dates. Keyed by project so the first read of another
  // project is never compared with this one's.
  const lastSnapshot = useRef<{ projectId: string | null; dates: DateSnapshot } | null>(null);

  useEffect(() => {
    setProject(projectId);
  }, [projectId, setProject]);

  useEffect(() => {
    if (!tasks) return;
    const dates: DateSnapshot = new Map(
      tasks.map((t) => [t.id, { start: t.start || null, finish: t.finish || null }]),
    );
    const prev = lastSnapshot.current?.projectId === projectId ? lastSnapshot.current.dates : null;
    lastSnapshot.current = { projectId, dates };
    // #4949: a re-read after `resync_required` or a sequence gap, or a poll while
    // the socket is not delivering events, can move dates with no `previous` to
    // itemize them. Record one unitemized statement rather than nothing, and never
    // per-task rows (ADR-0784 §D5). Skipped while the planner has a write in
    // flight: an optimistic patch moves dates in the cache, and not every task
    // mutation opens a preview for it, so a pending mutation or an open preview
    // means the move is theirs. The
    // data-date arming run (ADR-0752 §7) reaches a live client as a
    // `cpm_complete.dates_changed` refetch, which this does not record.
    const st = useReconcileStore.getState();
    if (
      prev &&
      snapshotIsTheOnlyNews(st.reloadExpectedAt, Date.now()) &&
      queryClient.isMutating() === 0 &&
      !Object.values(st.entries).some((e) => e.status === 'preview') &&
      snapshotMovedUnexplained(prev, dates, st.entries)
    ) {
      st.recordUnitemizedRun(null, 'reloaded');
    }
    if (prev) st.clearReloadExpected();

    const observations: ReconcileObservation[] = [];
    for (const t of tasks) {
      observations.push(
        { taskId: t.id, field: 'start', value: t.start || null },
        { taskId: t.id, field: 'finish', value: t.finish || null },
      );
    }
    observe(observations);
    prune(new Set(tasks.map((t) => t.id)));
  }, [projectId, tasks, observe, prune, queryClient]);

  // A preview that never reconciles (socket down AND poll never answered) would
  // otherwise stay italic forever — nothing re-renders the row to trigger a lazy
  // TTL check. One cheap timer per view covers it; `prune` is a no-op returning
  // the same reference when nothing expired, so this does not cause renders.
  useEffect(() => {
    const id = setInterval(() => prune(), PRUNE_INTERVAL_MS);
    return () => clearInterval(id);
  }, [prune]);
}

export { PREVIEW_TTL_MS } from './reconcileState';
