import { useCallback, useEffect, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { toast } from '@/components/Toast/toast';
import { LINK_REFUSAL_TOAST_MS, linkRefusalMessage } from '@/hooks/restoreRefusal';
import { DEMO_REFUSAL_BOARD_NOTICE } from '@/lib/demoReadOnly';
import type { TaskStatus, Task } from '@/types';
import { queueOfflineCardStatus } from '@/features/board/offline/useBoardOffline';
import {
  optimisticStatusPatch,
  reparentRequest,
  type CardStatusVars,
} from '@/features/board/offline/cardStatusQueue';
import { captureDemoOverlayEntry } from '@/stores/demoOverlayStore';

/** The move a caller requests — `useUpdateTaskStatus().mutate(vars)`. */
type UpdateTaskStatusVars = CardStatusVars;

export interface UpdateTaskStatusOptions {
  /**
   * Called instead of the failure toast when the read-only demo refuses the move
   * (ADR-1198, #3967). The card is left in its dropped column by the preview overlay,
   * and the host renders {@link DEMO_REFUSAL_BOARD_NOTICE} on its own board-local
   * surface — `BoardDropNotice`, per web rule 183.
   *
   * An option on the hook rather than a field on each `mutate()` call: the board has one
   * notice surface and five or so move paths (cell drop, backlog demote, keyboard move,
   * compose, promote-by-drag), and threading a callback through every one of them would
   * put the same decision in five places for a single host to make once.
   */
  onDemoRefusal?: (message: string) => void;
}

export interface UpdateTaskStatusHandle {
  /** Move a card. When offline the write is queued to IndexedDB (ADR-0220); when
   *  online it PATCHes immediately, preserving the ADR-0205 SyncStatusBadge signal. */
  mutate: (vars: UpdateTaskStatusVars) => void;
  /** True while the online PATCH is in flight (unchanged online-path semantics). */
  isPending: boolean;
}

/**
 * PATCH /api/v1/tasks/{id}/ — update task status, after a
 * POST .../reparent/ when the move also changes phase (used by Kanban board
 * drag-and-drop and keyboard move).
 *
 * Connectivity-aware (ADR-0220) without changing its call sites: online it runs
 * the network mutation unchanged (so board moves stay server-authoritative and
 * remain visible to the shell SyncStatusBadge); offline it applies an optimistic
 * update and queues the move to a durable IndexedDB outbox that flushes on
 * reconnect. Only card-status moves diverge from ADR-0205's in-memory pause.
 */
export function useUpdateTaskStatus(options?: UpdateTaskStatusOptions): UpdateTaskStatusHandle {
  const queryClient = useQueryClient();
  // Read through a ref so the mutation's `onError` never closes over a stale callback,
  // and so an inline arrow at the call site does not re-create the mutation each render.
  const onDemoRefusalRef = useRef(options?.onDemoRefusal);
  useEffect(() => {
    onDemoRefusalRef.current = options?.onDemoRefusal;
  }, [options?.onDemoRefusal]);

  const netMutation = useMutation({
    mutationFn: async (vars: UpdateTaskStatusVars) => {
      const { projectId, taskId, status, parentId, sprintId, boardLane } = vars;
      // Phase first: it is the guarded half, so a refusal leaves the status alone too.
      if (parentId !== undefined) {
        const [reparentUrl, reparentBody] = reparentRequest(projectId, taskId, parentId);
        await (onDemoRefusalRef.current
          ? apiClient.post(reparentUrl, reparentBody, { demoRefusalHandled: true })
          : apiClient.post(reparentUrl, reparentBody));
      }
      const body: Record<string, unknown> = { status };
      // #429: sprintId is set when a card is dragged into a phase under a sprint
      // view, to assign it to that sprint. The backend flags sprint_pending for an
      // ACTIVE sprint (ADR-0102). Omitted for Project view. The write field is
      // `sprint`: the server drops a key it does not know and still answers 200.
      if (sprintId !== undefined) body['sprint'] = sprintId;
      // Named board lane (#2967) — sent only when the destination column has
      // lanes configured, so an unladen board's PATCH body is byte-identical to
      // what it has always been.
      if (boardLane !== undefined) body['board_lane'] = boardLane;
      // `demoRefusalHandled` (ADR-1197 D3): the board renders the read-only demo's
      // refusal on its own surface, so the interceptor's app-wide toast stands down.
      // Without it a refused move in the demo raises TWO notices for one gesture.
      // Client-only — axios carries it on the request config and never on the wire.
      //
      // Conditional on the host having a surface, as the Schedule commit popover is.
      // A caller that passed no `onDemoRefusal`
      // has nowhere to put the notice, so suppressing the global toast for it would
      // leave a refused move with NO affordance at all — the silent failure D3 exists
      // to prevent, not an improvement on it.
      //
      // Branched rather than passing `undefined` as a third argument so a host with no
      // demo surface issues the byte-identical call it always has — the same reasoning
      // as web rule 312, and what keeps the existing PATCH-shape assertions honest
      // instead of re-baselining them around a new trailing argument.
      const url = `/tasks/${taskId}/`;
      const res = onDemoRefusalRef.current
        ? await apiClient.patch<{ id: string; status: TaskStatus }>(url, body, {
            demoRefusalHandled: true,
          })
        : await apiClient.patch<{ id: string; status: TaskStatus }>(url, body);
      return res.data;
    },
    // Optimistically move the card in the ['tasks'] cache so the drop lands
    // instantly online, matching the offline queue's snappy behavior (#2037).
    // Without this the card sat in the source column for the full PATCH +
    // invalidate + refetch round-trip — a visible snap-back-then-jump on every
    // drag. Mirrors useUpdateTask's optimistic pattern (#965) and reuses the
    // exact patch shape the offline path applies (optimisticStatusPatch).
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: ['tasks', vars.projectId] });
      const snapshot = queryClient.getQueryData<Task[]>(['tasks', vars.projectId]);
      const patch = optimisticStatusPatch(vars);
      queryClient.setQueryData<Task[]>(['tasks', vars.projectId], (old) =>
        old ? old.map((t) => (t.id === vars.taskId ? { ...t, ...patch } : t)) : old,
      );
      return { snapshot };
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: ['tasks', variables.projectId],
      });
      // A phase move rewrites WBS paths across the subtree (#1867).
      if (variables.parentId !== undefined) {
        void queryClient.invalidateQueries({ queryKey: ['task-history', variables.projectId] });
      }
    },
    // Roll the optimistic patch back to the pre-move snapshot, then surface an
    // explicit toast so the user knows the move did not stick (issue 1631).
    onError: (err, variables, context) => {
      if (context?.snapshot) {
        queryClient.setQueryData(['tasks', variables.projectId], context.snapshot);
      }
      // The phase move may have landed before the status write failed: ask the server.
      if (variables.parentId !== undefined) {
        void queryClient.invalidateQueries({ queryKey: ['tasks', variables.projectId] });
      }
      // ADR-1198 (#3967): in the read-only demo the dropped card STAYS in the column
      // the visitor dropped it in, and the columns recount around it. The rollback
      // above is deliberately untouched — the overlay is an explicit layer above the
      // cache, which keeps the cache truthful about what the server actually holds.
      //
      // The red toast below is skipped rather than reworded: "Couldn't move the card —
      // try again." is false twice over here. The card DID move on screen, and the move
      // will be refused every time, so the instruction is the demo telling a visitor to
      // retry the impossible.
      if (captureDemoOverlayEntry(err, variables.taskId, { status: variables.status })) {
        onDemoRefusalRef.current?.(DEMO_REFUSAL_BOARD_NOTICE);
        return;
      }
      const refusal = linkRefusalMessage(err);
      if (refusal) toast.error(refusal, LINK_REFUSAL_TOAST_MS);
      else toast.error("Couldn't move the card — try again.");
    },
  });

  const mutate = useCallback(
    (vars: UpdateTaskStatusVars) => {
      // Read connectivity at call time (not render time) so a card dragged the
      // instant after going offline still queues rather than racing a dead request.
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        queueOfflineCardStatus(queryClient, vars);
        return;
      }
      netMutation.mutate(vars);
    },
    [queryClient, netMutation],
  );

  return { mutate, isPending: netMutation.isPending };
}
