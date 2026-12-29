import { useCallback } from 'react';
import { toast } from '@/components/Toast/toast';
import type { TaskBulkResponse } from '@/hooks/useTaskMutations';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { describeWriteRefusal, OFFLINE_WRITE_REFUSAL } from '@/lib/writeRefusal';
import type { ApiSprint } from '@/types';
import { useTrailStore } from '../trail/trailStore';
import { useUnscheduledActs } from './unscheduledActs';
import { useUnscheduledWrites, type LinkAfter, type UnscheduledProvenance } from './useUnscheduled';

const REFUSAL_MS = 10_000;
/** Sent with every start, so setting a date that has arrived does not also start the task. */
const NOT_STARTED = 'NOT_STARTED';

const tasks = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`;

interface Outcome {
  done: number;
  message: string;
  inverse: Record<string, unknown>;
  refusals: { message: string }[];
}

const updates = (ids: string[], data: Record<string, unknown>) => ({
  operations: ids.map((id) => ({ op: 'update', id, data })),
});

/** Says so and returns true when offline; an act checks this before it sends anything. */
function refusedOffline(): boolean {
  if (navigator.onLine) return false;
  toast.error(OFFLINE_WRITE_REFUSAL.message, REFUSAL_MS);
  return true;
}

const appliedIds = (res: TaskBulkResponse) =>
  res.applied.flatMap((entry) => (entry.id ? [entry.id] : []));

/**
 * The trays' four bulk acts. Each is one request, one toast with one Undo, and one entry
 * in the session trail that undoes the same thing.
 */
export function useUnscheduledActions(projectId: string | null) {
  const { accept, bulk, isPending } = useUnscheduledWrites(projectId);

  /** Runs one act; resolves true when anything was written. */
  const run = useCallback(
    async (act: Promise<Outcome>): Promise<boolean> => {
      let outcome: Outcome;
      try {
        outcome = await act;
      } catch (error) {
        toast.error(
          describeWriteRefusal(error, 'Nothing was changed.')?.message ?? 'Nothing was changed.',
          REFUSAL_MS,
        );
        return false;
      }
      const { done, message, inverse, refusals } = outcome;
      if (done > 0 && projectId) {
        const trail = useTrailStore.getState();
        let entryId: number | null = null;
        let toastId = '';
        const offerUndo = () => {
          const { acts } = useUnscheduledActs.getState();
          if (!acts.some((a) => a.handle === handle && !a.running)) return;
          toast.dismiss(toastId);
          toastId = toast.action(
            message,
            { label: 'Undo', onClick: () => useUnscheduledActs.getState().take(handle)?.() },
            { variant: 'success', trailBacked: true },
          );
        };
        const handle = useUnscheduledActs.getState().remember(() => {
          if (refusedOffline()) {
            useUnscheduledActs.getState().settle(handle, false);
            // Pressing the toast's Undo closes it, and a phone has no session trail or
            // ⌘Z to reach the act again, so the Undo comes back with the connection.
            window.addEventListener('online', offerUndo, { once: true });
            return;
          }
          // Undone from the trail or ⌘Z, the toast's Undo would do nothing.
          toast.dismiss(toastId);
          const { settle } = useUnscheduledActs.getState();
          bulk(inverse).then(
            (res) => {
              const kept = res.rejected[0] ?? res.dependencies.rejected[0];
              settle(handle, !kept);
              if (kept) {
                toast.error(`Not all of it could be undone. ${String(kept.message)}`, REFUSAL_MS);
                return;
              }
              if (entryId !== null) trail.markUndone(entryId);
              toast.success('Undone.');
            },
            (error: unknown) => {
              settle(handle, false);
              toast.error(
                `Couldn’t undo that. ${describeWriteRefusal(error, '')?.message ?? ''}`.trim(),
                REFUSAL_MS,
              );
            },
          );
        });
        entryId = trail.record(projectId, message, handle);
        offerUndo();
      }
      if (refusals.length > 0) {
        toast.error(`${tasks(refusals.length)} not changed. ${refusals[0].message}`, REFUSAL_MS);
      }
      return done > 0;
    },
    [bulk, projectId],
  );

  const acceptDates = useCallback(
    (taskIds: string[], provenance: UnscheduledProvenance) =>
      refusedOffline()
        ? Promise.resolve(false)
        : run(
            accept({ taskIds, provenance }).then((res) => {
              const ids = res.accepted.map((a) => a.id);
              return {
                done: ids.length,
                message: `Accepted the engine’s dates for ${tasks(ids.length)}.`,
                // No status: progress recorded since the act must survive its undo.
                inverse: updates(ids, { planned_start: null }),
                refusals: res.rejected,
              };
            }),
          ),
    [accept, run],
  );

  const setStart = useCallback(
    (taskIds: string[], date: string) =>
      refusedOffline()
        ? Promise.resolve(false)
        : run(
            bulk(updates(taskIds, { planned_start: date, status: NOT_STARTED })).then((res) => {
              const ids = appliedIds(res);
              return {
                done: ids.length,
                message: `${tasks(ids.length)} set to start ${fmtUtcShort(date)}.`,
                // No status: progress recorded since the act must survive its undo.
                inverse: updates(ids, { planned_start: null }),
                refusals: res.rejected,
              };
            }),
          ),
    [bulk, run],
  );

  const assignSprint = useCallback(
    (taskIds: string[], sprint: ApiSprint) =>
      refusedOffline()
        ? Promise.resolve(false)
        : run(
            bulk(updates(taskIds, { sprint: sprint.id })).then((res) => {
              const ids = appliedIds(res);
              return {
                done: ids.length,
                message:
                  sprint.state === 'ACTIVE'
                    ? `${tasks(ids.length)} proposed for ${sprint.name}, waiting to be accepted.`
                    : `${tasks(ids.length)} assigned to ${sprint.name}.`,
                inverse: updates(ids, { sprint: null }),
                refusals: res.rejected,
              };
            }),
          ),
    [bulk, run],
  );

  const linkAfter = useCallback(
    (link: LinkAfter, predecessorName: string) =>
      refusedOffline()
        ? Promise.resolve(false)
        : run(
            bulk({
              dependencies: {
                created: link.successorIds.map((successor) => ({
                  predecessor: link.predecessorId,
                  successor,
                  dep_type: link.type,
                  lag: link.lag,
                })),
              },
            }).then((res) => {
              const ids = res.dependencies.applied.map((d) => String(d.id));
              return {
                done: ids.length,
                message: `Linked ${tasks(ids.length)} after ${predecessorName}.`,
                inverse: { dependencies: { deleted: ids } },
                refusals: res.dependencies.rejected.map((r) => ({ message: String(r.message) })),
              };
            }),
          ),
    [bulk, run],
  );

  return { acceptDates, setStart, assignSprint, linkAfter, isPending };
}

export type UnscheduledActions = ReturnType<typeof useUnscheduledActions>;
