import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useProjectId } from '@/hooks/useProjectId';
import { apiClient } from '@/api/client';
import type {
  CustomFieldValue,
  Task,
  TaskAssignee,
  TaskLabel,
  TaskLink,
  TaskStatus,
  LinkType,
  TaskReadiness,
  TaskSourceKind,
  TaskType,
  GovernanceClass,
  DeliveryMode,
  DorState,
} from '@/types';
import type {
  KeysetPaginatedResponse,
  PaginatedResponse,
  TaskScheduleBootstrap,
  TaskScheduleRow,
  ResourceKind,
} from '@/api/types';
import type { ExternalLinkStatus } from '@/lib/linkStatus';
import type { CapacitySource } from '@/features/resource/resourceUtils';
import { isDoneTask } from '@/lib/task';
import { computeWbsCodes } from '@/utils/computeWbsCodes';
import { mapWithConcurrency } from '@/utils/mapWithConcurrency';
import { fallbackPollInterval, useWsConnectionStore } from '@/stores/wsConnectionStore';
import { applyDemoOverlay, useDemoOverlayStore } from '@/stores/demoOverlayStore';

export interface UseScheduleTasksOptions {
  /** Defaults to true; false defers the read until a surface needs it. */
  enabled?: boolean;
  /**
   * Paint the first load from the slim Schedule bootstrap projection (#3382), and
   * accept slim rows while the full rows are read. Only the Schedule and the Grid,
   * which draw from the projected fields alone, pass it. Every other caller reads
   * `tasks: undefined` / `isLoading: true` until the full rows land.
   */
  bootstrap?: boolean;
}

export interface UseScheduleTasksResult {
  tasks: Task[] | undefined;
  links: TaskLink[] | undefined;
  /**
   * Accepted links INTO this project's tasks from another project of the program
   * (ADR-0120). Kept apart from `links` because the predecessor is not a loaded
   * task: only the drag preview reads them, as fixed anchors (#5462).
   */
  externalLinks?: TaskLink[];
  isLoading: boolean;
  error: Error | null;
  /**
   * True while the cached rows are the slim bootstrap projection (#3382): only a
   * `bootstrap: true` caller receives them; for any other caller `tasks` is
   * undefined meanwhile. A slim row's omitted fields read as not-yet-known
   * (`undefined`/`null`/`''`), so never seed a draft or enable a write from one.
   */
  isSlim: boolean;
  /**
   * Set while `links` is not known: still being walked, or the walk failed. Absent
   * once it is. Empty `links` only means "no dependencies" when this is absent.
   */
  linksStatus?: 'loading' | 'error';
  /** Re-run the dependencies walk after a `linksStatus: 'error'`. */
  retryLinks?: () => void;
  /** Epoch ms the tasks query last fetched successfully (0 if never). */
  dataUpdatedAt?: number;
}

export interface ApiTask {
  /** Set by {@link scheduleRowToApiTask} only; never on the wire. */
  slim?: boolean;
  id: string;
  wbs_path: string | null;
  name: string;
  early_start: string | null;
  early_finish: string | null;
  /** The task's SPAN start (ADR-0752), distinct from early_start's
   *  remaining-work window. Optional: absent on payloads/WS deltas that
   *  predate the field, in which case bar geometry falls back to early_start
   *  (see {@link deriveBarGeometry}). */
  scheduled_start?: string | null;
  /** Working days of REMAINING work (ADR-0752) — duration minus what
   *  percent_complete has consumed. Drives the drawer's "Nd left" duration
   *  qualifier chip. Optional for the same reason as scheduled_start. */
  remaining_duration?: number | null;
  planned_start: string | null;
  /** `planned_start`, else the sprint start (ADR-0168): the engine's start floor.
   *  Optional: absent on payloads that predate the field. */
  effective_start_floor?: string | null;
  duration: number;
  percent_complete: number;
  // Null for a task outside the committed set (ADR-1152): no CPM output exists for it.
  is_critical: boolean | null;
  status: TaskStatus;
  /** Named board lane within `status` (#2967). Absent on payloads/WS deltas that
   *  predate the field, which reads the same as the unassigned default. */
  board_lane?: string;
  is_milestone: boolean;
  /** #4079: a milestone sits at the END of its early_start day (it follows
   *  work). Optional: absent on payloads/deltas that predate the field, which
   *  reads as the start of the day. */
  milestone_at_day_end?: boolean;
  is_summary: boolean;
  /** Declared identity + parked values (#2950, ADR-0844). Optional: a row
   *  synced before the field existed simply omits them. */
  structure_role?: 'work' | 'container' | 'milestone';
  own_status?: string | null;
  own_estimate?: number | null;
  auto_container?: boolean;
  /** Nobody chose `duration`; a bulk create defaulted it (#2760). */
  duration_is_placeholder?: boolean;
  /** Server-computed phase verdict (ADR-0293, #1753). Absent on a server that
   *  hasn't shipped #1753 yet — `mapTask` maps a missing key to `undefined`,
   *  and callers fall back to the client-side derivation in `isPhaseTask()`. */
  is_phase?: boolean;
  parent_id: string | null;
  // Server-derived edit capabilities (ADR-0133, 1144). Optional: absent on
  // pre-field WebSocket deltas and on nested serializations without a request.
  can_edit?: boolean;
  can_delete?: boolean;
  /** Server-derived estimate-write capability (ADR-0743, #2596). Distinct from
   *  `can_edit`: under `pm_only` a Member may edit the task but not its PERT
   *  fields. Optional for the same reason as the two above. */
  can_edit_estimates?: boolean;
  /** Server-derived time-log verdict (ADR-0185 §3). */
  can_log_time?: boolean;
  /** Agent-task fields (ADR-1485 child 14). Optional: absent on rows that predate them. */
  executor_kind?: 'human' | 'agent';
  /** Empty string unless `executor_kind` is `agent`. */
  agent_state?: '' | 'queued' | 'running' | 'done' | 'needs_review' | 'refused';
  /** Non-empty only when `agent_state` is `refused`. */
  agent_refusal_reason?: string;
  /** User id of the person an agent task is performed for. */
  on_behalf_of?: number | null;
  /** Sprint sovereignty (#2984): `true` when the task has no `planned_start`, is
   *  `BACKLOG` status, and sits in a PLANNED or ACTIVE sprint (the rows the
   *  Unscheduled gutter renders read-only), so the server refuses any write that dates
   *  it (`sprint_committed_dates_locked`). Optional for the same reason as above. */
  dates_locked_by_sprint?: boolean;
  actual_start: string | null;
  actual_finish: string | null;
  schedule_variance_days: number | null;
  /** Forecast finish vs the active baseline finish, in working time (#4203).
   *  Optional: a payload from a server before the field simply omits it, and the
   *  baseline chips then fall back to subtracting the shown days. */
  baseline_finish_variance_days?: number | null;
  // Server-owned per-task SPI + verdict (#990) and stalled verdict + dwell fact (#992).
  spi?: number | null;
  spi_band?: 'on_track' | 'at_risk' | 'behind' | null;
  is_stalled?: boolean;
  dwell_days?: number | null;
  baseline_start: string | null;
  baseline_finish: string | null;
  /** Soft deadline (#690) — never moves CPM dates; float is measured against it (ADR-1763). */
  deadline?: string | null;
  // CPM late finish (issue #1493) — surfaced so the drag-preview worker can
  // compute the CP-flip badge against real float instead of a baseline/finish
  // proxy. Null until the first CPM run.
  late_finish: string | null;
  /** Freshness signal (ADR-0143, issue 740) — annotated on the list/board queryset. */
  latest_note_at?: string | null;
  optimistic_duration: number | null;
  most_likely_duration: number | null;
  pessimistic_duration: number | null;
  estimate_status: 'pending' | 'accepted' | null;
  estimate_authority?: 'pm_authored' | 'open' | null;
  total_float: number | null;
  /** Free float (#3344). Optional: a payload synced before the field was
   *  surfaced on the web simply omits it, which reads the same as pre-CPM. */
  free_float?: number | null;
  // Board batch 3 (ADR-0035) — PPM signal annotations.
  predecessor_count?: number;
  is_blocked?: boolean;
  // Progressive-disclosure signals (#2317, ADR-0605) — whether the two
  // lazily-fetched drawer sections have content, without firing their queries.
  has_related_links?: boolean;
  has_recurrence?: boolean;
  /** The recurring task that generated this row, else null (#4503). */
  recurrence_template_id?: string | null;
  // Human blocker flag (ADR-0124). Distinct from is_blocked above
  // (dependency-readiness). blocked_reason is the flag of record (non-empty ⇒
  // flagged) and is READ-GATED server-side (assignee + @-mentioned only), so it
  // is absent for other viewers; blocker_type/since/by/age/detail are team-visible.
  blocked_reason?: string;
  blocker_type?: string;
  blocking_task?: string | null;
  blocking_task_detail?: {
    id: string;
    short_id: string;
    qualified_id?: string;
    title: string;
  } | null;
  blocked_since?: string | null;
  blocked_by?: { id: string; username: string } | null;
  blocked_age_seconds?: number | null;
  linked_risks_count?: number;
  linked_risks_max_severity?: number | null;
  // At-a-glance external-link summary (issue 767, ADR-0155). worst_status is null when
  // count is 0. snake_case on the wire (TaskSerializer does not camelCase).
  external_link_summary?: { count: number; worst_status: ExternalLinkStatus | null };
  // Seed provenance (ADR-0786, #2730) — snake_case on the wire, read-only.
  // `is_untouched_seed` is the server's own verdict rather than something the
  // client re-derives from the two timestamps: the predicate decides what B4's
  // sweep deletes, and a second copy of it here could drift by one clause.
  source_kind?: string | null;
  seeded_at?: string | null;
  edited_at?: string | null;
  is_untouched_seed?: boolean;
  // What the sweep would delete right now (window and held ancestors applied) — drives
  // the banner's "Delete untouched rows (N)"; `is_untouched_seed` keeps its own meaning.
  is_deletable_untouched_seed?: boolean;
  // Board batch 5 (issue #105) — entry stamps, priority rank, readiness.
  status_changed_at?: string | null;
  // #3531 — provenance of `status`: 'derived' = rolled up from leaves on the server,
  // 'none' = empty container, 'committed' = a leaf's own value.
  status_source?: 'derived' | 'none' | 'committed';
  status_rollup_count?: number;
  priority_rank?: number | null;
  readiness?: string | null;
  // Assignee user id; read only to decide whether a remote reopen can move overload flags (#4950).
  assignee?: number | string | null;
  // Wave 3 (#210) — passive overalloc indicator in task drawer.
  assignee_is_overallocated?: boolean;
  // True when that load includes a full-time estimate for an assigned task with no tracked units (#3059).
  assignee_load_includes_estimate?: boolean;
  /** The capacity a true `assignee_is_overallocated` was measured against; null otherwise. */
  assignee_max_units?: string | null;
  assignee_max_units_source?: CapacitySource | null;
  server_version?: number;
  // Sprint membership (issue #317) — null/absent when not in a sprint.
  sprint?: string | null;
  // Sprint scope-injection pending flag (ADR-0102 §5) — snake_case on the wire
  // (TaskSerializer does not camelCase). Read-only; true ⇔ injected post-activation
  // and not yet accepted into the commitment.
  sprint_pending?: boolean;
  // Agile estimate (ADR-0037) — original commitment. Null for non-agile tasks.
  story_points?: number | null;
  // Live burndown signal (issue #366) — remaining effort; null = fall back to story_points.
  remaining_points?: number | null;
  // Long-form description (issue #305) — Task.notes field on the model.
  notes?: string;
  // Subtask discriminator (ADR-0060 #308) — true for tasks created via the drawer subtask action.
  is_subtask?: boolean;
  // Sprint scope-change audit rows (ADR-0060 #308) — non-empty when subtasks were added after sprint start.
  sprint_scope_changes?: Array<{
    // ADR-0102 — scope-change row id; targets the single accept/reject endpoints.
    id?: string;
    item_name: string;
    added_by_name: string | null;
    added_at: string;
    goal_impact?: boolean;
    // ADR-0102 §5 — decision status; lowercase wire string. Absent on legacy rows.
    status?: 'pending' | 'accepted' | 'rejected' | 'recorded' | 'reverted';
  }>;
  // ADR-1485 D1 — the newest date change on this task waiting for a decision.
  pending_commitment_slip?: {
    scope_change_id: string;
    sprint_id: string;
    proposed_start: string | null;
    proposed_finish: string | null;
    batch_id: string | null;
    reason: string;
  } | null;
  // Sprint→milestone rollup payload (ADR-0074) — non-null only on milestone tasks with linked sprints.
  milestone_rollup?: {
    percent_complete: number | null;
    rollup_basis: 'points' | 'tasks' | 'none';
    variance_days: number | null;
    sprint_scope_changed: boolean;
    scope_change_sprint_id?: string | null;
    sprint_count: number;
  } | null;
  // 8-hex-digit project-scoped ID (ADR-0016 / issue #50). Stored identity, not a
  // display string — render the two server-formatted fields below (#2430).
  short_id?: string;
  /** Server-formatted compact reference, e.g. "T-8" (#2430). */
  short_id_display?: string;
  /** Server-formatted project-qualified reference, e.g. "ENG-2026-T-8" (#2430, ADR-1237). */
  qualified_id?: string;
  assignments?: Array<{
    resource_id: string;
    resource_name: string;
    resource_kind?: ResourceKind;
    /** A decimal string on the wire; {@link mapTask} reads it as a number. */
    units: string;
  }>;
  // Colored task labels (ADR-0400, #1089) — read-only nested pills.
  labels?: Array<{
    id: string;
    name: string;
    color: string;
    position?: number;
  }>;
  // Per-task custom-field values keyed by field id (#2143). Value type follows the
  // field's type; unset fields are omitted server-side. Passed through unchanged.
  custom_fields?: Record<string, CustomFieldValue>;
  // Product backlog & scoring (ADR-0105) — snake_case on the wire.
  type?: TaskType;
  governance_class?: GovernanceClass;
  delivery_mode?: DeliveryMode;
  /** Read-only inherit bit for `governance_class` (#2736). */
  parent_governance_inherited?: boolean;
  parent_epic?: string | null;
  dor?: DorState;
  sprint_rank?: number | null;
  acceptance_criteria?: Array<{
    id: string;
    text: string;
    given?: string;
    when?: string;
    then?: string;
    met: boolean;
    position: number;
    met_by_name?: string | null;
    met_at?: string | null;
  }>;
  prioritization_score?: number | null;
  criteria_met_count?: number;
  criteria_total?: number;
  dor_blockers?: string[];
  // Scoring-model raw inputs (ADR-0105 / #922) — snake_case on the wire. Editable
  // via the grooming drawer (#1043); the server derives prioritization_score from them.
  business_value?: number | null;
  time_criticality?: number | null;
  risk_reduction?: number | null;
  job_size?: number | null;
  reach?: number | null;
  impact?: number | null;
  confidence?: number | null;
  effort?: number | null;
  value?: number | null;
  effort_estimate?: number | null;
}

export interface ApiDependency {
  id: string;
  predecessor: string;
  successor: string;
  dep_type: 'FS' | 'SS' | 'FF' | 'SF';
  lag: number;
  // Driving-link flag (#2095): a CPM output on the dependency itself. Unlike
  // criticality (a property of the two endpoint tasks, derived below), driving
  // *cannot* be synthesized client-side — which of several predecessors pins the
  // successor is only known to the engine — so it is a genuine server field.
  is_driving?: boolean;
  // True until the downstream team accepts a cross-project link; it constrains
  // nothing until then (ADR-0120 D2).
  pending_acceptance?: boolean;
  // The ADR-0120 D5 card, present only on a cross-project link.
  predecessor_card?: ApiExternalTaskCard | null;
}

/** The fields of `ExternalTaskCard` the drag preview reads. */
interface ApiExternalTaskCard {
  project_id: string;
  is_milestone: boolean;
  early_start: string | null;
  early_finish: string | null;
  milestone_at_day_end: boolean;
}

/**
 * Derive the Gantt bar geometry (start, finish, display duration) from a task's
 * raw date fields. Shared by {@link mapTask} (full API task) and
 * {@link applyTaskDatesDelta} (per-task WebSocket CPM delta, ADR-0091) so the
 * bar-positioning rules stay single-sourced and the two paths can never drift.
 */
export function deriveBarGeometry(opts: {
  plannedStart: string | null;
  earlyStart: string | null;
  earlyFinish: string | null;
  /** The task's SPAN start (ADR-0752). Falls back to `earlyStart` when absent
   *  (payloads/deltas that predate the field) so a partially-rolled-out
   *  backend still renders — with the pre-ADR-0752 remaining-window bar. */
  scheduledStart?: string | null;
  duration: number;
  isSummary: boolean;
  /** Complete as the engine reads it: 100%, or a recorded finish. */
  isDone?: boolean;
}): { start: string; finish: string } {
  const {
    plannedStart: p,
    earlyStart: e,
    earlyFinish: ef,
    scheduledStart,
    duration,
    isSummary,
    isDone,
  } = opts;
  // ADR-0752: the bar's geometry — and the grid Start column that draws from
  // the same value — must be the task's SPAN, not early_start's remaining-work
  // window. Feeding the renderer's `barLeft`/`barWidth` from the span and
  // leaving `drawProgressOverlay` untouched is the whole fix for the "4-day
  // task at 83% renders as 1 day" defect: the overlay already implements the
  // MS-Project fill convention correctly — it was only ever being fed the
  // already-shrunken remaining window. `earlyFinish` is UNCHANGED by this —
  // scheduled_finish is always identical to it (remaining work still ends when
  // the task ends), so only the start side of the geometry moves.
  const ss = scheduledStart ?? e;

  // Use the later of planned_start (SNET constraint) and scheduled_start (the
  // span start).
  //
  // For a not-started or complete task scheduled_start === early_start (ADR-0752
  // §2's table), so this is byte-identical to the pre-ADR-0752 max(p, early_start)
  // — the common case (most drag interactions target not-yet-started work) is
  // unchanged. For an in-progress task, scheduled_start CAN legitimately sit
  // before planned_start (a back-off from early_finish, or a recorded
  // actual_start, that predates the SNET floor — real out-of-sequence facts);
  // taking max() here means the bar never draws earlier than its own "start no
  // earlier than" constraint even then. The full span is still visible
  // everywhere that reads scheduled_start directly (API, drawer) — this is a
  // client-side rendering floor, not a change to the underlying date. Taking
  // max() here means:
  //   • Right after a drag (planned_start updated, CPM pending): planned_start wins ✓
  //   • After CPM with a new dependency pushing the task later: scheduled_start wins ✓
  //   • No SNET constraint (planned_start = null): scheduled_start is used directly ✓
  //   • Done work whose planned_start is past its finish: the span wins ✓
  // The last is not a drag in flight. The engine pins completed work (to its actual
  // dates, or by the data date when it has none) and never waits for its
  // planned_start, so the floor would draw a bar that ends before it begins. An open
  // task keeps the floor: its finish moves with the next CPM run.
  const pastFinish = isDone === true && p !== null && ss !== null && ef !== null && p > ef;
  const floor = pastFinish ? null : p;
  const start = floor && ss ? (floor >= ss ? floor : ss) : (floor ?? ss ?? '');

  // Summary tasks: start/finish always come from the CPM rollup (early_start /
  // early_finish). Without CPM there's no meaningful finish — the stored
  // duration is rolled up from children, not stored on the row.
  //
  // Leaf tasks: prefer early_finish (CPM result, working-day-correct against the
  // project calendar) once CPM has produced it. Fall back to a calendar-day
  // estimate (start + duration) only when early_finish is missing — e.g.
  // immediately after a duration drag, before CPM has had a chance to run.
  // Without this preference the leaf bar used a calendar-day span while the
  // summary used the working-day span, so every weekend inside a leaf widened
  // the summary visibly past its widest child (#314: rollup looked 4 days
  // "longer" than its longest child).
  const finish = isSummary
    ? (ef ?? '')
    : (ef ??
      (start && duration > 0
        ? new Date(new Date(start + 'T00:00:00Z').getTime() + duration * 86_400_000)
            .toISOString()
            .slice(0, 10)
        : ''));

  // #3530: this used to substitute a client-computed CALENDAR-day span for a
  // summary's `duration`, on the rationale that it "matches what the backend
  // writes back during CPM". The backend was writing a calendar-day span into a
  // column documented — and consumed everywhere else — as WORKING days, and this
  // mirrored it. Both halves are fixed: `_apply_cpm_results` now stores the
  // working-day span, so the server value is the correct one and there is
  // nothing left to substitute. Every summary "Nd" the UI renders is therefore
  // the same unit as the leaf durations beside it.
  return { start, finish };
}

/**
 * Whether a milestone's diamond sits at the END of its shown day (#4079).
 *
 * The server's flag describes the instant CPM placed it on. When the bar's
 * start came from `planned_start` instead — a drag the next CPM run has not
 * answered yet, so the SNET sits past the span — the milestone is held by that
 * floor, and a floor holds it at the START of the day. Without this the
 * diamond would jump to the end of the dropped day between drop and recompute.
 *
 * `start` is the bar's own start from {@link deriveBarGeometry}, so a floor that
 * did not place the bar (a closed milestone's) does not move its edge either.
 */
export function resolveMilestoneAtDayEnd(opts: {
  flag: boolean | undefined;
  start: string;
  spanStart: string | null | undefined;
}): boolean {
  const { flag, start, spanStart } = opts;
  if (!flag) return false;
  return !(spanStart && start > spanStart);
}

export function mapTask(t: ApiTask): Task {
  const { start, finish } = deriveBarGeometry({
    plannedStart: t.planned_start,
    earlyStart: t.early_start,
    earlyFinish: t.early_finish,
    scheduledStart: t.scheduled_start,
    duration: t.duration,
    isSummary: t.is_summary,
    isDone: t.percent_complete >= 100 || t.actual_finish != null,
  });

  return {
    // Marks the ROW, so a full row (a WebSocket delta, the hydration read) loses
    // the mark by replacing it.
    ...(t.slim ? { isSlim: true } : {}),
    id: t.id,
    wbs: t.wbs_path ?? '',
    name: t.name,
    start,
    finish,
    // Server-authoritative working days for leaves AND summaries (#3530).
    duration: t.duration,
    remainingDuration: t.remaining_duration ?? null,
    progress: t.percent_complete,
    parentId: t.parent_id,
    isCritical: t.is_critical ?? false,
    isComplete: t.percent_complete >= 100,
    isSummary: t.is_summary,
    isMilestone: t.is_milestone,
    milestoneAtDayEnd: resolveMilestoneAtDayEnd({
      flag: t.is_milestone && t.milestone_at_day_end,
      start,
      spanStart: t.scheduled_start ?? t.early_start,
    }),
    isPhase: t.is_phase,
    structureRole: t.structure_role,
    ownStatus: t.own_status,
    ownEstimate: t.own_estimate,
    autoContainer: t.auto_container,
    durationIsPlaceholder: t.duration_is_placeholder,
    status: t.status,
    statusSource: t.status_source,
    statusRollupCount: t.status_rollup_count,
    boardLane: t.board_lane,
    // Server-derived edit capabilities (ADR-0133). Preserve `undefined` when the
    // payload omits them (pre-field synced rows) so the drawer's
    // `canEdit ?? canEditTask(role)` fallback engages instead of forcing read-only.
    canEdit: t.can_edit,
    canDelete: t.can_delete,
    canEditEstimates: t.can_edit_estimates,
    canLogTime: t.can_log_time,
    executorKind: t.executor_kind,
    agentState: t.agent_state,
    agentRefusalReason: t.agent_refusal_reason,
    onBehalfOf: t.on_behalf_of,
    datesLockedBySprint: t.dates_locked_by_sprint,
    remainingStart: t.early_start ?? undefined,
    actualStart: t.actual_start ?? undefined,
    actualFinish: t.actual_finish ?? undefined,
    scheduleVarianceDays: t.schedule_variance_days,
    baselineFinishVarianceDays: t.baseline_finish_variance_days,
    spi: t.spi ?? null,
    spiBand: t.spi_band ?? null,
    isStalled: t.is_stalled ?? false,
    dwellDays: t.dwell_days ?? null,
    baselineStart: t.baseline_start ?? undefined,
    baselineFinish: t.baseline_finish ?? undefined,
    deadline: t.deadline ?? null,
    lateFinish: t.late_finish ?? undefined,
    latestNoteAt: t.latest_note_at ?? null,
    assigneeId: t.assignee != null ? String(t.assignee) : null,
    assignees: (t.assignments ?? []).map(
      (a): TaskAssignee => ({
        resourceId: a.resource_id,
        name: a.resource_name,
        kind: a.resource_kind,
        units: Number(a.units),
      }),
    ),
    labels: (t.labels ?? []).map(
      (l): TaskLabel => ({
        id: l.id,
        name: l.name,
        color: l.color,
        position: l.position,
      }),
    ),
    // Custom-field values pass through unchanged — the map is already resolved and
    // keyed by field id server-side (#2143). Undefined when the payload omits it.
    customFields: t.custom_fields,
    optimisticDuration: t.optimistic_duration,
    mostLikelyDuration: t.most_likely_duration,
    pessimisticDuration: t.pessimistic_duration,
    estimateStatus: t.estimate_status,
    totalFloat: t.total_float,
    freeFloat: t.free_float ?? null,
    predecessorCount: t.predecessor_count ?? 0,
    isBlocked: t.is_blocked ?? false,
    hasRelatedLinks: t.has_related_links ?? false,
    hasRecurrence: t.has_recurrence ?? false,
    recurrenceTemplateId: t.recurrence_template_id ?? null,
    // Human blocker flag (ADR-0124). blockedReason stays `undefined` when the
    // server gated it out (the privacy signal the section reads); never default
    // it to '' or a non-assignee would look like they can read an empty reason.
    blockedReason: t.blocked_reason,
    blockerType: t.blocker_type ?? '',
    blockingTask: t.blocking_task ?? null,
    blockingTaskDetail: t.blocking_task_detail
      ? {
          id: t.blocking_task_detail.id,
          shortId: t.blocking_task_detail.qualified_id || t.blocking_task_detail.short_id,
          title: t.blocking_task_detail.title,
        }
      : null,
    blockedSince: t.blocked_since ?? null,
    blockedBy: t.blocked_by ?? null,
    blockedAgeSeconds: t.blocked_age_seconds ?? null,
    linkedRisksCount: t.linked_risks_count ?? 0,
    linkedRisksMaxSeverity: t.linked_risks_max_severity ?? null,
    externalLinkSummary: t.external_link_summary
      ? {
          count: t.external_link_summary.count ?? 0,
          worstStatus: t.external_link_summary.worst_status ?? null,
        }
      : undefined,
    sourceKind: (t.source_kind as TaskSourceKind | undefined) ?? undefined,
    seededAt: t.seeded_at ?? undefined,
    editedAt: t.edited_at ?? undefined,
    isUntouchedSeed: t.is_untouched_seed ?? false,
    isDeletableUntouchedSeed: t.is_deletable_untouched_seed ?? false,
    statusEnteredAt: t.status_changed_at ?? undefined,
    priorityRank: t.priority_rank ?? undefined,
    readiness: (t.readiness as TaskReadiness | undefined) ?? undefined,
    assigneeIsOverallocated: t.assignee_is_overallocated ?? false,
    assigneeLoadIncludesEstimate: t.assignee_load_includes_estimate ?? false,
    serverVersion: t.server_version,
    sprintId: t.sprint ?? null,
    sprintPending: t.sprint_pending ?? false,
    storyPoints: t.story_points ?? null,
    remainingPoints: t.remaining_points ?? null,
    plannedStart: t.planned_start,
    notes: t.notes ?? '',
    isSubtask: t.is_subtask ?? false,
    effectiveStartFloor: t.effective_start_floor ?? null,
    sprintScopeChanges: t.sprint_scope_changes?.map((s) => ({
      id: s.id,
      subtaskName: s.item_name,
      itemName: s.item_name,
      addedByName: s.added_by_name,
      addedAt: s.added_at,
      goalImpact: s.goal_impact ?? false,
      // Legacy rows (pre-ADR-0102) carry no status; treat them as accepted so
      // they never resurface as a pending-review item.
      status: s.status ?? 'accepted',
    })),
    milestoneRollup: t.milestone_rollup ?? null,
    shortId: t.short_id,
    // Server-formatted references (#2430) — the raw hex `short_id` must never be
    // rendered. Optional so pre-#2430 fixtures/payloads stay valid.
    shortIdDisplay: t.short_id_display,
    qualifiedId: t.qualified_id,
    // Product backlog & scoring (ADR-0105). Absent on legacy/non-agile payloads.
    taskType: t.type ?? undefined,
    governanceClass: t.governance_class ?? undefined,
    deliveryMode: t.delivery_mode ?? undefined,
    parentGovernanceInherited: t.parent_governance_inherited ?? undefined,
    parentEpic: t.parent_epic ?? null,
    dor: t.dor ?? undefined,
    sprintRank: t.sprint_rank ?? null,
    acceptanceCriteria: t.acceptance_criteria?.map((c) => ({
      id: c.id,
      text: c.text,
      given: c.given,
      when: c.when,
      thenClause: c.then,
      met: c.met,
      position: c.position,
      metByName: c.met_by_name ?? null,
      metAt: c.met_at ?? null,
    })),
    score: t.prioritization_score ?? null,
    acMet: t.criteria_met_count ?? undefined,
    acTotal: t.criteria_total ?? undefined,
    dorBlockers: t.dor_blockers ?? undefined,
    businessValue: t.business_value ?? null,
    timeCriticality: t.time_criticality ?? null,
    riskReduction: t.risk_reduction ?? null,
    jobSize: t.job_size ?? null,
    reach: t.reach ?? null,
    impact: t.impact ?? null,
    confidence: t.confidence ?? null,
    effort: t.effort ?? null,
    value: t.value ?? null,
    effortEstimate: t.effort_estimate ?? null,
  };
}

/**
 * One task's CPM date delta, as carried in the batched `task_dates_updated`
 * WebSocket event (ADR-0091). Field names mirror the API serializer so the
 * payload can be spliced straight into the tasks cache. `late_start` is part of
 * the wire contract (and used by mobile) but is not surfaced on the web
 * {@link Task}, so the web splice ignores it. `late_finish` **is** surfaced
 * (issue #1493, drag-preview CP-flip fix), and so is `free_float` (#3344, the
 * Free float column) — see {@link applyTaskDatesDelta}.
 */
export interface TaskDatesDelta {
  id: string;
  early_start: string | null;
  early_finish: string | null;
  /** The task's SPAN start (ADR-0752). See {@link ApiTask.scheduled_start}. */
  scheduled_start?: string | null;
  /** #4079. See {@link ApiTask.milestone_at_day_end}. */
  milestone_at_day_end?: boolean;
  late_start: string | null;
  late_finish: string | null;
  total_float: number | null;
  free_float: number | null;
  is_critical: boolean;
  planned_start: string | null;
  duration: number;
}

/**
 * Splice a CPM date delta into an existing cached {@link Task} (ADR-0091),
 * returning a new Task with only the CPM-derived fields updated (bar geometry,
 * criticality, total float, planned_start) and every other field preserved.
 *
 * The `task_dates_updated` WebSocket handler uses this so a collaborator's bar
 * slides the instant the originator's CPM run completes, with no re-fetch. Bar
 * geometry comes from {@link deriveBarGeometry} — the same rules as
 * {@link mapTask} — so a spliced task is byte-for-byte what a full re-fetch
 * would have produced.
 */
export function applyTaskDatesDelta(existing: Task, delta: TaskDatesDelta): Task {
  const { start, finish } = deriveBarGeometry({
    plannedStart: delta.planned_start,
    earlyStart: delta.early_start,
    earlyFinish: delta.early_finish,
    scheduledStart: delta.scheduled_start,
    duration: delta.duration,
    isSummary: existing.isSummary,
    isDone: isDoneTask(existing),
  });
  const milestoneAtDayEnd = resolveMilestoneAtDayEnd({
    flag: existing.isMilestone && delta.milestone_at_day_end,
    start,
    spanStart: delta.scheduled_start ?? delta.early_start,
  });
  return {
    ...existing,
    start,
    finish,
    // The CPM delta carries the server's working-day value for summaries too
    // (#3530) — spliced straight through, exactly as a re-fetch would map it.
    duration: delta.duration,
    isCritical: delta.is_critical,
    milestoneAtDayEnd,
    totalFloat: delta.total_float,
    freeFloat: delta.free_float,
    lateFinish: delta.late_finish ?? undefined,
    plannedStart: delta.planned_start,
    remainingStart: delta.early_start ?? undefined,
    // The server's working-time baseline variance is only still true while the
    // finish it was measured from is unchanged. The delta does not carry a new
    // one, so a moved finish drops it and the chip falls back to the shown-day
    // difference until the next re-fetch (#4203).
    baselineFinishVarianceDays:
      finish === existing.finish && milestoneAtDayEnd === (existing.milestoneAtDayEnd ?? false)
        ? existing.baselineFinishVarianceDays
        : undefined,
  };
}

/**
 * One float-only row of a split `task_dates_updated` delta (ADR-0091, #2598):
 * `[id, late_start, late_finish, total_float, free_float]`, positional and
 * append-only. The server ships a row here only when its bar did not move —
 * the backward pass re-anchored its late dates and float on a project-finish
 * shift — so splicing it touches nothing a bar is drawn from.
 */
export type TaskFloatDeltaRow = [
  id: string,
  lateStart: string | null,
  lateFinish: string | null,
  totalFloat: number | null,
  freeFloat: number | null,
];

/**
 * Narrow a split delta's `float_tasks` array to well-formed rows, dropping any
 * row whose id is not a string. Unknown trailing columns are ignored, so a
 * server that appends a column does not break an older client.
 */
export function parseTaskFloatDeltaRows(raw: unknown): TaskFloatDeltaRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: TaskFloatDeltaRow[] = [];
  for (const r of raw as unknown[]) {
    if (!Array.isArray(r) || typeof r[0] !== 'string') continue;
    const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
    rows.push([r[0], str(r[1]), str(r[2]), num(r[3]), num(r[4])]);
  }
  return rows;
}

/**
 * Splice a float-only delta row into a cached {@link Task}: total float, free
 * float and late finish — the fields {@link applyTaskDatesDelta} sets from a
 * full row's late/float columns — and nothing else. Bar geometry, criticality
 * and the baseline variance are untouched because the server only sends a row
 * here when none of them moved.
 */
export function applyTaskFloatDelta(existing: Task, row: TaskFloatDeltaRow): Task {
  const [, , lateFinish, totalFloat, freeFloat] = row;
  return {
    ...existing,
    totalFloat,
    freeFloat,
    lateFinish: lateFinish ?? undefined,
  };
}

function mapDependency(d: ApiDependency): TaskLink {
  return {
    id: d.id,
    sourceId: d.predecessor,
    targetId: d.successor,
    type: d.dep_type as LinkType,
    lag: d.lag,
    // Placeholder — the real value is derived from endpoint-task criticality in
    // useScheduleTasks once both the tasks and dependencies queries resolve.
    isCritical: false,
    // Server-authoritative (#2095) — carried straight through, not derived.
    isDriving: d.is_driving ?? false,
  };
}

/**
 * Map the project's dependency rows, marking each link whose predecessor lives in
 * another project with that task's stored dates.
 *
 * An incoming cross-project link still pending the downstream team's acceptance is
 * dropped: it is outside the server's network (ADR-0120 D2), and accepting it
 * refetches this list. A predecessor with no dates (it left the schedulable set,
 * ADR-1152) has none to hold a successor at, so its link is kept with a null anchor.
 */
function mapProjectDependencies(deps: ApiDependency[], projectId: string): TaskLink[] {
  const mapped: TaskLink[] = [];
  for (const d of deps) {
    const card = d.predecessor_card;
    if (!card || card.project_id === projectId) {
      mapped.push(mapDependency(d));
      continue;
    }
    if (d.pending_acceptance) continue;
    mapped.push({
      ...mapDependency(d),
      externalPredecessor:
        card.early_start && card.early_finish
          ? {
              start: card.early_start,
              finish: card.early_finish,
              isMilestone: card.is_milestone,
              milestoneAtDayEnd: card.milestone_at_day_end,
            }
          : null,
    });
  }
  return mapped;
}

/**
 * Whether the cached links carry dates of tasks in another project, which only a
 * recalculation changes: no dependency event is sent when that project moves.
 */
export function holdsOtherProjectDates(links: readonly TaskLink[] | undefined): boolean {
  return links?.some((l) => l.externalPredecessor !== undefined) ?? false;
}

/**
 * Page size for the keyset task walk (#3381) — the server's `max_page_size`.
 *
 * The keyset walk is serial (each request needs the previous page's cursor), so
 * round trips, not per-page cost, are what it pays for; a keyset page costs what
 * page 1 costs at any depth, so the largest page the server allows is the
 * cheapest walk. Raising it past 500 is clamped server-side, not refused.
 */
const SCHEDULE_KEYSET_PAGE_SIZE = 500;

/**
 * Base for parsing a possibly-relative `next` link. Only its query string is read
 * and nothing is ever fetched from it — `.invalid` cannot resolve (RFC 6761).
 */
const NEXT_LINK_PARSE_BASE = 'https://placeholder.invalid';

/** Whether a keyset `next` link carries a non-empty `cursor` parameter. */
function hasCursor(next: string): boolean {
  return !!new URL(next, NEXT_LINK_PARSE_BASE).searchParams.get('cursor');
}

/**
 * The `cursor` query parameter of a keyset `next` link, or `null` at the end.
 *
 * Only the token is read back — the request is rebuilt against `apiClient`'s own
 * base URL rather than following the absolute `next` URL, which the server builds
 * from the host it saw and can name an internal host or the wrong scheme behind a
 * TLS-terminating proxy.
 */
export function keysetCursorFromNext(next: string | null): string | null {
  if (next === null) return null;
  const cursor = new URL(next, NEXT_LINK_PARSE_BASE).searchParams.get('cursor');
  if (!cursor) {
    throw new Error('Keyset `next` link carries no cursor');
  }
  return cursor;
}

/**
 * Fetch every task in a project by following the keyset `next` cursor (#3381).
 *
 * Page-number pagination paid an `OFFSET` per page that Postgres cannot skip —
 * it still evaluates every per-task annotation for the rows it discards — so a
 * whole-project load summed to O(N²) (1.8 s for one `OFFSET 31800` page at
 * 32,000 tasks, against 24 ms at offset 0). A seek page costs what page 1 costs
 * at any depth. The trade is concurrency: there are no page numbers to fan out
 * over, so this walk is serial, which is why it uses the largest page size.
 *
 * The server's keyset order is the default `Task.Meta.ordering` (numeric WBS
 * order, then name, then id) — the same order page-number reads return — so the
 * concatenation is the display order {@link computeWbsCodes} numbers siblings
 * from. As with the page-number walk, the full set resolves at once: a partial
 * set renders a WRONG schedule (see {@link fetchAllPagesParallel}), so pages are
 * never streamed into the cache.
 */
async function fetchAllTasksKeyset(projectId: string, signal?: AbortSignal): Promise<ApiTask[]> {
  const results: ApiTask[] = [];
  const seen = new Set<string>();
  const seenIds = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    // A superseded run (TanStack aborts `signal`) must not keep walking pages beside
    // the fresh one (#4655).
    signal?.throwIfAborted();
    const params: Record<string, string | number> = {
      project: projectId,
      pagination: 'keyset',
      page_size: SCHEDULE_KEYSET_PAGE_SIZE,
    };
    if (cursor !== null) params.cursor = cursor;
    const response: { data: KeysetPaginatedResponse<ApiTask> } = await apiClient.get<
      KeysetPaginatedResponse<ApiTask>
    >('/tasks/', { params, signal });
    // A server that predates keyset mode ignores `pagination=keyset` (rolling
    // update: web rolls before the API, or a walk spans both) and answers in the
    // page-number envelope: it carries `count`, or a `next` with no cursor. Redo
    // the read with the page-number walk rather than erroring the Schedule.
    const body = response.data as Partial<PaginatedResponse<ApiTask>> &
      KeysetPaginatedResponse<ApiTask>;
    if (body.count !== undefined || (body.next && !hasCursor(body.next))) {
      return fetchAllPagesParallel<ApiTask>('/tasks/', projectId, signal);
    }
    for (const task of body.results) {
      // A structural move (indent/outdent/reparent) or rename mid-walk can shift
      // a row across a page boundary. Fail so the query retries and refetches,
      // rather than rendering the same task twice.
      if (seenIds.has(task.id)) {
        throw new Error('Keyset task walk served a task twice; refetching');
      }
      seenIds.add(task.id);
    }
    results.push(...body.results);
    cursor = keysetCursorFromNext(response.data.next);
    if (cursor === null) return results;
    // A server that hands back a cursor it already issued would loop forever.
    if (seen.has(cursor)) {
      throw new Error('Keyset task walk made no progress');
    }
    seen.add(cursor);
  }
}

/**
 * Widen a Schedule bootstrap row (#3382) to the {@link ApiTask} shape {@link mapTask}
 * reads. Every key the row carries keeps the server's value; the three keys
 * `ApiTask` requires and the projection omits (the baseline pair and its variance)
 * read as "none yet" until the full rows land a moment later. Every optional
 * annotation is simply absent, which `mapTask` already reads as not-yet-known.
 */
export function scheduleRowToApiTask(row: TaskScheduleRow): ApiTask {
  return {
    ...row,
    slim: true,
    status: row.status as TaskStatus,
    structure_role: row.structure_role as ApiTask['structure_role'],
    status_source: row.status_source as ApiTask['status_source'],
    estimate_status: row.estimate_status as ApiTask['estimate_status'],
    type: row.type as TaskType,
    governance_class: row.governance_class as GovernanceClass,
    delivery_mode: row.delivery_mode as DeliveryMode,
    executor_kind: row.executor_kind as ApiTask['executor_kind'],
    agent_state: row.agent_state as ApiTask['agent_state'],
    schedule_variance_days: null,
    baseline_start: null,
    baseline_finish: null,
  };
}

/**
 * Read the whole project in ONE request from the Schedule bootstrap projection
 * (#3382), or `null` when the caller should walk the full task list instead.
 *
 * `null` covers every refusal: a server that predates the route (rolling update:
 * web rolls before the API) answers 404, as does a project the caller cannot see;
 * a project past the server's ceiling answers 400 `schedule_too_large`; and any
 * other failure of an optimization must not fail the Schedule, since the full
 * walk is the authoritative read. Only a cancelled run is rethrown.
 */
export async function fetchScheduleBootstrap(
  projectId: string,
  signal?: AbortSignal,
): Promise<ApiTask[] | null> {
  try {
    const { data } = await apiClient.get<TaskScheduleBootstrap>('/schedule-tasks/', {
      params: { project: projectId },
      signal,
    });
    // `count` is `len(results)` on the server, so it cannot prove completeness; the
    // route answers the whole project or refuses (400/404), never a partial page.
    if (!Array.isArray(data?.results)) return null;
    return data.results.map(scheduleRowToApiTask);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/**
 * Projects whose cached `['tasks', id]` rows are the slim bootstrap projection, not
 * yet replaced by a full read (#3382). Keyed by project rather than by array
 * identity because a WebSocket splice or an optimistic write copies the array while
 * the rows inside stay slim. The queryFn sets it on a slim answer and clears it on
 * every full one, so it is always in step with the cached rows.
 */
const slimProjects = new Set<string>();

/**
 * Count of full reads that have completed per project. A bootstrap answer that
 * arrives after a full read finished (the count moved while it was in flight) is
 * dropped, so a slim write can never land on top of the full rows.
 */
const fullReads = new Map<string, number>();

/** Bootstrap reads in flight, so the Grid's several observers send one request. */
const bootstrapping = new Set<string>();

function markFullRead(projectId: string): void {
  slimProjects.delete(projectId);
  fullReads.set(projectId, (fullReads.get(projectId) ?? 0) + 1);
}

/** Map API rows to the cached `Task` shape, with WBS codes derived from tree position. */
function toScheduleTasks(apiTasks: ApiTask[]): Task[] {
  // Pass all tasks to the engine — _paintTaskAt skips bars for unscheduled
  // tasks (empty start/finish), and _updateProjectRange defaults to today
  // ±30 days when no task has dates yet.
  const rawTasks = apiTasks.map(mapTask);
  // Compute WBS display codes from tree position (parentId + sibling order)
  // rather than passing through wbs_path directly. This ensures codes are
  // always sequential and correct — including for tasks created in the UI
  // before wbs_path is assigned, or after indent/outdent operations.
  const wbsCodes = computeWbsCodes(rawTasks);
  return rawTasks.map((t) => ({ ...t, wbs: wbsCodes.get(t.id) ?? t.wbs }));
}

/**
 * Paint a cold cache from the slim bootstrap (#3382) while the full read runs.
 *
 * Writes only into an EMPTY cache, and only if no full read completed while the
 * bootstrap was in flight; otherwise the answer is dropped. Every refusal of the
 * route (404 on an older server, 400 past the ceiling) leaves the full read to
 * paint, exactly as before the route existed.
 */
async function paintFromBootstrap(queryClient: QueryClient, projectId: string): Promise<void> {
  const key = ['tasks', projectId];
  if (bootstrapping.has(projectId) || queryClient.getQueryData(key) !== undefined) return;
  bootstrapping.add(projectId);
  const readsBefore = fullReads.get(projectId) ?? 0;
  try {
    const slim = await fetchScheduleBootstrap(projectId);
    if (!slim || (fullReads.get(projectId) ?? 0) !== readsBefore) return;
    if (queryClient.getQueryData(key) !== undefined) return;
    slimProjects.add(projectId);
    queryClient.setQueryData(key, toScheduleTasks(slim));
  } finally {
    bootstrapping.delete(projectId);
  }
}

/** Projects with a hydration loop in flight, so several observers start only one. */
const hydratingProjects = new Set<string>();

/**
 * Delays before each hydration RETRY (#3382). The first attempt runs at once; a
 * failed one is retried after each delay in turn, then the loop stops and the
 * query's own error state (the hook's `error`) is what the surface shows. The
 * fallback poll (`refetchInterval`) is a full read too, so it still heals later.
 */
export const HYDRATION_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000];

/** Whether `projectId`'s cached task rows are still the slim bootstrap projection. */
export function isSlimScheduleCache(projectId: string | undefined): boolean {
  return projectId !== undefined && slimProjects.has(projectId);
}

/**
 * Replace a slim first paint with the full rows, retrying a failed read with backoff.
 *
 * Runs outside React so it neither restarts on a re-render nor stops when the
 * component that painted unmounts. `cancelRefetch: false` joins a read already in
 * flight (a WebSocket invalidation, the poll) instead of cancelling it.
 */
async function hydrateSlimTasks(queryClient: QueryClient, projectId: string): Promise<void> {
  if (hydratingProjects.has(projectId)) return;
  hydratingProjects.add(projectId);
  try {
    for (let attempt = 0; ; attempt++) {
      if (!slimProjects.has(projectId)) return;
      if (!queryClient.getQueryCache().find({ queryKey: ['tasks', projectId], exact: true }))
        return;
      await queryClient.refetchQueries(
        { queryKey: ['tasks', projectId], exact: true },
        { cancelRefetch: false },
      );
      // Settled (the full rows landed) or out of retries: stop without waiting.
      if (!slimProjects.has(projectId) || attempt >= HYDRATION_RETRY_DELAYS_MS.length) return;
      await new Promise((resolve) => setTimeout(resolve, HYDRATION_RETRY_DELAYS_MS[attempt]));
    }
  } finally {
    hydratingProjects.delete(projectId);
  }
}

// Large first-page size requested from the ScheduleFetchPagination override
// (issue 1519) by the page-number walk, which the dependencies read still uses.
// The server caps this at max_page_size=500; 200 keeps the first page cheap
// while collapsing a 1K-task project from ~20 pages to ~5.
const SCHEDULE_PAGE_SIZE = 200;

/**
 * Maximum page requests the schedule fetch keeps in flight at once (issue 2277).
 *
 * Pages 2..N have no cross-page dependency, so they were previously all fired
 * in one `Promise.all` — ~25 simultaneous XHRs for a project at the 5 000-task
 * `MC_TASK_CAP` ceiling, and again for the dependencies query. That burst does
 * not make the schedule arrive sooner (the browser queues past its per-origin
 * connection limit regardless) but it does starve every other request the page
 * needs to become interactive.
 *
 * Four is below the ~6 per-origin connection limit browsers apply on HTTP/1.1,
 * which leaves headroom for the dependencies query running alongside this one
 * and for the rest of the app's traffic. The cap is applied **per call** rather
 * than shared between the tasks and dependencies queries so neither is
 * head-of-line blocked behind the other; the worst case is 8 in flight from
 * this hook, against 25+ before.
 */
const SCHEDULE_FETCH_CONCURRENCY = 4;

/**
 * Fetch every page of a project-scoped list endpoint, requesting a large first
 * page and then fetching any remainder with a BOUNDED number of requests in
 * flight.
 *
 * The Gantt initial load once walked the DRF `next` cursor serially — one
 * awaited round trip per 50-row page (~20 for a 1K-task project), repaid on every
 * cache invalidation (issue 1519). With the client-tunable `page_size` exposed by
 * ScheduleFetchPagination, we pull page 1 at `SCHEDULE_PAGE_SIZE`, read `count` to
 * compute the full page set, then issue the remaining page requests concurrently.
 * Concurrency is capped at `SCHEDULE_FETCH_CONCURRENCY` (issue 2277) — the
 * unbounded `Promise.all` this replaced fired every remaining page at once.
 * Requesting them by explicit page number and concatenating in page order
 * preserves the server's result ordering.
 *
 * The full set is returned in one resolution — pages are deliberately NOT
 * streamed into the cache as they land. A partially-loaded task set does not
 * render an incomplete schedule, it renders a WRONG one: {@link computeWbsCodes}
 * numbers siblings by their index within the array it is given, so codes
 * renumber under the user as later pages arrive, and a task whose parent has not
 * loaded yet is unreachable from that walk entirely. Link criticality has the
 * same defect — it is derived in `useScheduleTasks` from whichever tasks are
 * currently loaded, so an edge between two critical tasks reads as non-critical
 * until both endpoints exist. Windowed/streamed fetch has to fix both first.
 */
async function fetchAllPagesParallel<T>(
  path: string,
  projectId: string,
  signal?: AbortSignal,
  /** The query param that scopes the list to the project. */
  scopeParam: 'project' | 'involves_project' = 'project',
): Promise<T[]> {
  // TanStack cancels a superseded run by aborting `signal`; forwarding it aborts the
  // in-flight requests, and the pre-request check makes mapWithConcurrency stop
  // claiming pages (a throw there fails the queue) so a cancelled run cannot keep
  // issuing the rest of its pages beside the fresh one (#4655).
  const { data: firstPage } = await apiClient.get<PaginatedResponse<T>>(path, {
    params: { [scopeParam]: projectId, page_size: SCHEDULE_PAGE_SIZE },
    signal,
  });
  const results: T[] = [...firstPage.results];
  const totalPages = Math.ceil(firstPage.count / SCHEDULE_PAGE_SIZE);
  if (totalPages <= 1) {
    return results;
  }
  const remainingPages = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
  const pages = await mapWithConcurrency(remainingPages, SCHEDULE_FETCH_CONCURRENCY, (page) => {
    signal?.throwIfAborted();
    return apiClient
      .get<PaginatedResponse<T>>(path, {
        params: { [scopeParam]: projectId, page_size: SCHEDULE_PAGE_SIZE, page },
        signal,
      })
      .then((response) => response.data.results);
  });
  // Concatenate in page order (mapWithConcurrency resolves in input order, and
  // remainingPages is ascending) so ordering matches a serial `next` walk exactly.
  for (const pageResults of pages) {
    results.push(...pageResults);
  }
  return results;
}

/**
 * Fetch tasks and dependency links for the Gantt view.
 *
 * Reads projectId from the `:projectId` path param (ADR-0030).
 * An explicit `projectId` argument overrides the URL param for cases
 * where the hook is used outside the project route (e.g. tests).
 *
 * `options.enabled` defaults to true and exists for surfaces that need the task
 * tree only on demand. The product backlog is one (#3035): it renders from its own
 * grooming payload, and pulls the full tree only when someone opens the
 * classification popover, whose subtree preview walks `parentId` links the backlog
 * payload does not carry. Fetching it eagerly there would be a multi-page tasks +
 * dependencies round trip on every backlog visit to serve a rare action.
 */
export function useScheduleTasks(
  projectId?: string,
  options?: UseScheduleTasksOptions,
): UseScheduleTasksResult {
  const paramId = useProjectId();
  const resolvedId = projectId ?? paramId;
  const enabled = (options?.enabled ?? true) && !!resolvedId;
  const bootstrap = options?.bootstrap ?? false;

  // Fallback polling is only needed when the live-update WebSocket is NOT
  // delivering events. When the socket is `live`, useProjectWebSocket
  // invalidates the tasks/dependencies caches on every mutation, so a 30 s
  // poll is waste (a full multi-page refetch at 0.5 Hz). Back the interval off
  // while live (120 s) rather than switching it off: a socket that is open but
  // dropping frames is still `live`, and the slow poll is what heals it (#2848).
  // Poll at 30 s while the socket is down (`reconnecting`/`stale`/`failed`) or
  // before it has opened (`connecting`).
  // A caller the socket refuses by role (`refused`) has no live channel at all, so
  // it polls too — on the relaxed read-only interval, not every 30 s (#4375).
  const wsState = useWsConnectionStore((s) => s.state);
  const fallbackInterval = fallbackPollInterval(wsState);

  const queryClient = useQueryClient();
  const tasksQuery = useQuery({
    queryKey: ['tasks', resolvedId],
    queryFn: async ({ signal }) => {
      // Always the full rows. The slim first paint (#3382) is a separate write that
      // a `bootstrap: true` caller races against this read (`paintFromBootstrap`),
      // so the first observer to mount — often the shell's command palette, not the
      // Schedule — cannot decide whether the Schedule paints early.
      // Fetch every task — a single default page would silently cap the Gantt
      // at 50. Walk the keyset cursor (#3381) so no page pays an OFFSET.
      // `enabled: !!resolvedId` guarantees resolvedId is defined here.
      const allApiTasks = await fetchAllTasksKeyset(resolvedId!, signal);
      markFullRead(resolvedId!);
      return toScheduleTasks(allApiTasks);
    },
    enabled,
    // WebSocket invalidations (useProjectWebSocket) handle live updates while
    // the socket is healthy. The fallback runs at 30 s when the socket is down
    // and at a slow 120 s while live, so a silently degraded socket self-heals.
    refetchInterval: fallbackInterval,
  });

  // Hydrate the slim first paint with the full rows (#3382). Read during render, not
  // stored: the queryFn updates the set before it resolves, so the set and the
  // cached rows change in the same render.
  const isSlim = tasksQuery.data !== undefined && isSlimScheduleCache(resolvedId);
  useEffect(() => {
    if (!isSlim || !resolvedId) return;
    void hydrateSlimTasks(queryClient, resolvedId);
  }, [isSlim, queryClient, resolvedId]);
  // Only the Schedule and the Grid paint early from the bootstrap.
  useEffect(() => {
    if (!bootstrap || !enabled || !resolvedId) return;
    void paintFromBootstrap(queryClient, resolvedId);
  }, [bootstrap, enabled, queryClient, resolvedId]);

  const linksQuery = useQuery({
    queryKey: ['dependencies', resolvedId],
    queryFn: async ({ signal }) => {
      // Fetch all pages — a single GET would cap at PAGE_SIZE=50 dependencies,
      // silently dropping arrows and CPM edges on projects with >50 deps. Mirror
      // the tasks query: request a large first page, then fetch the remainder in
      // parallel (issue 1519) instead of walking the `next` cursor serially.
      // `enabled: !!resolvedId` guarantees resolvedId is defined here.
      const allDeps = await fetchAllPagesParallel<ApiDependency>(
        '/dependencies/',
        resolvedId!,
        signal,
        // Both directions: `project` matches the predecessor's project only, so a
        // link from another project into this one was never returned (#5462).
        'involves_project',
      );
      return mapProjectDependencies(allDeps, resolvedId!);
    },
    enabled,
    // Another project's dates go stale with the tasks when the socket is not
    // delivering, so they are polled with them. A list without any needs no poll.
    refetchInterval: (query) =>
      holdsOtherProjectDates(query.state.data) ? fallbackInterval : false,
  });

  // ADR-1197 D4 — the read-only demo's preview overlay. Laid over the query's data
  // rather than written into the cache: the cache stays truthful to the server, and a
  // refetch (or the mutation's own rollback) can never erase the bar the visitor just
  // dropped. Applied HERE, after the queryFn's `computeWbsCodes` pass, so it can only
  // ever touch date VALUES — never row order, parentage or WBS numbering, which are
  // derived from sibling index. On every normal install the map is empty and this is a
  // size check.
  const demoOverlay = useDemoOverlayStore((s) => s.entries);
  // A caller that did not opt into the bootstrap never sees a slim row: until the
  // full rows land it reads "still loading", exactly as before #3382. A slim row
  // omits 66 of the list's fields (notes, can_edit, blockers, ranks, custom fields,
  // baselines...), and a surface that seeds a draft or a sort from one would show,
  // or write back, the omitted default.
  const hideSlim = isSlim && !bootstrap;
  const visibleData = hideSlim ? undefined : tasksQuery.data;
  const tasks = useMemo(
    () => applyDemoOverlay(visibleData, demoOverlay),
    [visibleData, demoOverlay],
  );

  // Derive link criticality from the endpoint tasks: a dependency edge is on the
  // critical path when both its predecessor and successor are critical tasks.
  // (The API has no per-dependency is_critical field — criticality lives on the
  // task. Without this the Gantt rendered every critical-path arrow as
  // non-critical, since the old code read a field that never existed.)
  const links = useMemo(() => {
    const rawLinks = linksQuery.data?.filter((l) => l.externalPredecessor === undefined);
    if (!rawLinks) return undefined;
    if (!tasks) return rawLinks;
    const criticalTaskIds = new Set(tasks.filter((t) => t.isCritical).map((t) => t.id));
    return rawLinks.map((l) => ({
      ...l,
      isCritical: criticalTaskIds.has(l.sourceId) && criticalTaskIds.has(l.targetId),
    }));
  }, [linksQuery.data, tasks]);
  const externalLinks = useMemo(
    () => linksQuery.data?.filter((l) => l.externalPredecessor),
    [linksQuery.data],
  );

  const linksStatus: 'loading' | 'error' | undefined =
    linksQuery.data !== undefined || !enabled
      ? undefined
      : linksQuery.isError
        ? 'error'
        : 'loading';
  const { refetch: refetchLinks } = linksQuery;
  const retryLinks = useCallback(() => void refetchLinks(), [refetchLinks]);

  return {
    tasks,
    links,
    externalLinks,
    linksStatus,
    retryLinks,
    // While hidden, a non-bootstrap caller reads "loading" — unless the hydration read
    // failed and is not being retried right now, when it reads the error instead.
    isLoading:
      tasksQuery.isLoading ||
      // A bootstrap caller draws its bars without waiting for the dependencies walk
      // (#3382) and reads `linksStatus` for the links.
      (!bootstrap && linksQuery.isLoading) ||
      (hideSlim && (!tasksQuery.isError || tasksQuery.isFetching)),
    // A failed walk must not blank a bootstrap caller's bars.
    error: tasksQuery.error ?? (bootstrap ? null : linksQuery.error),
    isSlim,
    /** Epoch ms the tasks query last fetched successfully (0 if never). */
    dataUpdatedAt: tasksQuery.dataUpdatedAt,
  };
}
