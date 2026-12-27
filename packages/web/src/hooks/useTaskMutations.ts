import { useEffect, useRef } from 'react';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import {
  onlineManager,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import axios from 'axios';
import {
  isFieldWritePayload,
  sendFieldWrite,
  settleFieldWrite,
  type FieldWriteRef,
} from '@/lib/fieldWrites';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import {
  asCommitmentSlip,
  commitmentSlipMessage,
  handleSyncConflict,
  isSlipReasonRequired,
  isSyncConflict,
} from '@/api/conflict';
import { requestSlipReason } from '@/stores/slipReasonPromptStore';
import { toast } from '@/components/Toast';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import {
  extractRejectReason,
  recordSchedulePreview,
  rejectSchedulePreview,
  scheduleDatesFromUpdatePayload,
  withdrawSchedulePreview,
} from '@/features/schedule/reconcile/fromMutation';
import { captureDemoOverlayEntry, type DemoOverlayEntry } from '@/stores/demoOverlayStore';
import { mapWithConcurrency } from '@/utils/mapWithConcurrency';
import type { Task, TaskType, GovernanceClass, DeliveryMode } from '@/types';

// ---------------------------------------------------------------------------
// Shared API shape — returned by POST /tasks/ and PATCH /tasks/{id}/
// ---------------------------------------------------------------------------

interface ApiTaskResponse {
  id: string;
  name: string;
  project: string;
  wbs_path: string | null;
  duration: number;
  status: string;
  percent_complete: number;
  /** Row version after this write; the base for the next edit of the same field. */
  server_version?: number;
}

// ---------------------------------------------------------------------------
// useCreateTask — POST /api/v1/tasks/
// ---------------------------------------------------------------------------

export interface CreateTaskPayload {
  name: string;
  duration: number;
  /** UUID of the parent task. Omit or pass null to create at root level. */
  parent_id?: string | null;
  /** Initial board status. Defaults to NOT_STARTED if omitted. */
  status?: string;
  /** SNET planned start date (ISO `YYYY-MM-DD`). Optional. */
  planned_start?: string | null;
  /** Long-form description / notes. Stored as Task.notes. */
  notes?: string;
  /** Sprint UUID — null leaves the task unassigned. Only writable when
   *  the project has agile features enabled (ADR-0037). */
  sprint?: string | null;
  /** Original commitment estimate in story points. Available on every
   *  methodology (ADR-0418, #1961) — decoupled from agile_features. */
  story_points?: number | null;
  /** Mark the task as a milestone (server requires duration=0 alongside). */
  is_milestone?: boolean;
  /** Mark the task as a subtask of `parent_id` (ADR-0060 #308). Depth is limited to 1. */
  is_subtask?: boolean;
  /** Work-item type (ADR-0105). Defaults server-side to 'task' when omitted. */
  type?: TaskType;
  /** Governance overlay (ADR-0036/#407). Defaults server-side to 'flow'. */
  governance_class?: GovernanceClass;
  /** Execution / rollup mode (ADR-0036/#407). Defaults server-side to 'waterfall'. */
  delivery_mode?: DeliveryMode;
  /**
   * Named lane within the destination column (#2967). Validated server-side against
   * the project's `BoardColumnConfig` for the status this create lands in — an
   * unknown key is rejected at the write boundary rather than becoming an orphan
   * lane. Omit on a board that configures no lanes.
   */
  board_lane?: string;
  /** Three-point (PERT) estimate in working days (#2918). All-or-none, and the
   *  server enforces optimistic ≤ most_likely ≤ pessimistic — send all three or none. */
  optimistic_duration?: number | null;
  most_likely_duration?: number | null;
  pessimistic_duration?: number | null;
}

/** POST /api/v1/tasks/ — create a new task in the given project. */
export function useCreateTask(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: CreateTaskPayload) => {
      const res = await apiClient.post<ApiTaskResponse>('/tasks/', {
        project: projectId,
        name: payload.name,
        duration: payload.duration,
        ...(payload.parent_id != null ? { parent_id: payload.parent_id } : {}),
        ...(payload.status != null ? { status: payload.status } : {}),
        // Forwarded only when set, like every optional above — an unladen board must
        // POST exactly the body it always has. Declaring the field on the payload type
        // without adding it here would have been a field that type-checks, reads as
        // wired, and is dropped before the request (#2952).
        ...(payload.board_lane ? { board_lane: payload.board_lane } : {}),
        ...(payload.planned_start !== undefined ? { planned_start: payload.planned_start } : {}),
        ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
        ...(payload.sprint !== undefined ? { sprint: payload.sprint } : {}),
        ...(payload.story_points !== undefined ? { story_points: payload.story_points } : {}),
        ...(payload.is_milestone ? { is_milestone: true } : {}),
        ...(payload.is_subtask ? { is_subtask: true } : {}),
        ...(payload.type !== undefined ? { type: payload.type } : {}),
        ...(payload.governance_class !== undefined
          ? { governance_class: payload.governance_class }
          : {}),
        ...(payload.delivery_mode !== undefined ? { delivery_mode: payload.delivery_mode } : {}),
        ...(payload.optimistic_duration != null &&
        payload.most_likely_duration != null &&
        payload.pessimistic_duration != null
          ? {
              optimistic_duration: payload.optimistic_duration,
              most_likely_duration: payload.most_likely_duration,
              pessimistic_duration: payload.pessimistic_duration,
            }
          : {}),
      });
      return res.data;
    },
    onSuccess: () => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      // Prefix invalidation (#1867): the new task's id isn't in the variables
      // shape, so refresh all task-history queries in the project.
      void queryClient.invalidateQueries({ queryKey: ['task-history', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// useUpdateTask — PATCH /api/v1/tasks/{id}/
// ---------------------------------------------------------------------------

export interface UpdateTaskPayload {
  id: string;
  projectId: string;
  /** Required when an accept-authority caller slips committed work (ADR-1485 D1). */
  slip_reason?: string;
  name?: string;
  duration?: number;
  percent_complete?: number;
  planned_start?: string | null;
  /** Soft deadline (#690), `YYYY-MM-DD` or null to clear. Annotation only — the
   *  server does not recompute the schedule for a deadline-only write. */
  deadline?: string | null;
  status?: string;
  actual_start?: string | null;
  actual_finish?: string | null;
  /** Long-form description / notes. Stored as Task.notes. */
  notes?: string;
  /** Sprint UUID — null removes the task from any sprint. */
  sprint?: string | null;
  /** Original commitment estimate in story points. */
  story_points?: number | null;
  /** Live remaining-effort for burndown (issue #366). Auto-zeroed on COMPLETE by the API. */
  remaining_points?: number | null;
  /** Three-point (PERT) estimate columns in working days (#1985). Batched behind
   *  the drawer Save bar; the server enforces optimistic ≤ most_likely ≤
   *  pessimistic when the triple is complete (#1982). */
  optimistic_duration?: number | null;
  most_likely_duration?: number | null;
  pessimistic_duration?: number | null;
  /** Work-item type (ADR-0105). Changing to/from 'epic' is structural — the
   *  server gates it (PO/Admin) and 400s otherwise; surfaced as a submit error. */
  type?: TaskType;
  /** Governance overlay (ADR-0036/#407). */
  governance_class?: GovernanceClass;
  /** Execution / rollup mode (ADR-0036/#407). */
  delivery_mode?: DeliveryMode;
  /**
   * Make the row a milestone, or turn it back into work (#3256).
   *
   * This is the ONLY payload that produces a milestone. The serializer's coupling
   * is one-directional (`_reconcile_milestone_signals`): `is_milestone: true` sets
   * `delivery_mode` and zeroes `duration`, but a bare `duration: 0` sets **neither**
   * flag — it lands a zero-duration *work* row that every milestone behaviour
   * (the diamond glyph, the start-only date treatment, `outlineDrag`'s gate
   * refusals, Board, CPM, sprint rollup) reads as work with no duration.
   *
   * Send `duration` alongside `is_milestone: false` to restore an estimate on the
   * way back; do not send it with `is_milestone: true` — the server zeroes it, and
   * a conflicting pair is the caller asserting something it does not control.
   */
  is_milestone?: boolean;
  /** Human blocker flag (ADR-0124). `blocked_reason` is the flag of
   *  record — non-empty flags the task, '' unflags it (the server then clears
   *  blocker_type / blocking_task / blocked_since). `blocking_task` is a soft
   *  "waiting on" link (NOT a CPM edge); null clears it. */
  blocked_reason?: string;
  blocker_type?: string;
  blocking_task?: string | null;
  /**
   * Inline owner assignments authored with the task (ADR-0774, #2718). Write-only —
   * the read projection is `Task.assignees`, mapped from the API's `assignments`.
   *
   * `units` is a FRACTION of full capacity (`0.5` = 50%), matching `TaskResource.units`.
   * The `@ana:50` token's percent form is converted exactly once, in
   * `ownerTokensToApiPayload`; a second conversion anywhere in the client is a bug.
   *
   * Upsert, not replace-set: owners not listed are left alone, so a one-token edit
   * cannot silently delete a co-assignee. Removal goes through `useRemoveAssignment`.
   *
   * This exists because writing `Task.assignee` instead — the obvious implementation —
   * contributes ZERO to every capacity, utilization, heat-map and sprint-capacity
   * number, silently and permanently.
   */
  owners?: { resource: string; units: number }[];
  /**
   * The `serverVersion` this edit was based on (ADR-0217, issue 322). When provided,
   * the server does field-level merge: a disjoint concurrent edit merges (200),
   * an overlapping one returns 409 and surfaces the "Someone else changed this"
   * toast. Omit for legacy last-writer-wins.
   */
  baseVersion?: number;
  /**
   * Suppress the default "Someone else changed this" conflict toast (#2036).
   * A caller that renders its own inline conflict UI — e.g. TaskFormModal's
   * banner that keeps the modal open and preserves the user's edits — sets this
   * so the toast doesn't stack on top of the banner. Rollback still runs.
   * Never sent to the API.
   */
  suppressConflictToast?: boolean;
  /**
   * Set by `sendFieldWrite`: this PATCH is one field's commit, and its outcome is
   * reported against that field. Never sent to the API.
   */
  fieldWrite?: FieldWriteRef;
  /** Unit the duration is authored/displayed in — presentation only (#2975). */
  duration_unit?: 'days' | 'hours';
}

/**
 * Map the snake_case PATCH payload to the camelCase {@link Task} cache shape for
 * the optimistic update. Only the fields a user edits directly in the drawer /
 * board are mapped — server-derived fields (CPM dates, float, criticality) are
 * reconciled by the success invalidation. Returns only the keys present on the
 * payload so untouched fields are never clobbered.
 */
function optimisticTaskPatch(vars: UpdateTaskPayload): Partial<Task> {
  // Order matters: the milestone branch in the second half overrides the
  // `duration` the first half may have applied.
  return { ...optimisticCorePatch(vars), ...optimisticClassificationPatch(vars) };
}

function optimisticCorePatch(vars: UpdateTaskPayload): Partial<Task> {
  const patch: Partial<Task> = {};
  if (vars.name !== undefined) patch.name = vars.name;
  if (vars.notes !== undefined) patch.notes = vars.notes;
  if (vars.percent_complete !== undefined) patch.progress = vars.percent_complete;
  if (vars.status !== undefined) patch.status = vars.status as Task['status'];
  if (vars.duration !== undefined) {
    patch.duration = vars.duration;
    patch.durationIsPlaceholder = false;
  }
  if (vars.deadline !== undefined) patch.deadline = vars.deadline;
  if (vars.planned_start !== undefined) {
    patch.plannedStart = vars.planned_start;
    // #4079: a milestone given a new SNET is held by it — the start of its day —
    // until the recompute says otherwise (see `resolveMilestoneAtDayEnd`).
    patch.milestoneAtDayEnd = false;
  }
  // The server's working-time baseline variance was measured from the finish this
  // write is about to move; drop it so the chip does not assert the old number.
  // This hook's onSuccess re-fetches, which brings the new value back (#4203).
  if (vars.planned_start !== undefined || vars.duration !== undefined) {
    patch.baselineFinishVarianceDays = undefined;
  }
  if (vars.story_points !== undefined) patch.storyPoints = vars.story_points;
  if (vars.remaining_points !== undefined) patch.remainingPoints = vars.remaining_points;
  if (vars.sprint !== undefined) patch.sprintId = vars.sprint;
  return patch;
}

function optimisticClassificationPatch(vars: UpdateTaskPayload): Partial<Task> {
  const patch: Partial<Task> = {};
  if (vars.type !== undefined) patch.taskType = vars.type;
  if (vars.governance_class !== undefined) patch.governanceClass = vars.governance_class;
  if (vars.delivery_mode !== undefined) patch.deliveryMode = vars.delivery_mode;
  if (vars.is_milestone !== undefined) {
    patch.isMilestone = vars.is_milestone;
    // The server zeroes duration as part of becoming a milestone, so mirror that
    // here or the optimistic row renders a diamond still claiming N days until the
    // refetch lands. On the way back the caller supplies the restored duration
    // itself, and the `vars.duration` branch in the core patch has already applied it.
    if (vars.is_milestone) patch.duration = 0;
    // Milestone-ness decides which edge of the day the finish sits on (#4203).
    patch.baselineFinishVarianceDays = undefined;
  }
  // Human blocker flag (ADR-0124). blocked_since / blocked_by / age are
  // server-stamped on the flag transition, so they are NOT optimistically set —
  // the post-mutation refetch fills them. We only reflect what the user typed.
  if (vars.blocked_reason !== undefined) patch.blockedReason = vars.blocked_reason;
  if (vars.blocker_type !== undefined) patch.blockerType = vars.blocker_type;
  if (vars.blocking_task !== undefined) patch.blockingTask = vars.blocking_task;
  return patch;
}

/**
 * PATCH /api/v1/tasks/{id}/ — update task fields.
 *
 * Applies an optimistic cache update in `onMutate` so an edited field (progress,
 * status, name, description…) reflects instantly without waiting on the network
 * round-trip — eliminating the brief revert-to-old-value flicker on a slider
 * release or status change (#965). `onSuccess` still invalidates the task cache
 * so server-authoritative fields (CPM dates after a schedule-affecting edit,
 * status side-effects, `server_version`) reconcile; `onError` rolls the
 * optimistic patch back.
 */
export function useUpdateTask() {
  const queryClient = useQueryClient();
  // Retry for a refused date edit (ADR-0784) — `mutate` is stable in v5.
  const mutateRef = useRef<((p: UpdateTaskPayload) => void) | null>(null);

  const mutation = useMutation({
    // The connection dropped mid-request, so the server refused nothing: wait for the
    // network and send the same attempt again. Anything the server answered is final.
    retry: (_count, error) =>
      axios.isAxiosError(error) && error.response === undefined && !onlineManager.isOnline(),
    mutationFn: async ({
      id,
      projectId: _projectId,
      baseVersion,
      suppressConflictToast: _suppressConflictToast,
      fieldWrite,
      ...data
    }: UpdateTaskPayload) => {
      // Opt into field-level merge (ADR-0217) by declaring the version this edit was
      // based on; the server merges a disjoint concurrent edit or 409s an overlap.
      // Only pass a config arg when opting in, so the default LWW call shape is unchanged.
      const headers: Record<string, string> = {};
      if (baseVersion !== undefined) headers['X-Base-Version'] = String(baseVersion);
      if (fieldWrite?.idempotencyKey) headers['Idempotency-Key'] = fieldWrite.idempotencyKey;
      const res =
        Object.keys(headers).length > 0
          ? await apiClient.patch<ApiTaskResponse>(`/tasks/${id}/`, data, { headers })
          : await apiClient.patch<ApiTaskResponse>(`/tasks/${id}/`, data);
      return res.data;
    },
    onMutate: async (variables) => {
      const { id, projectId } = variables;
      // Cancel in-flight fetches so a late response can't clobber the optimistic data.
      await queryClient.cancelQueries({ queryKey: ['tasks', projectId] });
      const snapshot = queryClient.getQueryData<Task[]>(['tasks', projectId]);
      const patch = optimisticTaskPatch(variables);
      queryClient.setQueryData<Task[]>(['tasks', projectId], (old) =>
        old ? old.map((t) => (t.id === id ? { ...t, ...patch } : t)) : old,
      );
      // ADR-0784: the milestone date popover and build-mode date edits write
      // through here, not through useRescheduleTask. Register from the AUTHORED
      // planned_start — `patch` carries `plannedStart` (the SNET constraint) and
      // never `start`, the value the row renders.
      recordSchedulePreview(snapshot, id, scheduleDatesFromUpdatePayload(variables));
      return { snapshot };
    },
    onError: (err, variables, context) => {
      if (context?.snapshot) {
        if (variables.fieldWrite) {
          // Fields commit one by one, so several PATCHes overlap. Put back only what this
          // one changed: restoring the whole snapshot would undo its neighbors.
          const before = context.snapshot.find((t) => t.id === variables.id);
          const undo = Object.fromEntries(
            Object.keys(optimisticTaskPatch(variables)).map((k) => [k, before?.[k as keyof Task]]),
          );
          queryClient.setQueryData<Task[]>(['tasks', variables.projectId], (old) =>
            old?.map((t) => (t.id === variables.id ? { ...t, ...undo } : t)),
          );
        } else {
          queryClient.setQueryData(['tasks', variables.projectId], context.snapshot);
        }
      }
      // ADR-1197 D4 — same branch as `useRescheduleTask`: the milestone date popover
      // and build-mode date edits write through HERE, so a demo visitor who moves a
      // milestone must see it hold too. Non-date edits fall through to the ordinary
      // path and get the global toast (the named asymmetry on `captureDemoOverlay`).
      if (captureDemoOverlay(err, variables.id, scheduleDatesFromUpdatePayload(variables))) {
        settleFieldWrite(variables, { kind: 'released' });
        return;
      }
      // ADR-1485 D1: the caller may apply this slip but owes a reason. The rollback
      // above already restored the dates, so Cancel leaves them unchanged. Both slip
      // branches run BEFORE the rejection strip (as in `useRescheduleTask`): neither
      // is a refusal, and the strip's Retry would file a second pending row.
      if (isSlipReasonRequired(err)) {
        settleFieldWrite(variables, { kind: 'released' });
        void requestSlipReason().then((reason) => {
          if (!reason) return;
          const again = { ...variables, slip_reason: reason };
          if (isFieldWritePayload(again)) sendFieldWrite((p) => mutateRef.current?.(p), again);
          else mutateRef.current?.(again);
        });
        return;
      }
      // ADR-1485 D1: the server deferred a commitment slip (a PENDING scope change),
      // so the edit is waiting on an Admin+ decision. Say so; never the error toast.
      const slip = asCommitmentSlip(err);
      if (slip) {
        settleFieldWrite(variables, { kind: 'released' });
        toast.info(commitmentSlipMessage(slip));
        return;
      }
      if (variables.fieldWrite) {
        // The cell shows this refusal, so withdraw the date preview rather than have the
        // reconcile strip report the same one with a second Retry.
        withdrawSchedulePreview(variables.id, scheduleDatesFromUpdatePayload(variables));
        settleFieldWrite(variables, {
          kind: 'refused',
          error: err,
          mutate: (payload) => mutateRef.current?.(payload),
        });
        // The field itself shows the conflict. Refetch so that Revert lands on the value
        // that won, not on the one this client last saw.
        if (isSyncConflict(err)) {
          void queryClient.invalidateQueries({ queryKey: ['tasks', variables.projectId] });
        }
        return;
      }
      // ADR-0784: surface the refusal instead of reverting the row in silence.
      rejectSchedulePreview(
        variables.id,
        scheduleDatesFromUpdatePayload(variables),
        extractRejectReason(err),
        () => mutateRef.current?.(variables),
      );
      // A caller with its own inline conflict UI (TaskFormModal's banner, #2036)
      // opts out of the toast so the two don't stack; rollback above still runs.
      if (variables.suppressConflictToast && isSyncConflict(err)) return;
      // On an overlapping concurrent edit (409), surface the conflict toast with a
      // Reload action that refetches the server's current state (ADR-0217, issue 322).
      handleSyncConflict(err, () => {
        void queryClient.invalidateQueries({ queryKey: ['tasks', variables.projectId] });
      });
    },
    onSuccess: (data, variables) => {
      settleFieldWrite(variables, { kind: 'saved', serverVersion: data?.server_version });
      void queryClient.invalidateQueries({ queryKey: ['tasks', variables.projectId] });
      // The cached sprint list carries task aggregates (wip_count, completed_*)
      // that a status/sprint change moves. Burndown stays snapshot-driven.
      void queryClient.invalidateQueries({ queryKey: ['sprints', variables.projectId] });
      // Refresh the drawer Activity feed so the edit appears immediately (#1867).
      void queryClient.invalidateQueries({
        queryKey: ['task-history', variables.projectId, variables.id],
      });
    },
  });

  useEffect(() => {
    mutateRef.current = mutation.mutate;
  }, [mutation.mutate]);

  return mutation;
}

// ---------------------------------------------------------------------------
// useRescheduleTask — PATCH for drag/resize with optimistic cache update
//
// Unlike useUpdateTask (which invalidates immediately), this hook applies an
// optimistic patch to the React Query cache in onMutate so both the canvas
// and task list update instantly. It does NOT invalidate ['tasks'] — instead
// useScheduleTasks polls every 2 s, which picks up CPM-computed dates once Celery
// finishes without causing a stale-data snap-back. Only the dragged task's
// task-history key is invalidated on success (#1867).
// ---------------------------------------------------------------------------

export interface RescheduleTaskPayload {
  id: string;
  projectId: string;
  /** Required when an accept-authority caller slips committed work (ADR-1485 D1). */
  slip_reason?: string;
  planned_start?: string | null;
  duration?: number;
  /** Target finish date (#951) — the server derives the working-day `duration`
   *  from the project calendar. Sent by the Gantt resize commit in place of
   *  `duration` so a bar dragged across a weekend commits the correct
   *  working-day span, not the inflated calendar span. Never stored, and not a
   *  finish-no-later-than constraint: CPM does not enforce it afterwards (#3345). */
  planned_finish?: string | null;
  /** Partial Task values applied to the cache immediately (optimistic UI). */
  optimistic: Partial<Task>;
  /**
   * The caller renders the read-only demo's refusal itself (ADR-1197 D3), so the
   * global demo toast should stand down for this request. Client-only — destructured
   * out of the PATCH body in `mutationFn`, never sent.
   */
  demoRefusalHandled?: boolean;
}

/**
 * Route a refused *date* write to the demo's preview overlay instead of the rejection
 * strip. The both-facts gate itself lives on the store
 * ({@link captureDemoOverlayEntry}) and is shared with the board's status capture, so
 * there is exactly one place that decides whether a 403 may write a preview.
 *
 * Returns true when it handled the refusal, so the caller skips
 * `rejectSchedulePreview` — leaving that wired would put a red "server refused" strip
 * with a Retry that can never succeed next to a popover saying the change was
 * deliberately not saved.
 *
 * **Named asymmetry (ADR-1197 D4, amended by ADR-1198):** dates and duration persist
 * this way *from here*, and board status persists from `useBoardTasks`. A refused
 * rename or percent edit still rolls back and gets the global toast. What the two
 * surviving cases share is that the visitor is watching the thing they just moved — a
 * bar, a card — and a snap-back there reads as a bug rather than as a refusal.
 */
function captureDemoOverlay(err: unknown, taskId: string, dates: DemoOverlayEntry): boolean {
  return captureDemoOverlayEntry(err, taskId, {
    start: dates.start,
    finish: dates.finish,
    duration: dates.duration,
  });
}

/**
 * Whether two copies of a row carry the same dates. Values, not object identity: a
 * float-only delta or a teammate's edit of another field also replaces the row, and
 * neither says where the server placed it.
 */
function sameDates(a: Task, b: Task): boolean {
  return (
    a.start === b.start &&
    a.finish === b.finish &&
    a.duration === b.duration &&
    a.plannedStart === b.plannedStart
  );
}

/** The cached row of one task. */
function cachedTask(queryClient: QueryClient, projectId: string, taskId: string): Task | undefined {
  return queryClient.getQueryData<Task[]>(['tasks', projectId])?.find((t) => t.id === taskId);
}

/** Wait before the one-shot refetch when the socket is not live (CPM recompute latency). */
const DEGRADED_WS_REFETCH_MS = 3000;
/** How many more times that wait may repeat while a recalculation is still running. */
const MAX_RECALC_WAITS = 10;

/**
 * PATCH /api/v1/tasks/{id}/ for drag/resize — applies an optimistic cache update
 * so the Gantt reflects the new position instantly. Does not invalidate the tasks cache on
 * success while the WebSocket is live: the CPM-computed dates for dependents arrive as
 * pushed events (or the 30 s fallback poll of `useScheduleTasks` when the socket is not
 * live). With the socket down that is a long window of stale dependent bars, so a
 * non-live socket schedules ONE delayed refetch (#2062). So does a live one when the row
 * still carries the optimistic dates by then: the server moved nothing (it holds the
 * task where it is, or the work is done), so it pushed nothing to correct the row with.
 */
export function useRescheduleTask() {
  const queryClient = useQueryClient();
  // Lets a rejected write offer a Retry that re-issues the exact same payload
  // (ADR-0784). `mutate` is stable in React Query v5, so this settles once.
  const mutateRef = useRef<((p: RescheduleTaskPayload) => void) | null>(null);

  const mutation = useMutation({
    mutationFn: async ({
      id,
      projectId: _p,
      optimistic: _o,
      // Client-only routing flag — destructured OUT of `data` here, before the body is
      // built, so it is never sent as an unknown field on the PATCH.
      demoRefusalHandled,
      ...data
    }: RescheduleTaskPayload) => {
      // Only pass a config arg when opting in, so the default call shape is unchanged
      // — the same pattern `useUpdateTask`'s `baseVersion` branch uses above.
      if (demoRefusalHandled) {
        await apiClient.patch(`/tasks/${id}/`, data, { demoRefusalHandled: true });
        return;
      }
      await apiClient.patch(`/tasks/${id}/`, data);
    },
    onMutate: async (payload) => {
      const { id, projectId, planned_start, optimistic } = payload;
      // Cancel any in-flight fetches so they don't overwrite our optimistic data
      await queryClient.cancelQueries({ queryKey: ['tasks', projectId] });
      const snapshot = queryClient.getQueryData<Task[]>(['tasks', projectId]);
      const todayIso = new Date().toISOString().slice(0, 10);
      queryClient.setQueryData<Task[]>(['tasks', projectId], (old) =>
        old
          ? old.map((t) => {
              if (t.id !== id) return t;
              // Mirror the server's date-gated NOT_STARTED → IN_PROGRESS rule (#336)
              // so the board doesn't flicker after a today-drag round-trip. Applied
              // only when the caller didn't explicitly include a status of its own.
              const willPromote =
                t.status === 'NOT_STARTED' &&
                optimistic.status === undefined &&
                planned_start != null &&
                planned_start <= todayIso;
              return {
                ...t,
                // #4079: a dropped milestone is held by its new SNET, at the start
                // of the day, until the recompute lands.
                ...(planned_start != null ? { milestoneAtDayEnd: false } : {}),
                ...optimistic,
                ...(willPromote ? { status: 'IN_PROGRESS' as const } : {}),
                // The server variance was measured from the finish this drag just
                // moved. Clear it: a later CPM delta whose finish equals this
                // optimistic one would otherwise keep it, and this hook does not
                // re-fetch. The WebSocket handler re-fetches a baselined row left
                // without a value (#4203). A drop held in place moved no finish and
                // brings no delta to refetch on, so its value stays.
                baselineFinishVarianceDays:
                  optimistic.finish === t.finish &&
                  Boolean(optimistic.milestoneAtDayEnd) === Boolean(t.milestoneAtDayEnd)
                    ? t.baselineFinishVarianceDays
                    : undefined,
              };
            })
          : old,
      );
      // ADR-0784: register the optimistic dates so the polled/pushed
      // authoritative values can be compared against what the planner authored.
      // Done HERE rather than at each call site so drag, resize, the
      // snap-to-project-start prompt and the milestone popover are all covered
      // without touching them. A future write path that bypasses this hook
      // silently opts out of reconciliation — there is no gate for that.
      recordSchedulePreview(snapshot, id, optimistic);
      return { snapshot, optimisticRow: cachedTask(queryClient, projectId, id) };
    },
    onError: (err, payload, context) => {
      const { id, projectId } = payload;
      // Roll back on API error
      if (context?.snapshot) {
        queryClient.setQueryData(['tasks', projectId], context.snapshot);
      }
      // ADR-1197 D4: in the read-only demo the dropped bar STAYS where the visitor
      // put it. The cache rollback above is untouched — the overlay is an explicit
      // layer above it — and the rejection strip below is skipped, because "the
      // server refused, Retry" is neither true nor actionable here.
      if (
        captureDemoOverlay(err, id, {
          start: payload.optimistic.start,
          finish: payload.optimistic.finish,
          duration: payload.optimistic.duration,
        })
      ) {
        return;
      }
      // ADR-1485 D1: reason owed for an applicable slip (see useUpdateTask).
      if (isSlipReasonRequired(err)) {
        void requestSlipReason().then((reason) => {
          if (reason) mutateRef.current?.({ ...payload, slip_reason: reason });
        });
        return;
      }
      // ADR-1485 D1: a deferred commitment slip is a PENDING scope change, not a
      // refusal. No rejection strip: its Retry would file a second pending row.
      const slip = asCommitmentSlip(err);
      if (slip) {
        toast.info(commitmentSlipMessage(slip));
        return;
      }
      // ADR-0784: a silent revert is the defect. Surface the server's reason on
      // a persistent strip with a Retry that re-issues this exact mutation.
      rejectSchedulePreview(id, payload.optimistic, extractRejectReason(err), () =>
        mutateRef.current?.(payload),
      );
    },
    onSuccess: (_data, { id, projectId }, context) => {
      // Deliberately no immediate ['tasks'] invalidation — it would snap the bar back
      // to the pre-CPM value. With the socket live the pushed CPM event refreshes the
      // dependents; otherwise (only the 30 s fallback poll would) refetch once after
      // the recompute has had time to land (#2062). Task-history is a separate
      // key with no optimistic state, so refreshing the dragged task's Activity
      // feed here is safe (#1867).
      void queryClient.invalidateQueries({ queryKey: ['task-history', projectId, id] });
      // A write the server holds, or one on done work, moves nothing and pushes no event
      // that would correct the optimistic dates, so with the socket live the check is
      // whether the row still carries the dates written here. Server dates that equal
      // them cost one needless read, which is better than keeping a wrong date.
      const settle = (waits: number) => {
        setTimeout(() => {
          if (useWsConnectionStore.getState().state === 'live') {
            const row = cachedTask(queryClient, projectId, id);
            const written = context?.optimisticRow;
            if (!row || !written || !sameDates(row, written)) return;
            // Reading before the run lands would draw the pre-CPM dates.
            if (useSchedulerStore.getState().isRecalculating && waits < MAX_RECALC_WAITS) {
              settle(waits + 1);
              return;
            }
          }
          void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
        }, DEGRADED_WS_REFETCH_MS);
      };
      settle(0);
    },
  });

  useEffect(() => {
    mutateRef.current = mutation.mutate;
  }, [mutation.mutate]);

  return mutation;
}

// ---------------------------------------------------------------------------
// useIndentTask — POST /api/v1/projects/{pk}/tasks/{id}/indent/
// ---------------------------------------------------------------------------

export interface IndentOutdentResponse {
  updated: Array<{ id: string; wbs_path: string }>;
  warning: 'has_assignments' | null;
  /**
   * Ledger handle for `POST /structural-operations/{id}/undo/` (ADR-0880, #2974).
   * Null when the request was a no-op — a reparent onto the current parent moves
   * nothing, so there is nothing to reverse.
   */
  operation_id: string | null;
}

/** POST /api/v1/projects/{pk}/tasks/{id}/indent/ — make a task a child of the preceding sibling. */
export function useIndentTask(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (taskId: string) => {
      const res = await apiClient.post<IndentOutdentResponse>(
        `/projects/${projectId}/tasks/${taskId}/indent/`,
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      // Prefix invalidation (#1867): a WBS restructure rewrites paths across a
      // broad set of tasks, so refresh every task-history query in the project.
      void queryClient.invalidateQueries({ queryKey: ['task-history', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// useOutdentTask — POST /api/v1/projects/{pk}/tasks/{id}/outdent/
// ---------------------------------------------------------------------------

/** POST /api/v1/projects/{pk}/tasks/{id}/outdent/ — promote a task one level up in the WBS. */
export function useOutdentTask(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (taskId: string) => {
      const res = await apiClient.post<IndentOutdentResponse>(
        `/projects/${projectId}/tasks/${taskId}/outdent/`,
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      // Prefix invalidation (#1867): a WBS restructure rewrites paths across a
      // broad set of tasks, so refresh every task-history query in the project.
      void queryClient.invalidateQueries({ queryKey: ['task-history', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// useReparentTask — POST /api/v1/projects/{pk}/tasks/{id}/reparent/
// ---------------------------------------------------------------------------

export interface ReparentTaskPayload {
  taskId: string;
  /** UUID of the target parent, or null to promote to root level. */
  newParentId: string | null;
}

/** POST /api/v1/projects/{pk}/tasks/{id}/reparent/ — move a task under a new parent (or to root). */
export function useReparentTask(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ taskId, newParentId }: ReparentTaskPayload) => {
      const res = await apiClient.post<IndentOutdentResponse>(
        `/projects/${projectId}/tasks/${taskId}/reparent/`,
        { new_parent_id: newParentId },
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      // Prefix invalidation (#1867): a WBS restructure rewrites paths across a
      // broad set of tasks, so refresh every task-history query in the project.
      void queryClient.invalidateQueries({ queryKey: ['task-history', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// usePromoteTask — PATCH planned_start + status for unscheduled gutter (#213)
// ---------------------------------------------------------------------------

export interface PromoteTaskPayload {
  id: string;
  projectId: string;
  planned_start: string;
  /**
   * Optional explicit status. The To Do gutter path omits it (sends only
   * `planned_start`) so the server applies its date-gated NOT_STARTED →
   * IN_PROGRESS rule. The BACKLOG-promote path (#318) sends an explicit
   * `status: 'NOT_STARTED'` so the promotion lands deterministically in
   * To Do regardless of the drop date — sending `status` in the body skips
   * the server's auto-bump (decision A2). Mirrors the optimistic cache logic.
   */
  status?: string;
  /**
   * Sprint UUID to assign in the same PATCH. Set by the Board's backlog
   * ScheduleTaskDialog when the board is scoped to a PLANNED/ACTIVE sprint, so
   * a keyboard-promoted backlog card lands in that sprint (keyboard parity with
   * drag-to-assign, #2170) instead of becoming committed-but-unscoped and
   * vanishing from the sprint board. Omitted by the gutter path.
   */
  sprint?: string | null;
}

/**
 * PATCH /api/v1/tasks/{id}/ to promote an unscheduled task onto the timeline.
 *
 * The To Do gutter path sends only `planned_start`; the server
 * (`TaskSerializer.update`) applies the date-gated NOT_STARTED → IN_PROGRESS
 * rule consistently across every planned_start-only mutation path (#336), so
 * Gantt drag, drawer date edits, and integration sync behave identically.
 *
 * The BACKLOG-promote path (#318) additionally sends an explicit
 * `status: 'NOT_STARTED'`. An explicit status in the request body skips the
 * server's date-gated auto-bump, giving a deterministic To Do landing for a
 * backlog idea regardless of the chosen date (decision A2).
 *
 * Optimistic: applies the move to the React Query cache in `onMutate` so the
 * chip leaves the gutter immediately, and rolls back on error — mirroring
 * {@link useUpdateTask}/{@link useToggleComplete}.
 */
export function usePromoteTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, planned_start, status, sprint }: PromoteTaskPayload) => {
      await apiClient.patch(`/tasks/${id}/`, {
        planned_start,
        ...(status !== undefined ? { status } : {}),
        ...(sprint !== undefined ? { sprint } : {}),
      });
    },
    onMutate: async ({ id, projectId, planned_start, status, sprint }) => {
      // Cancel in-flight fetches so they don't clobber the optimistic patch.
      await queryClient.cancelQueries({ queryKey: ['tasks', projectId] });
      const snapshot = queryClient.getQueryData<Task[]>(['tasks', projectId]);
      const todayIso = new Date().toISOString().slice(0, 10);
      queryClient.setQueryData<Task[]>(['tasks', projectId], (old) =>
        old
          ? old.map((t) => {
              if (t.id !== id) return t;
              // When the caller sends no explicit status (To Do path), mirror the
              // server's date-gated NOT_STARTED → IN_PROGRESS rule so the row
              // doesn't flicker after the round-trip. When the caller IS explicit
              // (#318 backlog promote → NOT_STARTED), honor it and skip the bump.
              const willPromote =
                status === undefined && t.status === 'NOT_STARTED' && planned_start <= todayIso;
              return {
                ...t,
                plannedStart: planned_start,
                // A new SNET moves the finish; onSuccess re-fetches the value (#4203).
                baselineFinishVarianceDays: undefined,
                ...(status !== undefined ? { status: status as Task['status'] } : {}),
                ...(willPromote ? { status: 'IN_PROGRESS' as const } : {}),
                // Keep the card visible on a sprint-scoped board the instant it's
                // promoted (#2170) — otherwise the refetch briefly hides it.
                ...(sprint !== undefined ? { sprintId: sprint } : {}),
              };
            })
          : old,
      );
      return { snapshot };
    },
    onError: (_err, { projectId }, context) => {
      // Roll back to the pre-mutation snapshot — the chip returns to its section.
      if (context?.snapshot) {
        queryClient.setQueryData(['tasks', projectId], context.snapshot);
      }
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', variables.projectId] });
      // Refresh the promoted task's Activity feed (#1867).
      void queryClient.invalidateQueries({
        queryKey: ['task-history', variables.projectId, variables.id],
      });
    },
  });
}

// ---------------------------------------------------------------------------
// useDeleteTask — DELETE /api/v1/tasks/{id}/
// ---------------------------------------------------------------------------

/** DELETE /api/v1/tasks/{id}/ — delete a single task. */
export function useDeleteTask(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (taskId: string) => {
      await apiClient.delete(`/tasks/${taskId}/`);
    },
    onSuccess: (_data, taskId) => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      // The task just became a Trash row — keep an open Recently-deleted panel honest (#2494).
      void queryClient.invalidateQueries({ queryKey: ['tasks-trash', projectId] });
      // Refresh the deleted task's Activity feed so an open drawer shows the
      // deletion record instead of going stale (#1867).
      void queryClient.invalidateQueries({
        queryKey: ['task-history', projectId ?? undefined, taskId],
      });
    },
  });
}

// ---------------------------------------------------------------------------
// useBulkDeleteTasks — POST /api/v1/projects/{pk}/tasks/bulk/ (delete ops)
// ---------------------------------------------------------------------------

/** Thrown when a 207 batch response reports one or more refused rows (#2723). */
export class BulkRowRejectedError extends Error {
  readonly rejected: BulkRowRejection[];

  constructor(rejected: BulkRowRejection[]) {
    super(rejected[0]?.message ?? 'Some rows could not be applied.');
    this.name = 'BulkRowRejectedError';
    this.rejected = rejected;
  }
}

/** One rejected row from a 207 batch response (#2723). */
export interface BulkRowRejection {
  /** Zero-based position of the operation in the request's `operations` array. */
  index: number;
  /** `null` when the row was rejected before an id could be parsed. */
  id: string | null;
  code: BulkRefusalCode;
  message: string;
}

/**
 * POST /api/v1/projects/{pk}/tasks/bulk/ — delete multiple tasks in one request.
 *
 * The endpoint returns **207**, not 200, and applies rows independently (#2723). A
 * row the server refuses now comes back in `rejected` rather than failing the
 * request, so a partially-refused batch is a 2xx: without the check below, a delete
 * the server declined would resolve through `onSuccess` and the UI would report a
 * deletion that never happened. Throwing keeps the pre-207 behavior — the caller's
 * existing error path still fires — while the thrown error carries the per-row detail
 * the old 403 could not.
 */
export function useBulkDeleteTasks(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (taskIds: string[]) => {
      const res = await apiClient.post<{ rejected?: BulkRowRejection[] }>(
        `/projects/${projectId}/tasks/bulk/`,
        { operations: taskIds.map((id) => ({ op: 'delete', id })) },
      );
      const rejected = res.data?.rejected ?? [];
      if (rejected.length > 0) {
        throw new BulkRowRejectedError(rejected);
      }
    },
    onSuccess: (_data, taskIds) => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['tasks-trash', projectId] });
      // Refresh the Activity feed of each deleted task (#1867).
      for (const taskId of taskIds) {
        void queryClient.invalidateQueries({
          queryKey: ['task-history', projectId ?? undefined, taskId],
        });
      }
    },
  });
}

// ---------------------------------------------------------------------------
// useBulkCreateTasks — POST /api/v1/projects/{pk}/tasks/bulk/ (create ops)
// ---------------------------------------------------------------------------

/** One `create` op in a `tasks/bulk` batch — the client mints `id` (ADR-0772). */
export interface BulkCreateOperation {
  op: 'create';
  id: string;
  data: Record<string, unknown>;
}

/** One successfully-applied row from a 207 batch response. */
export interface BulkAppliedEntry {
  index: number;
  id: string;
  op: 'create' | 'update' | 'delete';
  outcome: 'created' | 'updated' | 'deleted';
}

/**
 * The closed set of machine codes a `tasks/bulk` 207 can put in `code` (#3037).
 *
 * Mirrors `BulkRefusalCode` in `apps/projects/refusal_codes.py`, which is published
 * as the `TaskBulkRefusalCodeEnum` component in `docs/api/openapi.json`. Kept by hand
 * because `types.ts` and these interfaces are hand-maintained, not generated (#2609)
 * — check any change against the schema, and against the pytest that asserts every
 * enum member reaches it.
 *
 * The distinction this union exists to let a caller make: retrying the identical row
 * is futile for `malformed_id`, `self_reference`, `cyclic_dependency` and `invalid`;
 * it may succeed later for `unresolved_endpoint`, `conflict` and `forbidden`; and
 * `tombstoned` / `milestone_gate` are documented no-ops rather than failures.
 */
export type BulkRefusalCode =
  | 'malformed_id'
  | 'id_unavailable'
  | 'not_found'
  | 'forbidden'
  | 'invalid'
  | 'conflict'
  | 'cyclic_dependency'
  | 'self_reference'
  | 'unresolved_endpoint'
  | 'tombstoned'
  | 'milestone_gate';

/**
 * A capability the caller's role could not exercise on this request (#3037).
 *
 * `dependencies` is the only member today: task rows and dependency edges sit at two
 * different permission floors inside one request, and the response says so once
 * rather than leaving the caller to infer it from N rejected edges.
 */
export type BulkCapability = 'dependencies';

/** One row a 207 batch response skipped as a documented no-op (#2723 §4). */
export interface BulkSkippedEntry {
  index: number;
  id: string | null;
  code: BulkRefusalCode;
  message: string;
}

/** The full 207 shape `tasks/bulk` returns (`task_bulk.py::BulkOutcome`). */
/** `unlinked` choice of a `place_by_dependencies` action (ADR-1485 D5, #5132). */
export type PlacementUnlinkedChoice = 'leave' | 'chain_in_list_order' | 'start_on_floor';

export type PlacementUnplaceableCode =
  | 'id_unavailable'
  | 'not_found'
  | 'phase'
  | 'started'
  | 'forbidden'
  | 'chain_forbidden'
  | 'commitment_slip_requires_acceptance'
  | 'slip_reason_required'
  | 'invalid'
  | 'conflict';

/** `placement` on the bulk response (schema `TaskBulkPlacementResult`). */
export interface TaskBulkPlacementResult {
  floor_date: string;
  unlinked: PlacementUnlinkedChoice;
  placed: Array<{
    id: string;
    name: string;
    planned_start: string;
    linked: boolean;
    chained: boolean;
  }>;
  left_undated: Array<{ id: string; name: string; planned_start: string | null }>;
  unplaceable: Array<{
    id: string;
    name: string | null;
    code: PlacementUnplaceableCode;
    message: string;
    scope_change_id?: string;
    batch_id?: string | null;
    sprint_id?: string;
    sprint_name?: string;
  }>;
  recalculation_enqueued: boolean;
}

export interface TaskBulkResponse {
  /**
   * Set only for a `place_by_dependencies` request (ADR-1485 D5); null otherwise.
   * A placement reports here, never in `applied`/`rejected`/`skipped`.
   */
  placement: TaskBulkPlacementResult | null;
  applied: BulkAppliedEntry[];
  rejected: BulkRowRejection[];
  skipped: BulkSkippedEntry[];
  /**
   * Capabilities this request used that the caller's role cannot exercise (#3037).
   *
   * Always `[]` on every path the web takes today — no web caller sends a
   * `dependencies` bucket, so no web caller can be denied one. It is typed here
   * anyway because it is on the wire and a client that models the response has to
   * model it; deliberately NOT surfaced in the paste receipt, which would be a
   * clause that can never render. See the MR for #3037.
   */
  capabilities_denied: BulkCapability[];
  /**
   * Per-edge results for the `dependencies` bucket. Always present on the wire (the
   * server sends `{applied: [], rejected: []}` for a batch that carried no edges) and
   * `required` in the schema — modelled here because a hand-maintained interface that
   * omits a required field is drift, not brevity (#2609, #2633). No web caller sends
   * edges today, so both arrays are always empty in practice.
   */
  dependencies: {
    applied: Array<Record<string, unknown>>;
    rejected: Array<Record<string, unknown>>;
  };
  /**
   * ADR-0810 (#2756): the ⌘Z undo ledger row for this batch's creates — pass to
   * `useUndoPasteManyOperation`. Null when the batch created no rows.
   */
  operation_id: string | null;
  /**
   * May THIS caller reverse the batch? (#3353, web rule 373(a))
   *
   * A 207 here says the caller cleared *this* endpoint's gate — `IsProjectMemberWrite`
   * + `IsProjectPlanAuthor` — and nothing about `/paste-many-operations/{id}/undo/`,
   * which is Admin+. The server computes it with the same predicate that endpoint
   * enforces, so it cannot drift the way a client-side `role >= ROLE_ADMIN` would.
   *
   * Deliberately independent of `operation_id`: that field says whether there is
   * anything to undo, this one says whether you may. Both are required.
   *
   * An **authority** answer only. A `true` is not a promise the undo will succeed:
   * the endpoint also refuses on an archived project, and the ledger row is purged
   * after the deployment's retention window, after which it 404s. Neither is
   * reachable from the browser at the moment the receipt renders.
   */
  can_undo: boolean;
}

/**
 * POST /api/v1/projects/{pk}/tasks/bulk/ — create multiple tasks in one request
 * (paste-many, #2724). Unlike `useBulkDeleteTasks`, a partial batch is not thrown
 * as an error here: the caller (paste-many's receipt strip) reports applied vs.
 * rejected counts itself, since "35 of 38 rows landed" is the expected everyday
 * outcome of a pasted block, not a failure.
 *
 * `origin` (#3038): this same endpoint also backs the `⌘⌥P` phase-adopt create in
 * `ScheduleView`, and the server has no other way to tell the two callers apart —
 * so a hook instance states its own origin once, at the call site that knows what
 * it is, rather than the server guessing from op shape. Omitted (`ScheduleView`'s
 * usage) keeps today's default provenance (`hand`); `usePasteMany` passes
 * `'paste'` so a pasted row records as pasted, not hand-authored.
 */
export function useBulkCreateTasks(projectId: string | null, origin?: 'paste') {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (operations: BulkCreateOperation[]) => {
      const res = await apiClient.post<TaskBulkResponse>(`/projects/${projectId}/tasks/bulk/`, {
        operations,
        ...(origin ? { origin } : {}),
      });
      return res.data;
    },
    onSuccess: () => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['task-history', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// useBulkUpdateTasks — POST /api/v1/projects/{pk}/tasks/bulk/ (update ops)
// ---------------------------------------------------------------------------

/** One `update` op in a `tasks/bulk` batch — `id` names an existing row. */
export interface BulkUpdateOperation {
  op: 'update';
  id: string;
  data: Record<string, unknown>;
}

/**
 * POST /api/v1/projects/{pk}/tasks/bulk/ — edit many tasks in one request
 * (the ⌘⇧K bulk-edit sheet, #2756 pt.2, ADR-0810).
 *
 * Returns the full 207 body rather than throwing on a partial batch, matching
 * `useBulkCreateTasks` and diverging from `useBulkDeleteTasks` on purpose: "12
 * of 15 rows updated, 2 are summary rows, 1 you can't edit" is the everyday
 * outcome of editing a mixed selection, and reporting it per row is the entire
 * reason ADR-0810 pointed this sheet at the batch endpoint instead of N PATCHes.
 * The caller's result phase renders the breakdown; a throw would collapse it
 * back to all-or-nothing.
 */
export function useBulkUpdateTasks(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (operations: BulkUpdateOperation[]) => {
      const res = await apiClient.post<TaskBulkResponse>(`/projects/${projectId}/tasks/bulk/`, {
        operations,
      });
      return res.data;
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      // An owner write creates TaskResource rows, which every capacity,
      // utilization and heat-map number reads (never `Task.assignee`) — so the
      // resource pool and assignment views are stale the moment a batch lands.
      void queryClient.invalidateQueries({ queryKey: ['project-resource-pool', projectId] });
      // Only the rows the server actually changed need their Activity feed
      // refreshed; a rejected or skipped row wrote no history entry.
      for (const entry of data.applied) {
        void queryClient.invalidateQueries({
          queryKey: ['task-history', projectId ?? undefined, entry.id],
        });
      }
    },
  });
}

/**
 * "Schedule selected…" placement — `place_by_dependencies` on the bulk endpoint
 * (ADR-1485 D5, #5132). The server writes start floors and queues one
 * recalculation; the result names what was placed, left undated and refused.
 * Sends an `Idempotency-Key`, so a request delivered twice is replayed, not
 * re-applied. `slipReason` is sent only when given: an accept-authority holder
 * resends with one after a `slip_reason_required` refusal. Invalidates the task
 * and dependency lists, since chaining creates dependency edges.
 */
export function usePlaceTasks(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (args: {
      taskIds: string[];
      floorDate: string;
      unlinked: PlacementUnlinkedChoice;
      idempotencyKey: string;
      slipReason?: string;
    }) => {
      const res = await apiClient.post<TaskBulkResponse>(
        `/projects/${projectId}/tasks/bulk/`,
        {
          place_by_dependencies: {
            task_ids: args.taskIds,
            floor_date: args.floorDate,
            unlinked: args.unlinked,
            ...(args.slipReason ? { slip_reason: args.slipReason } : {}),
          },
        },
        { headers: { 'Idempotency-Key': args.idempotencyKey } },
      );
      return res.data;
    },
    onSuccess: () => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      // `chain_in_list_order` creates dependency edges, which live under their own key.
      void queryClient.invalidateQueries({ queryKey: ['dependencies', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// useTrashedTasks — GET /api/v1/tasks/trash/?project=<id>
// ---------------------------------------------------------------------------

/** One restorable row in the task Trash (#2494, ADR-0689). */
export interface TrashedTask {
  id: string;
  name: string;
  /** Dotted WBS path, or '' for an unscheduled/backlog row that never had one. */
  wbs_path: string;
  type: string;
  status: string;
  /** ISO timestamp of the delete; null for a legacy tombstone (retained indefinitely). */
  deleted_at: string | null;
  /** Days left before the nightly reaper hard-deletes it; null when deleted_at is null. */
  days_remaining: number | null;
  /** Effective tombstone window in days, or null when retention is disabled. */
  retention_days: number | null;
  /** Tombstoned subtask descendants that come back with this row. */
  subtree_count: number;
  /** Delete-parity gate (Admin+ or the assignee) — the exact rule the POST enforces. */
  can_restore: boolean;
}

export interface TrashedTasksResponse {
  results: TrashedTask[];
  /** True when the server capped the list — the panel must say so, not imply completeness. */
  truncated: boolean;
}

/**
 * GET /api/v1/tasks/trash/?project=:id — one project's restorable task tombstones.
 *
 * Only fetched while the Recently-deleted panel is open (`enabled`): the list is a
 * recovery surface, not something every Schedule mount should pay for.
 */
export function useTrashedTasks(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: ['tasks-trash', projectId],
    enabled: Boolean(projectId) && enabled,
    queryFn: async () => {
      const res = await apiClient.get<TrashedTasksResponse>('/tasks/trash/', {
        params: { project: projectId },
      });
      return res.data;
    },
  });
}

// ---------------------------------------------------------------------------
// useRestoreTask — POST /api/v1/tasks/{id}/restore/
// ---------------------------------------------------------------------------

/**
 * POST /api/v1/tasks/{id}/restore/ — faithfully restore a soft-deleted task (#2078).
 *
 * The real inverse of delete: the server un-tombstones the task, its `is_subtask`
 * subtree, and its dependency edges (resource assignments ride along on the row), so
 * the Undo brings the whole graph back with its original id/short_id/history — unlike
 * the old create-a-new-row Undo. Returns the restored task. A double-restore of an
 * already-live id 404s; the caller treats that as a benign no-op.
 */
export function useRestoreTask(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (taskId: string) => {
      const res = await apiClient.post<ApiTaskResponse>(`/tasks/${taskId}/restore/`);
      return res.data;
    },
    onSuccess: (_data, taskId) => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['tasks-trash', projectId] });
      void queryClient.invalidateQueries({
        queryKey: ['task-history', projectId ?? undefined, taskId],
      });
    },
  });
}

// ---------------------------------------------------------------------------
// useBulkRestoreTasks — fan out POST /api/v1/tasks/{id}/restore/ per id,
// capped at BULK_RESTORE_CONCURRENCY requests in flight
// ---------------------------------------------------------------------------

/** Max restore POSTs in flight at once — bounds the undo burst of a select-all delete (#3121). */
const BULK_RESTORE_CONCURRENCY = 4;

/**
 * Thrown by `useBulkRestoreTasks` when at least one restore failed. Carries which
 * ids were restored and which were not, because the restores are independent
 * writes (no shared transaction) and a bare rejection would leave the caller
 * unable to say what state the project is in.
 */
export class BulkRestoreError extends Error {
  readonly restored: string[];
  readonly failed: string[];

  constructor(restored: string[], failed: string[]) {
    super(`Restored ${restored.length} of ${restored.length + failed.length} tasks`);
    this.name = 'BulkRestoreError';
    this.restored = restored;
    this.failed = failed;
  }
}

/**
 * Restore several soft-deleted tasks by calling the single restore endpoint per id
 * (ADR-0494 §3 — the bulk-delete undo is "backed by the same endpoint"). Recalc is
 * coalesced server-side, so N calls collapse to one recompute.
 *
 * Requests run through `mapWithConcurrency` so a select-all undo never dispatches N
 * simultaneous writes (#3121). Every id is attempted even if an earlier one fails
 * (each restore is independent), and a partial failure rejects with a
 * `BulkRestoreError` naming the restored and failed ids.
 */
export function useBulkRestoreTasks(projectId: string | null) {
  const queryClient = useQueryClient();

  const invalidate = (taskIds: string[]) => {
    invalidateGettingStarted(queryClient);
    void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
    void queryClient.invalidateQueries({ queryKey: ['tasks-trash', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
    for (const taskId of taskIds) {
      void queryClient.invalidateQueries({
        queryKey: ['task-history', projectId ?? undefined, taskId],
      });
    }
  };

  return useMutation({
    mutationFn: async (taskIds: string[]) => {
      const outcomes = await mapWithConcurrency(taskIds, BULK_RESTORE_CONCURRENCY, async (id) => {
        try {
          await apiClient.post(`/tasks/${id}/restore/`);
          return { id, ok: true };
        } catch {
          return { id, ok: false };
        }
      });
      const failed = outcomes.filter((o) => !o.ok).map((o) => o.id);
      if (failed.length > 0) {
        throw new BulkRestoreError(
          outcomes.filter((o) => o.ok).map((o) => o.id),
          failed,
        );
      }
    },
    onSuccess: (_data, taskIds) => invalidate(taskIds),
    // A partial failure still restored some rows — refresh so the grid shows them.
    onError: (err, taskIds) => {
      if (err instanceof BulkRestoreError) invalidate(err.restored);
      else invalidate(taskIds);
    },
  });
}

// ---------------------------------------------------------------------------
// useReorderTasks — POST /api/v1/projects/{pk}/tasks/reorder/
// ---------------------------------------------------------------------------

export interface ReorderTasksPayload {
  /** ltree path of the common parent, or "" for root level. */
  parent_path: string;
  /** All live siblings in desired order — partial lists are rejected by the API. */
  ordered_ids: string[];
}

export interface ReorderTasksResponse {
  updated: Array<{ id: string; wbs_path: string }>;
  /** Ledger handle for `POST /structural-operations/{id}/undo/` (ADR-0880, #2974). */
  operation_id: string | null;
}

/**
 * POST /api/v1/projects/{pk}/tasks/reorder/ — reorder all siblings under a WBS parent.
 * The full sibling list must be provided; partial lists are rejected by the API.
 */
export function useReorderTasks(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: ReorderTasksPayload) => {
      // The body is returned, not discarded: it carries `operation_id`, the ledger
      // handle the session trail binds its Undo to (ADR-0880, #2974).
      const res = await apiClient.post<ReorderTasksResponse>(
        `/projects/${projectId}/tasks/reorder/`,
        payload,
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      // Prefix invalidation (#1867): a WBS restructure rewrites paths across a
      // broad set of tasks, so refresh every task-history query in the project.
      void queryClient.invalidateQueries({ queryKey: ['task-history', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// Dependency mutations (issue #305 / ADR-0052 §8)
// ---------------------------------------------------------------------------

export type DependencyType = 'FS' | 'SS' | 'FF' | 'SF';

/**
 * Server-side cycle-detection error payload (ADR-0055, #3800).
 *
 * Issued by `POST /dependencies/` and `PATCH /dependencies/{id}/` when the
 * proposed edge would close a logical cycle on the expanded leaf graph.
 * `code`/`offending` are the stable contract, matching the bulk graph
 * endpoint's refusal shape (`docs/api/errors.md`). `detail`/`cycle` are
 * deprecated legacy aliases the server keeps emitting for one minor — `cycle`
 * carries the same path as `offending` but resolved to rich objects (task
 * name + hex_id) so the toast can render a path like `A → B → A` without
 * looking the task up in cache.
 */
export interface CyclicDependencyError {
  code: 'cyclic_dependency';
  /** @deprecated legacy alias of `code` kept on the wire for one minor (#3800). */
  detail: string;
  offending: string[];
  /**
   * @deprecated legacy alias of `offending` kept on the wire for one minor (#3800).
   * A node in a project the caller cannot read arrives with every field `""` (#4588).
   */
  cycle: { id: string; name: string; hex_id: string }[];
}

/**
 * Label for a cycle node the server withheld (#4588).
 *
 * A cross-project cycle is detected over the whole program, so its path can run
 * through a project the caller has no role on. The server sends such a node as
 * an all-blank placeholder (`id`, `name` and `hex_id` all `""`) rather than
 * dropping it, so the path keeps its shape; this is what the toast shows for it.
 */
export const RESTRICTED_CYCLE_NODE_LABEL = 'a task you can’t view';

/**
 * Render a {@link CyclicDependencyError} as a single-line user-facing string.
 *
 * Joins the cycle path with `→`. Cycles longer than four nodes get the middle
 * truncated with `…` while preserving the first and last (closing) nodes —
 * the issue spec's threshold for keeping the offending edge visible without
 * overwhelming the toast (#356 AC).
 */
export function formatCycleMessage(err: CyclicDependencyError): string {
  const names = err.cycle.map(
    (node) => node.name || node.hex_id || node.id || RESTRICTED_CYCLE_NODE_LABEL,
  );
  const path =
    names.length <= 4
      ? names.join(' → ')
      : `${names[0]} → ${names[1]} → … → ${names[names.length - 1]}`;
  return `This would create a circular dependency: ${path}. Remove one of these edges first.`;
}

/**
 * Narrow an unknown caught error to a {@link CyclicDependencyError} payload.
 *
 * Returns the parsed payload or `null` for any other error shape so callers
 * can branch on cycle vs. generic failure without `as` casts.
 *
 * Accepts either the current `code: "cyclic_dependency"` discriminator or the
 * legacy `detail: "cyclic_dependency"` one (#3800) — a server older than this
 * minor sends only the latter, and `offending` with it, so this keeps working
 * unmodified against both. When the server omits `offending` (an even older
 * server, or a legacy-only mock), it is derived from `cycle`'s ids.
 */
export function parseCyclicDependencyError(err: unknown): CyclicDependencyError | null {
  if (typeof err !== 'object' || err === null) return null;
  const data = (err as { response?: { data?: unknown } }).response?.data;
  if (typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  const detail = (data as { detail?: unknown }).detail;
  if (code !== 'cyclic_dependency' && detail !== 'cyclic_dependency') return null;
  const cycle = (data as { cycle?: unknown }).cycle;
  if (!Array.isArray(cycle)) return null;
  for (const node of cycle) {
    if (
      typeof node !== 'object' ||
      node === null ||
      typeof (node as { id?: unknown }).id !== 'string' ||
      typeof (node as { name?: unknown }).name !== 'string' ||
      typeof (node as { hex_id?: unknown }).hex_id !== 'string'
    ) {
      return null;
    }
  }
  const typedCycle = cycle as { id: string; name: string; hex_id: string }[];
  const offending = (data as { offending?: unknown }).offending;
  const typedOffending =
    Array.isArray(offending) && offending.every((id) => typeof id === 'string')
      ? offending
      : typedCycle.map((node) => node.id);
  return {
    code: 'cyclic_dependency',
    detail: typeof detail === 'string' ? detail : 'cyclic_dependency',
    offending: typedOffending,
    cycle: typedCycle,
  };
}

/**
 * One user-facing message for a refused dependency write.
 *
 * A cycle gets the structured path message; any other 4xx the server explained
 * (a `dep_type` collision, a permission refusal) surfaces its first field or
 * `detail` message, because that refusal will never succeed on retry and names
 * the fix. Anything else (network failure, 5xx, an HTML proxy page) keeps the
 * caller's generic retry `fallback`. Callers pass the error from their own
 * per-call `onError`, never from shared mutation state, so one task's refusal
 * cannot be shown against another.
 */
export function describeDependencyWriteError(err: unknown, fallback: string): string {
  const cycle = parseCyclicDependencyError(err);
  if (cycle) return formatCycleMessage(cycle);
  return isClientRejection(err) ? extractValidationMessage(err, fallback) : fallback;
}

/**
 * Progress-anchor gate error — issued by `PATCH /tasks/{id}/` when
 * `percent_complete > 0` but the task has no `planned_start` and no sprint
 * (ADR-0057 Q5). The `suggested_action` field tells the frontend which
 * resolution path to surface first.
 */
export interface ProgressAnchorError {
  code: 'progress_requires_anchor';
  detail: string;
  suggested_action: 'set_planned_start' | 'assign_sprint';
}

/**
 * Narrow an unknown caught error to a {@link ProgressAnchorError} payload.
 *
 * Returns the parsed payload or `null` for any other error shape.
 */
export function parseProgressAnchorError(err: unknown): ProgressAnchorError | null {
  if (typeof err !== 'object' || err === null) return null;
  const data = (err as { response?: { data?: unknown } }).response?.data;
  if (typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  if (code !== 'progress_requires_anchor') return null;
  return data as ProgressAnchorError;
}

/**
 * Milestone rollup lock error — issued by `PATCH /tasks/{id}/` when
 * `percent_complete` is written on a milestone task that has at least one
 * live targeting sprint (ADR-0074). The UI surfaces a toast with the lock
 * copy and points the user at the linked sprint(s).
 */
export interface MilestoneRollupLockedError {
  code: 'milestone_rollup_locked';
  detail: string;
  suggested_action: 'unlink_or_close_sprint';
}

/**
 * Narrow an unknown caught error to a {@link MilestoneRollupLockedError} payload.
 */
export function parseMilestoneRollupLockedError(err: unknown): MilestoneRollupLockedError | null {
  if (typeof err !== 'object' || err === null) return null;
  const data = (err as { response?: { data?: unknown } }).response?.data;
  if (typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  if (code !== 'milestone_rollup_locked') return null;
  return data as MilestoneRollupLockedError;
}

// ---------------------------------------------------------------------------
// Sprint/Phase/WBS guardrails (ADR-0101)
//
// Two shapes from the same PATCH /tasks/{id}/:
//  - WARN: the write SUCCEEDS (200) and carries a `warnings` array. The client
//    shows a non-blocking notice with a one-tap override (the assignment already
//    happened) — see GuardrailNotice.
//  - BLOCK: the write FAILS (400) with code `guardrail_blocked`. Overridable only
//    by removing the offending state, never silently.
// ---------------------------------------------------------------------------

/** Stable rule keys shared with the backend evaluator (ADR-0101). */
export type GuardrailRule =
  | 'summary_in_sprint'
  | 'phase_in_sprint'
  | 'task_outside_sprint_window'
  | 'recurring_in_sprint'
  | 'subtasks_split';

/**
 * The runtime form of {@link GuardrailRule}, so the parser below can reject a
 * `warnings` entry that is not a guardrail at all.
 *
 * The server's `warnings` array is no longer single-purpose: it also carries a
 * `dropped_fields` notice naming body keys a write ignored (#2899). Both consumers of
 * `parseGuardrailWarnings` render their result as an *overridable sprint assignment*
 * with an Undo, which is meaningless for a dropped key — so the filter is by rule
 * identity rather than by shape.
 */
const GUARDRAIL_RULES = new Set<string>([
  'summary_in_sprint',
  'phase_in_sprint',
  'task_outside_sprint_window',
  'recurring_in_sprint',
  'subtasks_split',
]);

/** One warn-level guardrail the server flagged on a successful task write. */
export interface GuardrailWarning {
  rule: GuardrailRule;
  detail: string;
}

/**
 * Extract the **guardrail** entries from a successful task PATCH response.
 *
 * Returns `[]` when the response carries no guardrail warnings (the common, clean
 * case), so callers can treat the result uniformly without a null check. Entries with
 * any other rule — `dropped_fields` (#2899) and anything added later — are filtered
 * out: every caller renders the result as an overridable sprint assignment, so
 * admitting a non-guardrail notice would offer an Undo for something that never
 * happened.
 */
export function parseGuardrailWarnings(data: unknown): GuardrailWarning[] {
  if (typeof data !== 'object' || data === null) return [];
  const warnings = (data as { warnings?: unknown }).warnings;
  if (!Array.isArray(warnings)) return [];
  return warnings.filter(
    (w): w is GuardrailWarning =>
      typeof w === 'object' &&
      w !== null &&
      typeof (w as { rule?: unknown }).rule === 'string' &&
      GUARDRAIL_RULES.has((w as { rule: string }).rule) &&
      typeof (w as { detail?: unknown }).detail === 'string',
  );
}

/** Block-level guardrail error — issued (400) when an Owner has escalated a rule. */
export interface GuardrailBlockedError {
  code: 'guardrail_blocked';
  rule: GuardrailRule;
  detail: string;
  suggested_action: string;
}

/**
 * Narrow an unknown caught error to a {@link GuardrailBlockedError} payload.
 * Returns the parsed payload or `null` for any other error shape.
 */
export function parseGuardrailBlockedError(err: unknown): GuardrailBlockedError | null {
  if (typeof err !== 'object' || err === null) return null;
  const data = (err as { response?: { data?: unknown } }).response?.data;
  if (typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  if (code !== 'guardrail_blocked') return null;
  return data as GuardrailBlockedError;
}

export interface AddDependencyPayload {
  /** UUID of the predecessor task. */
  predecessor: string;
  /** UUID of the successor task. */
  successor: string;
  /** Defaults to 'FS' per ADR-0052 §8 — the modal's predecessor editor does
   *  not expose type/lag controls; deeper editing lives in the drawer. */
  dep_type?: DependencyType;
  /** Calendar-day lag. Default 0. */
  lag?: number;
}

interface ApiDependencyResponse {
  id: string;
  predecessor: string;
  successor: string;
  dep_type: DependencyType;
  lag: number;
  /**
   * ADR-0120 D2 consent gate. `true` when a same-program cross-project edge was
   * created inert, awaiting the counterpart team's acceptance (creator held
   * Scheduler+ on only one side). `false`/absent for same-project edges and for
   * cross-project edges the creator could accept on both sides. The cross-project
   * picker branches its confirmation toast on this.
   */
  pending_acceptance?: boolean;
}

/**
 * POST /api/v1/dependencies/ — add a predecessor/successor edge.
 *
 * Invalidates four cache keys on success:
 *   - `['task-dependencies', successor]` and `['task-dependencies', predecessor]`
 *     for the per-task drawer / modal predecessor lists.
 *   - `['tasks', projectId]` so post-CPM `early_start` / `early_finish`
 *     refetches into the Schedule list.
 *   - `['dependencies', projectId]` so the Schedule canvas redraws the new
 *     arrow without waiting on the fallback poll.
 *
 * The project-scoped keys matter because the WebSocket `dependency_created`
 * event is the only other invalidation path, and the WS goes silent under
 * auth expiry, dev StrictMode races, or any network hiccup (#353).
 *
 * Cycle detection is enforced server-side at create time (ADR-0055); a 400
 * with `{code: "cyclic_dependency", offending: [...], ...}` surfaces to
 * callers via the mutation's `onError` and is parseable with
 * {@link parseCyclicDependencyError}.
 */
export function useAddDependency(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: AddDependencyPayload) => {
      const res = await apiClient.post<ApiDependencyResponse>('/dependencies/', {
        predecessor: payload.predecessor,
        successor: payload.successor,
        dep_type: payload.dep_type ?? 'FS',
        lag: payload.lag ?? 0,
      });
      return res.data;
    },
    onSuccess: (_data, variables) => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['task-dependencies', variables.successor] });
      void queryClient.invalidateQueries({
        queryKey: ['task-dependencies', variables.predecessor],
      });
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['dependencies', projectId ?? undefined] });
    },
  });
}

export interface RemoveDependencyPayload {
  /** UUID of the dependency edge to delete. */
  id: string;
  /** Both endpoints — needed only to invalidate their dependency caches. */
  predecessor: string;
  successor: string;
}

/**
 * DELETE /api/v1/dependencies/{id}/ — remove a predecessor/successor edge.
 *
 * Invalidates the per-task and project-level dep + task caches for the same
 * reasons as {@link useAddDependency}: the Schedule list and arrow canvas
 * must refresh without waiting on the WebSocket broadcast, which can be
 * silently dead (#353).
 */
export function useRemoveDependency(projectId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: RemoveDependencyPayload) => {
      await apiClient.delete(`/dependencies/${payload.id}/`);
    },
    onSuccess: (_data, variables) => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['task-dependencies', variables.successor] });
      void queryClient.invalidateQueries({
        queryKey: ['task-dependencies', variables.predecessor],
      });
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
      void queryClient.invalidateQueries({ queryKey: ['dependencies', projectId ?? undefined] });
    },
  });
}

// ---------------------------------------------------------------------------
// useToggleComplete — Space-toggle Mark complete from Schedule canvas (#477)
//
// Thin wrapper over PATCH /tasks/{id}/ with optimistic flip + rollback.
// The server auto-injects `actual_finish`, `actual_start`, and zeroes
// `remaining_points` on COMPLETE; `Task.save()` coerces percent_complete=100.
// Client only sends `{status}`. The toggle reverses by re-PATCHing the
// previous status snapshotted at click time (ADR-0066 Q3).
// ---------------------------------------------------------------------------

export interface ToggleCompletePayload {
  id: string;
  projectId: string;
  /** Status the task held before this toggle — used as the "off" state. */
  previousStatus: Task['status'];
}

export function useToggleComplete() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, previousStatus }: ToggleCompletePayload) => {
      const nextStatus = previousStatus === 'COMPLETE' ? 'NOT_STARTED' : 'COMPLETE';
      const res = await apiClient.patch<ApiTaskResponse>(`/tasks/${id}/`, {
        status: nextStatus,
      });
      return res.data;
    },
    onMutate: async ({ id, projectId, previousStatus }) => {
      await queryClient.cancelQueries({ queryKey: ['tasks', projectId] });
      const snapshot = queryClient.getQueryData<Task[]>(['tasks', projectId]);
      const nextStatus = previousStatus === 'COMPLETE' ? 'NOT_STARTED' : 'COMPLETE';
      queryClient.setQueryData<Task[]>(['tasks', projectId], (old) =>
        old
          ? old.map((t) => {
              if (t.id !== id) return t;
              // Match the server's COMPLETE coercion (`progress` is the TS-side
              // mirror of API `percent_complete` — useScheduleTasks line 135) so
              // the row settles to its final state immediately, no green-flash
              // → snap-back when the server confirms (~150 ms typical).
              return nextStatus === 'COMPLETE'
                ? { ...t, status: nextStatus, progress: 100, isComplete: true }
                : { ...t, status: nextStatus };
            })
          : old,
      );
      return { snapshot };
    },
    onError: (_err, { projectId }, context) => {
      if (context?.snapshot) {
        queryClient.setQueryData(['tasks', projectId], context.snapshot);
      }
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['tasks', variables.projectId] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', variables.projectId] });
      // Refresh the toggled task's Activity feed (#1867).
      void queryClient.invalidateQueries({
        queryKey: ['task-history', variables.projectId, variables.id],
      });
    },
  });
}

// ---------------------------------------------------------------------------
// useDuplicateTask — ⌘D / context-menu Duplicate from Schedule canvas (#477)
//
// Reads the source task's name/duration/parent/sprint and POSTs a new task
// with a `(copy)` (or `(copy N)`) suffix. Dependencies and assignees are never cloned
// (ADR-0066 Q1); the caller's toast offers to copy assignees. Sprint inheritance follows ADR-0066 Q2: clone inherits the
// source's sprint_id; when source's sprint is ACTIVE the caller surfaces an
// Undo toast separately — the hook itself is mechanical.
//
// Frontend-only via the existing POST endpoint: the server already places
// the task under `parent_id` with `select_for_update()` and bumps server_version.
// ---------------------------------------------------------------------------

export interface DuplicateTaskPayload {
  /** Project UUID — used for cache invalidation. */
  projectId: string;
  /** Source task fields the clone needs. */
  source: {
    name: string;
    duration: number;
    parent_id: string | null;
    sprint_id: string | null;
    /** Preserve milestone shape (duration 0 stays as a milestone). */
    is_milestone: boolean;
  };
  /** Existing sibling names — used to compute the "(copy)" suffix uniquely. */
  siblingNames: string[];
}

/**
 * Strip one trailing "(copy)" / "(copy N)" so re-duplicating a copy doesn't
 * produce "Foo (copy) (copy)".
 *
 * Scans rather than matching. The regex spellings of this — `\s*\(copy(?:\s+\d+)?\)$`
 * and its predecessor — both backtrack super-linearly on a task name that is
 * mostly whitespace, because the unbounded `\s` matchers are retried from every
 * start position (S5852, then S8786 on the "fixed" form). A task name is
 * user-supplied and unbounded in length, so this is the one site of the four in
 * #2519 where the input isn't operator-typed. Reading the tail directly is O(n)
 * and has no such shape.
 */
function stripCopySuffix(name: string): string {
  const s = name.trimEnd();
  if (!s.endsWith(')')) return s;
  const open = s.lastIndexOf('(');
  if (open < 0) return s;

  const inner = s.slice(open + 1, -1).toLowerCase();
  if (!inner.startsWith('copy')) return s;

  const rest = inner.slice(4);
  if (rest !== '') {
    // "(copy 12)" — at least one space, then digits only. `trimStart` shrinking
    // `rest` is what proves the whitespace was there, standing in for `\s+`.
    const digits = rest.trimStart();
    if (digits.length === rest.length || digits === '') return s;
    for (const c of digits) if (c < '0' || c > '9') return s;
  }
  return s.slice(0, open).trimEnd();
}

/** Build the "(copy)" suffix that doesn't collide with an existing sibling. */
export function buildCopyName(sourceName: string, siblingNames: string[]): string {
  const stripped = stripCopySuffix(sourceName);
  const taken = new Set(siblingNames);
  if (!taken.has(`${stripped} (copy)`)) return `${stripped} (copy)`;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stripped} (copy ${n})`;
    if (!taken.has(candidate)) return candidate;
  }
  // Pathological fallback — exceedingly unlikely to hit in real projects.
  return `${stripped} (copy ${Date.now()})`;
}

export function useDuplicateTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ projectId, source, siblingNames }: DuplicateTaskPayload) => {
      const name = buildCopyName(source.name, siblingNames);
      const res = await apiClient.post<ApiTaskResponse>('/tasks/', {
        project: projectId,
        name,
        duration: source.duration,
        ...(source.parent_id != null ? { parent_id: source.parent_id } : {}),
        ...(source.sprint_id != null ? { sprint: source.sprint_id } : {}),
        ...(source.is_milestone ? { is_milestone: true } : {}),
      });
      return res.data;
    },
    onSuccess: (_data, variables) => {
      invalidateGettingStarted(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['tasks', variables.projectId] });
      void queryClient.invalidateQueries({ queryKey: ['sprints', variables.projectId] });
      // Prefix invalidation (#1867): the clone's id isn't known to the caller's
      // variables shape, so refresh all task-history queries in the project.
      void queryClient.invalidateQueries({ queryKey: ['task-history', variables.projectId] });
    },
  });
}
