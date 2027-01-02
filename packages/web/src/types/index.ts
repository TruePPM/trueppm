// Hand-authored domain types not covered by the OpenAPI-generated output.
// Update when API schema changes, then verify against generated src/api/types.ts.

import type { CapacitySource } from '@/features/resource/resourceUtils';
import type { ExternalLinkStatus } from '@/lib/linkStatus';
import type { HealthBand } from '@/lib/healthBand';

// Re-export so consumers can pull the union from '@/types' alongside Task.
export type { ExternalLinkStatus };

export type HealthState = 'on-track' | 'at-risk' | 'critical' | 'unknown';

export type LinkType = 'FS' | 'SS' | 'FF' | 'SF';
// 5-column board model (issues #177/#178). BACKLOG and REVIEW are new values;
// ON_HOLD is kept for migration compatibility and maps to BACKLOG in the default config.
export type TaskStatus =
  | 'BACKLOG'
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'REVIEW'
  | 'ON_HOLD'
  | 'COMPLETE';
export type ZoomLevel = 'day' | 'week' | 'month' | 'quarter' | 'year';

export type TaskReadiness = 'idea' | 'estimated' | 'ready' | 'baselined';

/**
 * What wrote a task row (ADR-0786, #2730). Mirrors the API's `TaskSource`
 * choices — only bulk row-writing origins get a value of their own; anything a
 * person typed a row at a time is `'hand'`.
 */
export type TaskSourceKind =
  | 'hand'
  | 'template'
  | 'seed_import'
  | 'csv_import'
  | 'msproject_import'
  | 'jira_import'
  | 'paste';

/** Work-item taxonomy (ADR-0105 / #363; tech_debt added ADR-0178 / #1076). */
export type TaskType = 'epic' | 'story' | 'task' | 'bug' | 'spike' | 'tech_debt';

/** A descriptive label saying which way of working a task's subtree follows (ADR-0036, ADR-1794).
 *  It gates nothing. Distinct from `deliveryMode`, which selects *how* the work executes.
 *  `hybrid` is stored and accepted but no picker offers it. */
export type GovernanceClass = 'gated' | 'flow' | 'hybrid';

/** How a task is executed, rolled up, and estimated (ADR-0036 / #407). Drives
 *  the rollup engine's percent-complete interpretation (#408): WATERFALL = explicit
 *  percent, SCRUM = story-point burndown, KANBAN = item throughput, MILESTONE = gate. */
export type DeliveryMode = 'waterfall' | 'scrum' | 'kanban' | 'milestone';

/** A delivery mode a task of work can carry. A milestone is a gate, not a mode of work. */
export type WorkMode = Exclude<DeliveryMode, 'milestone'>;

/** How the server works out a row's percent complete. `mixed` is a phase only. */
export type RollupBasis = 'entered_percent' | 'burndown' | 'throughput' | 'gate' | 'mixed';

/** Definition-of-Ready signal for a backlog story (ADR-0105 / #731). Distinct from
 *  the computed board `readiness` chip — this is the PO's stored grooming intent. */
export type DorState = 'idea' | 'refine' | 'ready';

/** Prioritization scoring model for a project's product backlog (ADR-0105 / #922).
 *  `none` hides the scoring surface (pure manual drag). */
export type PrioritizationModel = 'none' | 'wsjf' | 'rice' | 'value_effort';

/** A single first-class acceptance criterion (ADR-0105 / #493). The `metBy`/`metAt`
 *  review trail is exposed as an attribution name only (never a raw user id). */
export interface AcceptanceCriterion {
  id: string;
  text: string;
  given?: string;
  when?: string;
  // Gherkin "then" clause. NOT named `then` on purpose: an object with a `then`
  // property is treated as a thenable by the Promise-resolution procedure, and
  // these objects are returned from async mappers (createCriterion/updateCriterion).
  thenClause?: string;
  met: boolean;
  position: number;
  metByName?: string | null;
  metAt?: string | null;
}

/**
 * Sprint scope-change decision status (ADR-0102 §1, `ScopeChangeStatus`).
 *
 * Lowercase wire strings (plain CharField, no generated Enum component — see
 * the backend contract). `pending` = injected mid-sprint, visible but excluded
 * from commitment/burndown until a team-owned actor accepts or rejects it.
 */
export type ScopeChangeStatus = 'pending' | 'accepted' | 'rejected' | 'recorded' | 'reverted';

export interface TaskAssignee {
  resourceId: string;
  name: string;
  units: number;
  /** Absent on a payload that predates the field; read it as a person. */
  kind?: import('@/api/types').ResourceKind;
}

/**
 * A colored task label (ADR-0400, #1089). `color` is a stable categorical enum
 * KEY (`slate`/`teal`/…), never a hex — mapped to theme-aware AA tokens via
 * `labelTokenStyle` (`@/lib/labelColors`). Nested read-only on the task; writes
 * go through the idempotent attach/detach endpoints, never a task PATCH.
 */
export interface TaskLabel {
  id: string;
  name: string;
  color: string;
  /** Palette order; the pill row and legend sort by it. */
  position?: number;
}

/** A person-typed custom-field value — mirrors the assignee avatar shape (#2143). */
export interface CustomFieldPersonValue {
  id: string;
  name: string;
  initials: string;
}

/**
 * One resolved custom-field value as it appears in a task's `customFields` map.
 * The concrete type follows the field's `fieldType` (see ProjectCustomField):
 * string for text / single-select option key / ISO date, number, boolean,
 * string[] for multi-select option keys, or a person object for USER fields.
 */
export type CustomFieldValue = string | number | boolean | string[] | CustomFieldPersonValue;

export interface Task {
  id: string;
  wbs: string;
  name: string;
  /** ISO date string — `max(planned_start, scheduled_start)` (ADR-0752), or
   * `scheduled_start` alone for done work whose `planned_start` is past its
   * finish. CPM
   * fills in `scheduled_start` (the task's SPAN start) for every task, so
   * this is rarely empty in production — it's "where the bar paints", not
   * "what the PM committed to". Use `plannedStart` to check whether the PM
   * has actually committed a date. Distinct from the server's `early_start`,
   * which names the *remaining-work window* for an in-progress task and is
   * NOT what the bar draws from — see `deriveBarGeometry`. */
  start: string;
  /** ISO date string. Always identical to the server's `early_finish` AND
   * `scheduled_finish` (ADR-0752) — remaining work ends when the task ends,
   * so there is exactly one finish date regardless of which vocabulary names
   * it. */
  finish: string;
  /** Working days of REMAINING work (ADR-0752) — `duration` minus what
   * `progress` has consumed. Drives the schedule drawer's "Nd left" duration
   * qualifier chip (rule 276). Null when the task carries no CPM output yet. */
  remainingDuration?: number | null;
  /** ISO date string — the PM-committed start (SNET constraint). Distinct
   * from `start`: CPM auto-computes `early_start` for every task it
   * processes, so `start` is rarely empty in production. `plannedStart`
   * stays null until a PM (or a drag-to-promote gesture) sets a date.
   * The Unscheduled gutter filter (#317) uses this. */
  plannedStart?: string | null;
  /** ISO date string — the start-no-earlier-than date the server schedules this
   * task with (wire `effective_start_floor`): `plannedStart`, else the start of
   * the sprint it is in (ADR-0168). The drag preview floors a task it pulls
   * earlier at this. Never drawn: a sprint floor is not a committed date. */
  effectiveStartFloor?: string | null;
  duration: number;
  /**
   * Unit this task's duration is entered and displayed in (#2975).
   * Presentation only — `duration` above is always working days, because the
   * scheduling engine is integer-days end to end (ADR-0132).
   */
  durationUnit?: 'days' | 'hours';
  /**
   * What this row IS, as declared by its author (#2950) — as opposed to
   * `isSummary`, which the server derives from structural child count.
   *
   * Governs rendering, board grouping, creation affordances and vocabulary, and
   * nothing else. The derived fact still wins for every computation: declared
   * `work` that has children is a container for the math, and the server returns
   * `409` rather than storing a declaration it will contradict.
   */
  structureRole?: 'work' | 'container' | 'milestone';
  /**
   * Status and estimate this row had before it became a container — parked, not
   * cleared, and restored if it loses its last child. Server-managed and
   * read-only: a writable `ownEstimate` would let a client resurrect a stale
   * number over a live rollup.
   */
  ownStatus?: string | null;
  ownEstimate?: number | null;
  /**
   * True while `duration` is a server default nobody chose: a bulk create sent the
   * row without one (#2760). Server-computed; false on a phase and a milestone.
   * Undefined on an optimistic row the server has not answered for yet.
   */
  durationIsPlaceholder?: boolean;
  /**
   * True when this row became a container by GAINING A CHILD rather than by
   * declaration (#2950). Drives the one-time conversion notice, and is why the
   * reverse is safe to automate — a declared phase is never silently reverted.
   */
  autoContainer?: boolean;
  /** 0–100 */
  progress: number;
  parentId: string | null;
  isCritical: boolean;
  isComplete: boolean;
  isSummary: boolean;
  isMilestone: boolean;
  /**
   * Which edge of its shown day a milestone's diamond sits on (#4079). The
   * engine treats a milestone as an instant; {@link start} is only the day it is
   * shown on. `true` = the END of that day (it follows work: `A(Mon..Fri) -FS->
   * M` shows M at the close of Friday, right where A's bar ends); `false`/absent
   * = the start of it (held by a floor). Read through `milestoneX`, never
   * branched on ad hoc, so every x-position of a diamond agrees.
   */
  milestoneAtDayEnd?: boolean;
  /**
   * Server-computed "phase" verdict (ADR-0293, epic #1752, #1753): a
   * non-subtask task with at least one structural (non-subtask) child.
   * Distinct from {@link isSummary} (true for ANY child, including a
   * drawer-added subtask, ADR-0060 #308) — a leaf-with-subtasks is
   * `isSummary && !isPhase`. `undefined` on payloads from a server that
   * hasn't shipped #1753 yet; callers should derive the same answer via
   * `isPhaseTask()` (`@/lib/isPhaseTask`) rather than reading this field
   * directly.
   */
  isPhase?: boolean;
  /**
   * Program schedule view only (ADR-0182, issue 1118): this row is a task in a
   * member project the viewer cannot access, redacted to the ADR-0120 D5
   * ExternalTaskCard shape. The renderer paints it muted/hatched and the
   * program page shows only the minimal hover card — never description,
   * assignee, status, or points. `undefined`/`false` everywhere else.
   */
  isExternal?: boolean;
  /**
   * Program schedule view only: the lane of a member project the viewer cannot open.
   * Not {@link isExternal}, which would hatch the lane's bar as a redacted task.
   */
  isLaneClosed?: boolean;
  status: TaskStatus;
  /**
   * Provenance of {@link status} (#3531): `'derived'` = rolled up from the
   * row's leaf descendants (read-only, show the rolled-up treatment),
   * `'none'` = an empty container with no status (render an em dash), and
   * `'committed'` = a leaf's own value. `undefined` on payloads from a server
   * that predates the field. Surfaces gate on this, never on `isPhase`.
   */
  statusSource?: 'derived' | 'none' | 'committed';
  /** Leaves the derived status was read from; `0` when {@link statusSource} is `'none'`. */
  statusRollupCount?: number;
  /**
   * Named board lane *within* {@link status} (#2967) — a second axis, never a
   * sixth status. Empty string (or a key no longer configured) resolves to the
   * column's first lane; see `features/board/statusLanes.ts`. Presentation only:
   * nothing in scheduling, rollup, export or burndown reads it.
   */
  boardLane?: string;
  /**
   * Server-derived edit/delete capability for the requesting user (ADR-0133, 1144).
   * The drawer gates its write controls off these instead of re-deriving a client
   * rule that drifts from the server (Scheduler / Member-own / PO-facet cases).
   * Wire keys are snake_case `can_edit` / `can_delete`, mapped in `mapTask`.
   * `undefined` on WebSocket-synced rows that predate the field and on optimistic
   * local creates — callers fall back to `canEditTask(role)` (`task.canEdit ?? …`).
   */
  canEdit?: boolean;
  canDelete?: boolean;
  /**
   * Server-derived estimate-write capability (ADR-0743, #2596). Wire key
   * `can_edit_estimates`, mapped in `mapTask`.
   *
   * Distinct from `canEdit`: under `estimation_mode = 'pm_only'` a Team Member may
   * edit the task but not its three-point estimates, which `canEdit` alone cannot
   * express. Gate estimate inputs off this rather than re-deriving
   * `mode === 'pm_only' && !userIsScheduler` — that derivation was the *only*
   * enforcement before #2596, and a disabled input is not an authorization control.
   * `undefined` on rows that predate the field; callers fall back to the mode check.
   */
  canEditEstimates?: boolean;
  /**
   * Server-derived time-log verdict (ADR-0185 §3), wire key `can_log_time`. A Member may
   * log against any task on a project they belong to, so this is NOT `canEdit`. Gate the
   * "Log time" affordance off it; `undefined` (pre-field rows) fails closed.
   */
  canLogTime?: boolean;
  /** Agent-task fields (ADR-1485 child 14); wire keys snake_case, mapped in `mapTask`. */
  executorKind?: 'human' | 'agent';
  agentState?: '' | 'queued' | 'running' | 'done' | 'needs_review' | 'refused';
  agentRefusalReason?: string;
  onBehalfOf?: number | null;
  /**
   * CPM `early_start` — the REMAINING-work start (ADR-0752), as `YYYY-MM-DD`.
   * Equal to the span start ({@link start}) for a not-started task; later than it
   * for an in-progress one. The server counts working days toward a written
   * `planned_finish` from this date, so a resize reads it through `resizeCountStart` and
   * `resizedDurationDays` (`features/schedule/resizeDuration`, #4896). Never
   * a geometry input — the bar paints from the span. `undefined` when the payload
   * carried no CPM dates.
   */
  remainingStart?: string;
  /**
   * Sprint sovereignty (#2984). Wire key `dates_locked_by_sprint`, mapped in
   * `mapTask`. `true` when the task has no `planned_start`, is `BACKLOG` status, and
   * belongs to a PLANNED or ACTIVE sprint: the server refuses any write that sets
   * `planned_start` or `planned_finish` on it, for every role. Committed
   * (non-BACKLOG) sprint tasks and already-dated tasks are unaffected. `undefined` on rows that predate the field.
   */
  datesLockedBySprint?: boolean;
  /** ISO date string — when work actually began (ADR-0023). Auto-recorded on the
   *  IN_PROGRESS transition, user-editable from the drawer's Actual dates section
   *  (ADR-1153). Frequently absent on a COMPLETE task and that is **by design**: a
   *  card taken straight to done never recorded a start, and the CPM pass derives
   *  the span backward from {@link actualFinish} (ADR-0136). Never render a missing
   *  value as an error or an incomplete state. */
  actualStart?: string;
  /** ISO date string — when work actually finished (ADR-0023). Auto-recorded on the
   *  REVIEW and COMPLETE transitions (ADR-1153), user-editable from the drawer.
   *  Load-bearing: the engine reads a non-null value as "complete" and PINS the
   *  task's schedule placement to it (ADR-0132/0136), so downstream forecasts depend
   *  on it. The server refuses to set it on a task not in review or complete. */
  actualFinish?: string;
  /** actual_finish vs the active baseline finish, in working time (#4203); positive = late */
  scheduleVarianceDays?: number | null;
  /**
   * Server-computed forecast finish vs the active baseline finish, in working
   * time (#4203); positive = late, null when either date is missing. `undefined`
   * when the payload did not carry it (an older server, or after a CPM delta
   * splice moved the finish) — read it through `baselineFinishVariance()`, which
   * falls back to the shown-day difference.
   */
  baselineFinishVarianceDays?: number | null;
  baselineStart?: string;
  baselineFinish?: string;
  /**
   * Soft deadline (#690, ADR-1049 §2) — the date the PM committed to, as
   * `YYYY-MM-DD`, or null for none. An annotation: the scheduler never reads it,
   * so it does not move `finish` or float. `undefined` when the payload predates
   * the field.
   */
  deadline?: string | null;
  /**
   * Freshness signal (ADR-0143, issue 740): ISO timestamp of the most recent
   * non-deleted note on this task, or null when the task has no notes.
   * Surfaced on the board card face and the schedule row. Annotation-backed —
   * `undefined` on payloads that predate the field.
   */
  latestNoteAt?: string | null;
  /** Resource assignments from TaskResource */
  assignees: TaskAssignee[];
  /** `Task.assignee` user id; used to find the rows a load change can move (#4950). */
  assigneeId?: string | null;
  /**
   * Colored labels attached to this task (ADR-0400, #1089). Read-only pills on
   * board cards + the schedule drawer; empty when none. Nested from
   * `TaskSerializer.labels`, mapped in `mapTask`. `undefined` on payloads that
   * predate the field (older WS rows / optimistic local creates).
   */
  labels?: TaskLabel[];
  /**
   * What wrote this row (ADR-0786, #2730) — a template, an import, a paste, or a
   * person. `'hand'` on everything typed one row at a time, which is also the
   * value every row created before the field shipped reports.
   */
  sourceKind?: TaskSourceKind;
  /** ISO date-time a machine wrote this row; absent on hand-authored rows. */
  seededAt?: string;
  /** ISO date-time of the last human-caused write; absent if nobody has touched it. */
  editedAt?: string;
  /**
   * The server's verdict: machine-written and never touched by a person since.
   * Drives the seeded-row tick in the outline margin and the "Delete untouched
   * rows (N)" offer. Read this rather than re-deriving it from `seededAt` /
   * `editedAt` — that predicate decides what gets deleted and lives server-side
   * on purpose. Note it carries no time window; the seven-day offer applies the
   * window itself.
   */
  isUntouchedSeed?: boolean;
  /**
   * What "Delete untouched rows (N)" would remove right now: untouched, inside the
   * sweep's seven-day window, and not held back because it sits above a surviving
   * row. Server-derived from the sweep's own functions; the banner counts this, not
   * `isUntouchedSeed`.
   */
  isDeletableUntouchedSeed?: boolean;
  /**
   * ISO date-time when the task entered its current status column.
   * Used to compute the board card's dwell line ("3d in this column · 72% done").
   * Absent until the API backfills the field (issue #130).
   */
  statusEnteredAt?: string;
  /**
   * Integer priority rank within the project — drives default sort order on
   * the board. Lower number = higher priority. Absent until API is wired (issue #130).
   */
  priorityRank?: number;
  /** Three-point PERT estimate fields (issue #141). All three must be set for MC. */
  optimisticDuration?: number | null;
  mostLikelyDuration?: number | null;
  pessimisticDuration?: number | null;
  /** Approval state in suggest_approve mode; null in open/pm_only modes. */
  estimateStatus?: 'pending' | 'accepted' | null;
  /** Total float in working days from CPM; negative = days behind a deadline. Absent until CPM runs. */
  totalFloat?: number | null;
  /**
   * Free float in working days from CPM — how far this task can slip before it
   * delays its own successors, as opposed to {@link totalFloat}, which measures
   * the slip the *project finish* absorbs. Free float is therefore ≤ total float
   * for any task with a successor, and equal to it for a task with none; when a
   * missed deadline makes total float negative, free float is 0.
   * Absent until CPM runs.
   */
  freeFloat?: number | null;
  /**
   * ISO date string — CPM late finish from the last server pass. Absent until
   * CPM runs. Surfaced (issue #1493) so the in-browser drag-preview worker can
   * compute the "CP-flip" critical-path badge against real float instead of a
   * `baselineFinish`/`finish` proxy — do not use this for anything but that
   * preview; the server `isCritical` flag remains the source of truth for the
   * committed schedule.
   */
  lateFinish?: string;
  /** Computed readiness state for board cards (issue #179). */
  readiness?: TaskReadiness;
  /** Count of live incoming dependency edges (board batch 3, ADR-0035). */
  predecessorCount?: number;
  /** True when any predecessor is not COMPLETE (board batch 3, ADR-0035). */
  isBlocked?: boolean;
  /**
   * Human blocker flag (ADR-0124) — distinct from {@link isBlocked}
   * (dependency-readiness). `blockedReason` is the flag of record (non-empty ⇒
   * flagged) and is read-gated server-side, so it is `undefined` for viewers who
   * may not read it (the privacy signal). `blockedAgeSeconds != null` is the
   * team-visible "is flagged" test; the rest are team-visible triage signals.
   */
  blockedReason?: string;
  blockerType?: string;
  blockingTask?: string | null;
  blockingTaskDetail?: { id: string; shortId: string; title: string } | null;
  blockedSince?: string | null;
  blockedBy?: { id: string; username: string } | null;
  blockedAgeSeconds?: number | null;
  /**
   * Progressive-disclosure signals (#2317, ADR-0605) — whether the task has any
   * live task-relations / a recurrence rule. Server-annotated so the drawer can
   * collapse those two Details sections when empty without firing their lazy
   * queries. `hasRecurrence` is true only for a recurrence *template* (the rule
   * owner), not for the occurrences it generates.
   */
  hasRelatedLinks?: boolean;
  hasRecurrence?: boolean;
  /** The recurring task that generated this row; null on every other row (#4503). */
  recurrenceTemplateId?: string | null;
  /** Count of active linked risks (OPEN + MITIGATING; board batch 3, ADR-0035). */
  linkedRisksCount?: number;
  /** Max(probability * impact) across active linked risks; null when none. */
  linkedRisksMaxSeverity?: number | null;
  /**
   * At-a-glance external-link rollup (issue 767, ADR-0155): count of the task's live
   * external links and the worst status across them (null when count is 0).
   * Absent on tasks serialized off the annotated list queryset.
   */
  externalLinkSummary?: { count: number; worstStatus: ExternalLinkStatus | null };
  /**
   * Server-owned per-task Schedule Performance Index = earned% / planned% from the
   * active baseline (#990, ADR-0115). Null when no active baseline is annotated or
   * the task has not started per baseline. The board renders this; it no longer
   * derives SPI from baseline dates in the browser.
   */
  spi?: number | null;
  /** Server-owned SPI threshold band — on_track / at_risk / behind, or null (#990). */
  spiBand?: 'on_track' | 'at_risk' | 'behind' | null;
  /**
   * Server-owned 'stalled' verdict (#992): the task has sat in its current status
   * for more than 3 days and is not yet complete. The board renders this instead of
   * re-deriving the policy from statusEnteredAt.
   */
  isStalled?: boolean;
  /** Server-owned raw dwell fact — full days in the current status column (#992). Null when never stamped. */
  dwellDays?: number | null;
  /** Cost Performance Index = EV / AC. Null until cost data is available (board batch 4). */
  cpi?: number | null;
  /** Total planned cost (Budget at Completion). Null until cost data is available (board batch 4). */
  budgetAtCompletion?: number | null;
  /** Actual cost incurred to date. Null until cost data is available (board batch 4). */
  actualCost?: number | null;
  /**
   * True when the owner's units on any one day across active tasks for this project
   * exceed their capacity on this project — the roster's `units_override` when one is
   * set, else the resource's `max_units`, else 1.0 when nothing links the owner to a
   * resource, capped on each day it covers by the owner's workspace availability
   * baseline. The owner is the person linked to `assignees[0]` (the server orders
   * assignments so its first row is this one); only a task with no assignment falls
   * back to the `Task.assignee` FK. Server-owned; never re-derive it client-side.
   */
  assigneeIsOverallocated?: boolean;
  /**
   * True only when `assigneeIsOverallocated` is true and part of the load on an
   * over-capacity day is an estimate: an open task assigned to them with no tracked
   * units, counted full-time. An estimated task on some other date does not set it.
   */
  assigneeLoadIncludesEstimate?: boolean;
  /** Monotonically increasing version counter — used for optimistic locking on phase reorder. */
  serverVersion?: number;
  /**
   * Sprint membership: when set, the task is committed to a sprint and is treated
   * as scheduled — it must not appear in the Schedule view's Unscheduled gutter
   * (issue #317). Null/undefined for tasks not assigned to a sprint.
   */
  sprintId?: string | null;
  /**
   * Sprint scope-injection pending-acceptance flag (ADR-0102 §1).
   *
   * `true` ⇔ the task was linked to its ACTIVE sprint post-activation and has
   * not yet been accepted into the commitment — it is visible on the board but
   * excluded from `committed_points`/burndown. Read-only: the only way to clear
   * it is the accept/reject endpoints (a contributor cannot self-accept by
   * PATCHing the field). Wire key is snake_case `sprint_pending`; mapped to
   * this camelCase field in `mapTask`. Absent/false for non-pending tasks. */
  sprintPending?: boolean;
  /** Original sprint commitment estimate in story points. Null for non-agile tasks. */
  storyPoints?: number | null;
  /**
   * Live remaining-effort signal for sprint burndown (issue #366).
   * Auto-set to 0 on COMPLETE; restored from storyPoints on reopen.
   * Null means fall back to storyPoints in burndown math.
   */
  remainingPoints?: number | null;
  /**
   * Long-form description / notes. Maps to the API's `Task.notes` field.
   * Empty string when unset (ADR-0048). Read by the task create/edit modal
   * (#305) for the description textarea; not displayed elsewhere on board cards.
   */
  notes: string;
  /** True for tasks created via the drawer subtask action (ADR-0060 #308). */
  isSubtask?: boolean;
  /**
   * The row is the slim Schedule bootstrap projection (#3382): omitted fields, the
   * edit verdicts among them, are unknown rather than empty.
   */
  isSlim?: boolean;
  /**
   * Raw 8-hex-digit project-scoped sequence (ADR-0016 / issue #50) — the stored
   * identity. **Do not render it**: it reads as an internal identifier
   * (`00000008`, `0000000A`) rather than "the eighth task" (#2430). Use
   * `qualifiedId` (preferred) or `shortIdDisplay`, both server-formatted.
   */
  shortId?: string;
  /** Server-formatted compact task reference, e.g. `"T-8"` (#2430). */
  shortIdDisplay?: string;
  /**
   * Server-formatted project-qualified task reference, e.g. `"ENG-2026-T-8"` —
   * honoring the project code Settings → General promises prefixes task IDs.
   * Falls back to the compact form when the project has no code (#2430,
   * ADR-1237).
   */
  qualifiedId?: string;
  /** Sprint scope-change audit rows — populated when subtasks are added to an in-sprint task (ADR-0060). */
  sprintScopeChanges?: Array<{
    /** ADR-0102: scope-change row id — targets the single accept/reject
     *  endpoints. Absent on rows from legacy payloads. */
    id?: string;
    subtaskName: string;
    /** ADR-0101: forward-looking name (generalized beyond subtasks). */
    itemName: string;
    addedByName: string | null;
    addedAt: string;
    /** ADR-0101: does this late addition threaten the Sprint Goal? */
    goalImpact: boolean;
    /** ADR-0102: decision status of this scope change. `pending` until a
     *  team-owned actor accepts (joins commitment) or rejects (removes).
     *  Optional in the type so legacy fixtures need not set it; `mapTask`
     *  defaults absent rows to `'accepted'`. */
    status?: ScopeChangeStatus;
  }>;
  /**
   * Sprint→milestone rollup payload (ADR-0074). Populated only on milestone
   * tasks with at least one live targeting sprint; `null` for non-milestones
   * and for milestones without sprint links. When `rollup_basis === 'none'`
   * the manual `percent_complete` value still applies; the UI surfaces no
   * lock chrome in that case.
   */
  milestoneRollup?: MilestoneRollup | null;
  // ── Product backlog & scoring (ADR-0105) ──────────────────────────────────
  /** Work-item type. Absent on legacy payloads → treat as 'task'. */
  taskType?: TaskType;
  /** Governance overlay for this task's subtree. Absent on legacy payloads → 'flow'. */
  governanceClass?: GovernanceClass;
  /** Execution / rollup mode for this task. Absent on legacy payloads → 'waterfall'. */
  deliveryMode?: DeliveryMode;
  /**
   * Whether this task took its `governanceClass` from its parent rather than
   * declaring its own (#2736). Read-only and server-derived — a client value
   * can contradict `governanceClass`, so the serializer never accepts it.
   *
   * `false` means an explicit override, which is what the classification
   * cascade preserves by default and counts in its "N overrides kept" line.
   * Absent on legacy payloads → `true` (the model default). Only this axis
   * carries the bit; `deliveryMode` has no equivalent, which is why an
   * override count is computable for one axis and not the other.
   */
  parentGovernanceInherited?: boolean;
  /** Parent epic id (grouping parallel to the WBS), or null when ungrouped. */
  parentEpic?: string | null;
  /** Definition-of-Ready signal set by the PO; field is `dor` to avoid the
   *  collision with the computed `readiness` board chip. */
  dor?: DorState;
  /** Within-sprint execution order (#365); null outside a sprint. */
  sprintRank?: number | null;
  /** First-class acceptance criteria (read-only nested; write via the criteria API). */
  acceptanceCriteria?: AcceptanceCriterion[];
  /** Computed prioritization score under the project's active model; null when unscored. */
  score?: number | null;
  /** Acceptance-criteria meter: met / total. */
  acMet?: number;
  acTotal?: number;
  /** Definition-of-Ready blocker codes; empty ⇒ the story may be marked ready. */
  dorBlockers?: string[];
  // ── Scoring-model inputs (ADR-0105 / #922; surfaced by the grooming drawer #1043) ──
  // Per-model raw inputs the PO edits; the computed `score` above is derived from
  // these server-side. Each set is independent so switching the project model is
  // non-destructive. Null/undefined until the PO sets a value.
  /** WSJF: cost-of-delay numerator components + job-size denominator. */
  businessValue?: number | null;
  timeCriticality?: number | null;
  riskReduction?: number | null;
  jobSize?: number | null;
  /** RICE: reach × impact × confidence ÷ effort. */
  reach?: number | null;
  impact?: number | null;
  confidence?: number | null;
  effort?: number | null;
  /** Value/Effort: value ÷ effort_estimate. */
  value?: number | null;
  effortEstimate?: number | null;
  /**
   * Per-task custom-field values keyed by ProjectCustomField id (#2143/#2144).
   * Only populated fields appear; unset fields are omitted. Rendered on the board
   * card for fields flagged `showOnCard`. Absent on legacy/WS/optimistic rows.
   */
  customFields?: Record<string, CustomFieldValue>;
}

/** Estimation governance mode on Project (issue #141 / ADR-0032). */
export type EstimationMode = 'open' | 'suggest_approve' | 'pm_only';

export interface TaskAssignment {
  id: string;
  resourceId: string;
  resourceName: string;
  /** Absent on a payload that predates the field; read it as a person. */
  resourceKind?: import('@/api/types').ResourceKind;
  /** Decimal allocation: 1.0 = 100% */
  units: number;
}

export interface TaskLink {
  id: string;
  sourceId: string;
  targetId: string;
  type: LinkType;
  /**
   * Lag in calendar days (positive = delay, negative = lead) — mirrors
   * `Dependency.lag` server-side. Applied as a raw calendar-day offset and
   * then snapped to the nearest working day at the constraint boundary, not
   * a working-day count itself (issue #1493 fixed a stale doc comment here).
   */
  lag: number;
  isCritical: boolean;
  /** A proposed cross-project link still awaiting acceptance (ADR-0120 D2): inert, drawn dotted. */
  pending?: boolean;
  /**
   * Driving link (#2095, #4704): this link binds its successor (the date it imposes
   * is the successor's early date, in the successor's working time) or has zero
   * relationship free float, so it actually controls the successor's early date. Server-authoritative — a CPM
   * output on the dependency (`is_driving`), render-don't-derive (it cannot be
   * synthesized from endpoint criticality the way `isCritical` is). The schedule
   * view draws driving links at full weight and lets non-driving links recede.
   * `undefined`/`false` until the schedule has been recomputed.
   */
  isDriving?: boolean;
  /**
   * Program schedule view only (ADR-0182, issue 1118): this edge connects tasks in
   * two different member projects of the same program (server-authoritative
   * `is_cross_project`; render-don't-derive). The renderer draws it dashed in
   * the brand accent so a cross-project handoff reads distinctly from a
   * within-project edge. `undefined`/`false` in single-project views.
   */
  crossProject?: boolean;
  /**
   * Set only on a link whose predecessor is in ANOTHER project of the program: the
   * stored dates the API discloses for it (the ADR-0120 D5 card), which is all this
   * client holds about that task. `useScheduleTasks` returns such links as
   * `externalLinks`, never in `links`, so `links` keeps meaning "links whose
   * predecessor is a loaded task". Null when that task has no dates today: the link
   * holds nothing and neither list returns it, but the cache keeps it so that a
   * recalculation which dates the task is known to matter here.
   */
  externalPredecessor?: ExternalLinkAnchor | null;
}

/** The stored dates of a predecessor in another project (see {@link TaskLink.externalPredecessor}). */
export interface ExternalLinkAnchor {
  /** The server's `early_start`: the start of the task's remaining work. */
  start: string;
  finish: string;
  isMilestone: boolean;
  milestoneAtDayEnd: boolean;
}

/**
 * Relative task links (#2068) — non-scheduling, human cross-references between
 * two tasks. Deliberately DISTINCT from {@link TaskLink}/{@link LinkType}, which
 * model CPM dependency edges (FS/SS/FF/SF) that drive scheduling. A relation
 * carries no lag, no CPM effect, and no direction semantics on the wire beyond
 * source→target; the UI derives the forward/inverse label from `relationType`.
 */
export type RelationType = 'relates_to' | 'blocks' | 'duplicates';

/**
 * Redacted cross-project counterpart card (ADR-0120 D5 shape), present on a
 * relation whose other end lives in a project the viewer cannot fully open.
 * `null` when the counterpart is in the same project (the UI resolves it from
 * the local schedule cache instead).
 */
export interface RelationCard {
  id: string;
  title: string;
  hexId: string;
  projectId: string;
  projectName: string;
  isMilestone: boolean;
  earlyStart: string | null;
  earlyFinish: string | null;
  isCritical: boolean;
}

/**
 * A single relative task link. `source`/`target` are task UUIDs; the viewer's
 * task is one end and the counterpart the other. `sourceCard`/`targetCard`
 * carry the redacted card when that end is cross-project and unopenable, else
 * `null`/absent. Wire keys are snake_case; mapped to camelCase in
 * `useTaskRelations`.
 */
export interface TaskRelation {
  id: string;
  source: string;
  target: string;
  relationType: RelationType;
  note: string;
  createdBy: number | null;
  createdAt: string;
  sourceCard?: RelationCard | null;
  targetCard?: RelationCard | null;
}

/**
 * Project planning methodology preset (ADR-0041).
 * Drives default tab visibility in the project workspace; does not gate API access.
 */
export type Methodology = 'WATERFALL' | 'AGILE' | 'HYBRID';

/**
 * Board cadence (ADR-0164, issue 410) — orthogonal to {@link Methodology}. `sprint`
 * (default) runs the board on a sprint cadence; `continuous` runs continuous-flow
 * Kanban, hiding sprint chrome and leaning on the flow-analytics panel. Only
 * meaningful for AGILE/HYBRID projects (WATERFALL already hides sprints).
 */
export type BoardCadence = 'sprint' | 'continuous';

export interface Project {
  id: string;
  name: string;
  /**
   * The project key (ADR-1237) — the wire field `code`. Links built with
   * `projectPath()` use it so they land on the key URL directly; absent on list
   * shapes and fixtures that do not carry it, in which case links use the UUID.
   */
  code?: string;
  /** Hex color for the 8px project dot, e.g. '#3E8C6D' */
  colorDot: string;
  healthState: HealthState;
  /**
   * Count of non-deleted, not-yet-complete tasks — drives the right-aligned
   * mono badge on each sidebar project row. Annotated by the projects list
   * endpoint; null when the server did not provide it.
   */
  openTaskCount: number | null;
  /**
   * Per-project overdue / at-risk task counts (issue 560). Annotated only by the
   * program-projects endpoint (`GET /programs/{id}/projects/`); `undefined`
   * everywhere else, `null` when the endpoint provided no annotation. Drives
   * the standup-style chips on the program Projects tab.
   */
  overdueCount?: number | null;
  atRiskCount?: number | null;
  /** Project methodology preset — drives default tab visibility (ADR-0041). */
  methodology: Methodology;
  /**
   * Program UUID this project belongs to (ADR-0070), or null for standalone.
   * The sidebar badge and project-list grouping switch on the presence of
   * this field; `programName` carries the name.
   */
  programId: string | null;
  /**
   * The program's name as the server lets this reader see it; null for a standalone
   * project or a withheld name. Naming a program does not mean it can be opened.
   */
  programName?: string | null;
  /**
   * Whether this reader can open the program's pages (`can_open_program`). Project
   * membership does not reach the program (ADR-0070), so link the program from a project
   * row only when this is true; absent reads as "no" (#558, ADR-1740).
   */
  canOpenProgram?: boolean;
  /**
   * The *requesting user's* own role ordinal on this project (Viewer 1 … Owner
   * 400, see `@/lib/roles`), or `null` when they hold no membership. Never 0 —
   * absence is always `null` (ADR-0072 Amendment 1).
   *
   * Carried by the program-projects roster (#3357) and by `GET /projects/`
   * (ADR-1434). Both can contain rows the viewer is not a member of: the roster is
   * program-scoped, and `GET /projects/` also lists WORKSPACE-visible projects. On
   * either, `myRole === null` means the project's child routes (tasks, board,
   * overview) refuse the viewer (#3469); on the roster its own route 404s too.
   * Treat `undefined` as "unknown", never as "no access" — shapes that do not
   * carry it predate the field. `isMemberProject` (`@/lib/projectMembership`) is the
   * one predicate for "a project I belong to".
   */
  myRole?: number | null;
  /**
   * Whether the *requesting user* has pinned this project (#2390, ADR-0627).
   *
   * Self-scoped: it is this viewer's own preference and never reports anyone
   * else's. Optional because several list shapes (the program-projects matrix,
   * older fixtures) do not annotate it; treat absent as not pinned.
   */
  isPinned?: boolean;
  /**
   * Inheritance fields populated only by the program-projects endpoint for the
   * bulk-edit matrix (issue 1233); undefined on the other project-list shapes. The
   * `effective_*` reads are server-resolved (ADR-0107/0116); `iterationLabel` is the
   * raw nullable override (null = inherit) used to distinguish set-vs-inherited.
   */
  iterationLabel?: string | null;
  effectiveIterationLabel?: string | null;
  effectiveMethodology?: Methodology;
  inheritedMethodology?: Methodology;
  /**
   * What a methodology flip on this project would hide (#3296), annotated only
   * by the program-projects endpoint: `sprintCount`/`backlogStoryCount` are what
   * a WATERFALL value hides, `baselineCount`/`dependencyCount` are what an AGILE
   * value hides. `undefined` on every other project-list shape — the bulk
   * matrix's impact preview treats an undefined count as unknown, never as zero.
   */
  sprintCount?: number;
  backlogStoryCount?: number;
  baselineCount?: number;
  dependencyCount?: number;
  /**
   * Whether the plan has been committed to (#2962, #3233). `'draft'` means nobody
   * has agreed to it yet — fully writable, but held out of every aggregate in
   * `DRAFT_EXCLUDED_AGGREGATES` until `POST /projects/{id}/commit/` captures
   * baseline v1.
   *
   * Optional because older list fixtures do not annotate it; **treat absent as
   * `'active'`**, never as draft. Until #3233 the list mapper dropped this field
   * entirely, so every list, sidebar row and card rendered a draft identically to a
   * committed project — the state was only legible on the project Overview header.
   */
  lifecycle?: 'draft' | 'active';
}

/**
 * Sprint state machine (ADR-0037 §Q2).
 *
 * `PLANNED` → `ACTIVE` → `COMPLETED`, with `PLANNED → CANCELLED` and rare
 * `ACTIVE → CANCELLED` (admin-only) escapes. Only one `ACTIVE` sprint per
 * project at a time (enforced server-side, 409 on activate conflict).
 */
export type SprintState = 'PLANNED' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';

/**
 * Sprint → milestone rollup payload (ADR-0074).
 *
 * Aggregated only — never contains per-assignee task lists or raw
 * committed/completed point counts (Morgan VoC guardrail). The rolled-up
 * `percent_complete` is the single source of truth that both the
 * AdvancingToMilestoneCard and the Gantt milestone diamond render.
 */
export interface MilestoneRollup {
  /** 0–100, capped. Null when basis is "none" (no points and no committed tasks). */
  percent_complete: number | null;
  /** "points" when the team sizes in story points; "tasks" when only counting completion;
   *  "none" when neither input is available. */
  rollup_basis: 'points' | 'tasks' | 'none';
  /** Days between the latest ACTIVE/PLANNED sprint's finish_date and the
   *  milestone's early_finish. Positive = sprint plan slips past the
   *  milestone date. Null when there is no live sprint or no CPM date. */
  variance_days: number | null;
  /** True when an active sprint's current backlog points sum diverges from
   *  its activation-snapshot committed_points. The PM cap on % at 100% is
   *  honest when this flag is set. */
  sprint_scope_changed: boolean;
  /** The ACTIVE sprint whose scope diverged (#550) — lets a milestone-surface
   *  scope-change chip open the audit drawer for the right sprint. Null when no
   *  sprint has changed scope (`sprint_scope_changed` is then false). */
  scope_change_sprint_id?: string | null;
  /** True when a bound sprint's current committed points diverge from the
   *  snapshot captured at promote time (ADR-0106 §1) — the milestone chip /
   *  bridge banner show a "scope changed since bound" caveat. Optional until
   *  the drift caveat UI lands (#550). */
  binding_drifted?: boolean;
  /** Total number of sprints targeting this milestone (any state). */
  sprint_count: number;
}

/**
 * Optional milestone link surfaced inline on the sprint detail.
 *
 * The Sprint serializer expands the foreign key into a small object so the
 * UI can render the "Advancing to milestone" card without a second
 * round-trip. `wbs_path` may be absent on legacy tasks.
 */
export interface SprintTargetMilestone {
  id: string;
  name: string;
  wbs_path?: string | null;
  /** ISO date string for the milestone's planned finish. */
  finish?: string | null;
  /** Task ids of the milestone's direct predecessors (#866, ADR-0094 §3), limited
   *  to projects the caller has access to. The planning bridge banner intersects
   *  these with the sprint's tasks to show
   *  "N of M predecessor tasks land in this sprint". */
  predecessor_ids?: string[];
  /** Rolled-up progress + variance (ADR-0074). Null when no live targeting
   *  sprints OR when this serializer was called from a legacy path that
   *  predates the rollup. */
  rollup?: MilestoneRollup | null;
  /** How many sprints feed `rollup`, canceled ones excluded (unlike
   *  `rollup.sprint_count`). Above 1 the rollup is not this sprint's own number.
   *  Optional: an API one release older does not send it. */
  targeting_sprint_count?: number;
  /** Those sprints, worst variance first. Server-ordered; do not re-sort. */
  targeting_sprints?: MilestoneTargetingSprint[];
  /** The milestone's P50 to P80 band. Optional: an API one release older omits it. */
  forecast?: MilestoneForecast;
}

/**
 * A milestone's forecast band (`milestone_confidence.py`, ADR-1724): one shape on the
 * overview, the project forecast and a sprint's target milestone. Every value is the
 * server's. Render it through `lib/milestoneForecast`, never one date or the tier alone.
 */
export interface MilestoneForecast {
  status: 'computed' | 'not_computed';
  /** Why there is no band; null when there is one. The server may add values. */
  reason: string | null;
  p50: string | null;
  p80: string | null;
  /**
   * Calendar days from the milestone's scheduled finish to `p80`; positive = later. A
   * finish moved since the forecast is counted in working time. Server-computed.
   */
  p80_delta_days?: number | null;
  confidence: 'high' | 'medium' | 'low' | null;
  basis: 'velocity_band' | 'monte_carlo' | null;
  as_of: string | null;
  as_of_sprint_name: string | null;
  age_days: number | null;
  is_stale: boolean;
  stale_reason: string | null;
  /** What `confidence` measures, in words. */
  definition: string;
}

/** One sprint feeding a milestone. Dates only: team points stay private (ADR-0104). */
export interface MilestoneTargetingSprint {
  id: string;
  name: string;
  state: SprintState;
  /** This sprint's planned finish against the milestone, in calendar days
   *  (+ = slip). Null once completed, or when the milestone has no computed finish. */
  variance_days: number | null;
}

/**
 * Sprint as returned by the API (`SprintSerializer`).
 *
 * `committed_*` is snapshotted on activation; `completed_*` on close.
 * `completion_ratio_*` are computed by the serializer; nullable when
 * either input is null. `short_id` is rendered as `SP-{value}` in the UI.
 */
export interface ApiSprint {
  id: string;
  server_version: number;
  short_id: string;
  /** Pre-formatted display id, e.g. ``SP-A1B2``. */
  short_id_display: string;
  /** Project-qualified reference, e.g. ``PLAT-SP-3`` (ADR-1237); the compact form when
   *  the project has no key. What a person cites and what `/resolve/` accepts. */
  qualified_id: string;
  name: string;
  goal: string;
  /** Long-form PM annotations (ADR-0048). Empty string when unset. */
  notes: string;
  /** ISO date — sprint window start (inclusive). */
  start_date: string;
  /** ISO date — sprint window finish (inclusive). */
  finish_date: string;
  state: SprintState;
  /** FK id of the milestone task this sprint advances toward (writable). */
  target_milestone: string | null;
  /** Inline milestone detail returned by the serializer (read-only). */
  target_milestone_detail: SprintTargetMilestone | null;
  /**
   * Binding provenance (ADR-0106 §1) — written only by the promote/unbind
   * endpoints, read-only here. `milestone_bound_by` is the user id; null
   * whenever the sprint is unbound (or was bound via the legacy FK PATCH).
   */
  milestone_bound_by?: number | null;
  /** Display name of `milestone_bound_by`, resolved server-side (#2641). The id
   *  alone cannot be rendered, so the card reads this. Null on an unbound sprint
   *  or a legacy FK-PATCH binding. */
  milestone_bound_by_name?: string | null;
  milestone_bound_at?: string | null;
  binding_committed_snapshot?: number | null;
  /**
   * Planning target — points the team thinks they can take on at planning
   * time (ADR-0073). Writable by SCHEDULER+ on PLANNED and ACTIVE sprints;
   * locked on COMPLETED and CANCELLED. Null = no points-based planning
   * target set (the correct sentinel for teams that do not size in points).
   * Distinct from committed_points (snapshot of the backlog at activation).
   */
  capacity_points: number | null;
  /**
   * Optional WIP-overload threshold for the sprint (#546). Writable by
   * SCHEDULER+ on PLANNED and ACTIVE sprints; locked on COMPLETED and
   * CANCELLED — same field-level gate as capacity_points. Null = no limit set
   * (the SprintPanel WIP chip is suppressed). The cheap per-sprint signal, not
   * a flow engine — per-column WIP limits live on BoardColumnConfig.
   */
  wip_limit: number | null;
  /**
   * Hold this sprint out of the velocity average/band and forecast (ADR-0113) —
   * the "Sprint 0" / setup-iteration escape hatch. Writable by SCHEDULER+ in
   * EVERY state, including COMPLETED (unlike capacity_points), because teams
   * usually realise a ramp-up sprint is skewing velocity only in hindsight.
   * Optional in the type so legacy fixtures need not set it; the API always
   * sends it and consumers read with `?? false`.
   */
  exclude_from_velocity?: boolean;
  committed_points: number | null;
  committed_task_count: number | null;
  /**
   * Count of tasks linked to this sprint that are still pending acceptance
   * (ADR-0102 §5) — `Task.sprint_pending=True`. Annotated on every sprint
   * payload (list/detail/activate/close/burndown). Drives the
   * "forecast reflects accepted scope only — N pending" transparency copy and
   * the board banner's pending line. `0` when nothing is pending. Optional in
   * the type (so legacy fixtures need not set it); the API always sends it and
   * consumers read it with `?? 0`. */
  pending_count?: number;
  /** When the longest-waiting commitment change in this sprint was requested (ADR-1485 D8); null when none is pending. Sent on every sprint payload. */
  oldest_pending_request_at?: string | null;
  /**
   * Live scope totals over accepted work (ADR-0102 §1): a pending addition is not
   * counted and a removed task drops out. Not the snapshots — `committed_points` is
   * the scope at activation and `completed_points` is null until close. Optional in
   * the type only for legacy fixtures; the API always sends all four.
   */
  current_points?: number;
  done_points?: number;
  current_task_count?: number;
  done_task_count?: number;
  /** PENDING date-slip requests in this sprint (ADR-1485 D8). `pending_count` counts added scope only, so a slip shows here. Sent on every sprint payload. */
  pending_slip_count?: number;
  /**
   * Count of in-flight tasks in this sprint (#546) — status IN_PROGRESS or
   * REVIEW. Annotated on every sprint payload. Drives the SprintPanel WIP chip
   * "WIP {wip_count}/{wip_limit}". Optional in the type so legacy
   * fixtures need not set it; the API always sends it, consumers read with
   * `?? 0`.
   */
  wip_count?: number;
  completed_points: number | null;
  completed_task_count: number | null;
  completion_ratio_points: number | null;
  completion_ratio_tasks: number | null;
  /** ISO datetime — when the sprint was activated (null until ACTIVE). */
  activated_at: string | null;
  /** ISO datetime — when the sprint was closed (null until COMPLETED). */
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

/** One bucket in a Monte Carlo distribution histogram: a day, or a few on a wide spread */
export interface McBucket {
  /**
   * ISO date of the LAST day the bucket covers. The name is historical: the server has
   * never aligned buckets to weeks, and before 0.5 it sent a day inside the bucket.
   * Find the bucket for a date with `bucketHolding`.
   */
  weekStart: string;
  count: number;
}

/**
 * Server-computed risk premium each percentile finish adds over the
 * deterministic CPM finish, in signed calendar days (#987). Positive means the
 * probabilistic finish lands *later* than the CPM spine. Each field is null when
 * the percentile or the CPM finish is unavailable. API-first: the server owns
 * this subtraction so a headless/MCP client reads it directly.
 */
export interface McDeltaVsCpm {
  p50: number | null;
  p80: number | null;
  p95: number | null;
}

/**
 * One point on the server-computed cumulative finish-by-date S-curve: the share
 * of simulated runs that finished on or before `date` (#987). `pct` is a
 * percentage (0–100, one decimal place). The browser renders this directly
 * instead of re-accumulating it from the histogram buckets.
 */
export interface McConfidencePoint {
  /** ISO date of the bucket's last day, so `pct` is the exact share finished by it */
  date: string;
  /** Cumulative percent of runs finishing on or before this date (0–100) */
  pct: number;
}

/**
 * One entry in the duration-sensitivity tornado (ADR-0140): how strongly a
 * task's duration drives the project finish. `index` is the absolute Spearman
 * rank correlation in [0, 1] between the task's sampled duration and the
 * completion date across runs — "the tasks that move the finish most". Task
 * name and critical-path color are joined client-side from the loaded task list.
 */
export interface McSensitivity {
  /** Task ID — join to the loaded task list for name and critical-path flag. */
  taskId: string;
  /** Absolute rank correlation with the project finish, 0–1. */
  index: number;
  /** Share of runs in which the task was on the critical path, 0–1. */
  criticalityIndex?: number | null;
  /** Schedule sensitivity index: criticality times duration spread over finish spread. */
  ssi?: number | null;
  /** `index` over only the runs where the task was critical; null when too few were. */
  cruciality?: number | null;
}

/**
 * One entry in the critical-path ranking of a Monte Carlo run. Separate from
 * {@link McSensitivity} because a fixed-duration task or a milestone can be here: neither
 * has a duration to correlate, and either can drive the finish.
 */
export interface McCriticality {
  taskId: string;
  /** Share of runs in which the task was on the critical path, 0–1. */
  criticalityIndex: number;
}

/**
 * Why a Monte Carlo forecast collapsed to a single date (`reason` is null when it
 * carries a real band). Server-computed (issue 1340) so the UI explains a flat forecast
 * with the *correct* cause instead of always blaming missing PERT estimates:
 * - `no_committed_tasks` — nothing but backlog/empty to forecast
 * - `all_complete` — every committed task is finished
 * - `estimates_off_critical_path` — estimated work exists but doesn't move the finish
 * - `estimates_pending_approval` — three-point estimates entered but withheld until approved
 * - `no_velocity_history` — agile (story-point) tasks but no closed-sprint velocity yet
 * - `estimates_below_plan_duration` — estimates entered, but the whole range sits at or
 *   below the task's planned duration, which the engine floors every sample at (issue 3765),
 *   so the spread samples to a constant. "Add estimates" is the one remedy that cannot help.
 * - `no_estimates` — committed tasks carry only a single duration
 */
export type ForecastReason =
  | 'no_committed_tasks'
  | 'all_complete'
  | 'estimates_off_critical_path'
  | 'estimates_pending_approval'
  | 'no_velocity_history'
  | 'estimates_below_plan_duration'
  | 'no_estimates';

/** Diagnostic explaining the forecast's uncertainty band (or lack of one). */
export interface ForecastDiagnostic {
  /** True when P50 === P80 === P95 (a single flat date). */
  deterministic: boolean;
  /** Primary reason for a flat forecast; null when a real band exists. */
  reason: ForecastReason | null;
  /** Committed (non-backlog) task count fed to the simulation. */
  tasksTotal: number;
  /** Tasks that contribute duration variance (PERT spread or sampled velocity). */
  tasksWithVariance: number;
  /** Tasks whose three-point estimates are withheld pending approval. */
  tasksPendingApproval: number;
  /** Story-point tasks with no completed-sprint velocity to sample from. */
  agileTasksWithoutVelocity: number;
  /** Tasks whose whole three-point range sits at or below their planned duration. */
  tasksEstimatesBelowPlan: number;
}

/**
 * Monte Carlo simulation result. Fixture data uses pre-bucketed distribution
 * to keep file size small; real API returns the same shape.
 */
/**
 * The server's answer to "does this forecast still describe the current plan?" (#3140).
 *
 * Camel-cased at the mapping layer from the wire's `forecast_staleness`. Kept as a closed
 * union rather than a boolean because the three non-current values are presented
 * differently: `projectChanged` and `aged` support a stale *claim*, `unknown` supports
 * only the *action* — we know the answer is unavailable, not that it is bad.
 */
export type ForecastStaleness = 'current' | 'projectChanged' | 'aged' | 'unknown';

/**
 * The server's one-sentence definitions for the figures on a payload (ADR-1314),
 * keyed by the wire field name. Rendered verbatim — a surface never writes its own
 * definition of a server metric, so a tooltip cannot describe a number differently
 * from the server that computed it.
 */
export type MetricDefinitions = Partial<Record<string, string>>;

/** Which rule supplied the forecast's commitment date (ADR-1314). */
export type CommitmentSource = 'baseline' | 'project_target' | 'program_target' | 'none';

/** Which rule produced a health band (ADR-1464). `float_counts` is the deprecated one. */
export type BandBasis = 'p80_vs_commitment' | 'float_counts';

/** Why the engine has no health band. */
export type HealthReason = 'no_commitment' | 'no_forecast';

/** What a project's engine band was computed from, as served (ADR-1464). */
export interface HealthDerivation {
  basis: BandBasis;
  p80: string | null;
  commitment_date: string | null;
  commitment_source: CommitmentSource | null;
  /** P80 minus the commitment in days, server-measured. Never recomputed here. */
  delta: number | null;
  mc_run_id: string | null;
  as_of: string | null;
}

/** Why the P80-vs-commitment delta is null (rule 119). */
export type CommitmentDeltaReason = 'no_commitment' | 'no_forecast';

export interface MonteCarloResult {
  projectId: string;
  /** Simulation count. Canonical name for the server's `n_simulations` (#4663); `runs` is its deprecated alias. */
  nSimulations?: number;
  runs: number;
  /** P50 completion date, ISO string */
  p50: string;
  /** P80 completion date, ISO string */
  p80: string;
  /** P95 completion date, ISO string */
  p95: string;
  /**
   * Runs whose velocity draw hit the sprint-horizon clamp (#2469, shown by #4954). Non-zero
   * means P80/P95 are lower bounds. `undefined` = the server did not state it (the
   * persisted-history fallback): that is unknown, NOT zero — render no claim either way.
   */
  velocitySaturatedRuns?: number;
  /** Weekly bucket histogram of the full distribution */
  buckets: McBucket[];
  /** ISO timestamp of when the simulation was run, captured at cache-write time. This is the forecast's `as_of` (ADR-1314). */
  lastRunAt?: string;
  /**
   * The commitment the forecast is measured against, server-derived per response
   * (ADR-1314): the active baseline's finish, else the program target date, else
   * null. Optional only for payloads from before the field shipped.
   */
  commitmentDate?: string | null;
  commitmentSource?: CommitmentSource;
  /** P80 minus the commitment, server-measured in working time. Never recomputed here. */
  p80DeltaVsCommitmentDays?: number | null;
  /** Set exactly when the delta is null (rule 119). */
  p80DeltaVsCommitmentReason?: CommitmentDeltaReason | null;
  /** Server definitions for p50/p80/p95/the delta/the commitment. */
  definitions?: MetricDefinitions;
  /**
   * Deterministic CPM project finish (max early-finish), ISO string or null.
   * Server-owned single source of truth — preferred over the client's
   * max(task.finish) derivation when present (#987).
   */
  cpmFinish: string | null;
  /** Server-computed signed-day risk premium per percentile vs the CPM finish. */
  deltaVsCpm: McDeltaVsCpm;
  /**
   * Server-computed cumulative finish-by-date S-curve. Empty when served from
   * persisted history past the 24h cache TTL (the raw distribution is not
   * persisted) — consumers must degrade gracefully and not re-derive it.
   */
  confidenceCurve: McConfidencePoint[];
  /**
   * Duration-sensitivity tornado (ADR-0140), sorted by `index` descending and
   * capped server-side. Empty when no simulation has run or when served from
   * persisted history past the 24h cache TTL (the raw sampled matrix is not
   * persisted) — consumers degrade gracefully, same as `confidenceCurve`.
   */
  sensitivity: McSensitivity[];
  /**
   * Tasks by how often they were on the critical path, highest first and capped
   * server-side. Undefined on a run recorded before it was measured.
   */
  criticality?: McCriticality[];
  /**
   * Why the forecast does (or doesn't) carry an uncertainty band (issue 1340).
   * Optional for resilience against cached/persisted payloads written before the
   * field existed — consumers treat `undefined` as "no explanation available".
   */
  forecastDiagnostic?: ForecastDiagnostic;
  /**
   * Whether this run still describes the current plan — server-declared (#3140).
   *
   * Non-optional on purpose. The wire key is normalized in `mapResponse`, and an absent
   * key maps to `'unknown'`, never `'current'`: a client that cannot tell must not say
   * the forecast is fine. Only `'current'` means the run matches the plan the project is
   * on now; the other three all mean "offer the recompute".
   *
   * `'projectChanged'` is NOT evidence a date moved. The server-side counter advances on
   * any write in the project, so a description edit raises it. Render it as a reason to
   * rerun, never as a claim about the schedule.
   */
  forecastStaleness: ForecastStaleness;
  /** The project sync version this run was computed against; null for pre-#3140 runs. */
  planVersion: number | null;
  /** That version as of the response this result was mapped from. */
  planVersionCurrent: number | null;
  /**
   * The server-owned "added time" slice, carried verbatim off the wire (ADR-0698).
   *
   * Kept snake_case on purpose: this is the shared wire contract, byte-identical on
   * `GET /projects/{id}/overview/` and on the forecast payload, so `AddedTimeFacts`
   * is literally the same interface on both and there is no mapping layer to
   * diverge. `undefined` on a payload written before #2531 — which
   * `addedTimePresentation` already reads as "not run", never as "no risk".
   */
  riskPremium?: AddedTimeFacts;
}

/**
 * The `risk_premium_*` slice of a project overview or Monte Carlo payload.
 *
 * `risk_premium_state` is the discriminant, and it is the whole point: the server
 * decides what a premium of `0` means, because a project with no three-point
 * estimates simulates flat and a client re-deriving state from the day count alone
 * would tell it that it carries no schedule risk (#2483, ADR-0698). Every field is
 * optional so a payload predating the metric maps to "not run" rather than raising.
 */
export interface AddedTimeFacts {
  risk_premium_state?: 'not_run' | 'unmeasurable' | 'stale' | 'zero' | 'premium' | 'negative';
  risk_premium_days?: number | null;
  risk_premium_ratio?: number | null;
  risk_premium_band?: string | null;
  risk_premium_as_of?: string | null;
  risk_premium_reason?: ForecastReason | null;
  risk_premium_cpm_finish?: string | null;
  risk_premium_p80?: string | null;
}

// ---------------------------------------------------------------------------
// Resource pool and skills types (issues #149, #150)
// ---------------------------------------------------------------------------

export type Proficiency = 1 | 2 | 3;
export const PROFICIENCY_LABEL: Record<Proficiency, string> = {
  1: 'Beginner',
  2: 'Intermediate',
  3: 'Expert',
};

export interface Skill {
  id: string;
  name: string;
  normalizedName: string;
  category: string;
}

export interface ResourceSkill {
  id: string;
  resourceId: string;
  skillId: string;
  skill: Skill;
  proficiency: Proficiency;
}

export interface ResourceDetail {
  id: string;
  name: string;
  /** Undefined when the server withheld it — see `ApiResource.email` in
   * `useResources.ts`. The roster read nests the same catalog serializer, so it is
   * omitted below workspace ADMIN just like the catalog (#3647). */
  email?: string;
  jobRole: string;
  maxUnits: number;
  calendarId: string | null;
  skills: ResourceSkill[];
  /** True when this resource represents the requesting user — populated
   * server-side from the `Resource.user` FK (issue #198). */
  isMe?: boolean;
  /** Absent only on a payload that predates the field; read it as a person. */
  kind?: import('@/api/types').ResourceKind;
}

export interface ProjectResource {
  id: string;
  projectId: string;
  resourceId: string;
  resource: ResourceDetail;
  roleTitle: string;
  unitsOverride: number | null;
  /** Capacity here as of today: override or `maxUnits`, capped by member availability. */
  effectiveMaxUnits: number;
  /** Which stored fact `effectiveMaxUnits` came from. Older servers omit it. */
  effectiveMaxUnitsSource?: CapacitySource;
  notes: string;
}

/** Skill fit annotation returned when ?task= is passed to /resources/ */
export type SkillFit = 'exact' | 'partial' | 'missing';

export interface MissingSkill {
  skillId: string;
  skillName: string;
  required: Proficiency;
  requiredLabel: string;
  actual: number;
  actualLabel: string;
}

export interface ResourceWithSkillFit extends ResourceDetail {
  skillFit: SkillFit;
  missingSkills: MissingSkill[];
}

// ---------------------------------------------------------------------------
// Drag CPM preview types (issue #19)
// ---------------------------------------------------------------------------

/** Per-task result from the in-browser incremental CPM forward pass. */
export interface DragPreviewResult {
  taskId: string;
  /** New early start after the drag, ISO date string */
  earlyStart: string;
  /** New early finish after the drag, ISO date string */
  earlyFinish: string;
  /**
   * True when the task's new earlyFinish exceeds its pre-drag lateFinish
   * (i.e. it has flipped onto the critical path due to this drag).
   */
  isCritical: boolean;
  /** Signed calendar-day delta vs baseline earlyFinish (positive = slipping) */
  deltaDays: number;
  /** A previewed milestone sits at the END of its day (#4079) — see `Task.milestoneAtDayEnd`. */
  milestoneAtDayEnd?: boolean;
}

/** The most-impacted milestone — used to anchor the tooltip. */
export interface WorstMilestone {
  taskId: string;
  name: string;
  baselineFinish: string;
  newFinish: string;
  deltaDays: number;
  /** The milestone sits at the END of its day (#4079); survives the preview-result cap. */
  milestoneAtDayEnd?: boolean;
}

/**
 * What a gesture's live CPM preview says moves with the dragged task — the data
 * behind the commit popover's cascade line (#4314). Survives `commitDrag`, which
 * clears the per-bar preview but not this, because the popover opens on release.
 */
export interface DragCascadeSummary {
  /** The dragged or resized task this summary describes. */
  taskId: string;
  /** Downstream tasks whose finish moves. */
  movedCount: number;
  /** Computed without the dependency list, so `movedCount` means nothing (#3382). */
  linksUnknown?: boolean;
  /**
   * Signed calendar-day shift of the project's latest finish (positive = later),
   * or null when it cannot be stated (no subgraph for this gesture).
   */
  finishDeltaDays: number | null;
  /**
   * The gesture's own task's held start from the last worker result to ARRIVE:
   * the preview's span start, floored by its predecessors, the data date, its
   * `actual_start`, the completed-task cap and the project start. It differs from
   * the drop when the drop is held at its predecessors' floor (#5194). For an
   * in-progress task the span start the preview uses is not where the server lays
   * the task (#4896), so this is the preview's answer, not the server's.
   * Null/absent when the worker did not report it.
   */
  draggedStart?: string | null;
  /** For a milestone, whether the held instant sits at the end of its day. */
  draggedAtDayEnd?: boolean;
  /**
   * The drop `draggedStart` answers. Worker replies are async, so the last one to
   * arrive can be for an earlier pointer position than the release: read
   * `draggedStart` only when this equals the drop being committed (#5194).
   */
  draggedStartFor?: string | null;
  /**
   * True when a task in another project is what holds `draggedStart`: without that
   * link the preview would place the task earlier. The client cannot tell whether
   * the server applies the link (it leaves out a project still in draft), so a drop
   * held this way is never refused in the browser.
   */
  heldByOtherProject?: boolean;
}

/** Drag state machine phases */
export type DragPhase = 'idle' | 'dragging' | 'committing' | 'error' | 'building';

export interface ShellStatTask {
  id: string;
  wbs: string;
  name: string;
}

/**
 * Which of the server's two branches decided a project's `healthBand`
 * (`status-summary` / `health-summary`'s `health_band_source`, #3525).
 *
 * `'reported'` — a project manager set `Project.health` by hand and that report
 * decided the band. `'derived'` — no report is filed and the engine decided it. Two values, not three: `AUTO` is "no report", which *is* the
 * derived case.
 *
 * It lives here rather than in `lib/healthBand.ts` on purpose. That module's whole
 * contract is that a band is a server fact and it "deliberately holds no way to
 * compute one" — a discriminator *about* the band's computation reopens it as a
 * home for band-decision logic, which is exactly what #3501 deleted from it.
 *
 * A client must never infer this by comparing the band against the counts: a
 * report that agrees with the counts is indistinguishable from no report at all,
 * so the comparison misses it silently on precisely the projects where nothing
 * looks wrong. Read the field (web rules 403(c), 397(b), 301(a)).
 */
export type HealthBandSource = 'reported' | 'derived';

export interface ShellStats {
  taskCount: number;
  criticalPathCount: number;
  /** P80 completion date as ISO string */
  monteCarlop80: string | null;
  /**
   * The project's health band as the server decided it (`status-summary`'s
   * `health_band`, #3501). Carries the manual `Project.health` override, which
   * `atRiskCount` / `criticalCount` cannot express — so a surface that prints a
   * band reads this and never re-derives one from the counts.
   */
  healthBand: HealthBand;
  /**
   * Where `healthBand` came from (#3525). Required, like `healthBand` itself: the
   * server sends it on every `status-summary` response, and a surface that
   * explains the band by listing the at-risk / critical tasks below it needs to
   * know when those rows do NOT explain it.
   */
  healthBandSource: HealthBandSource;
  /** The rule behind the band. Optional, like the five fields below, for older mocks. */
  bandBasis?: BandBasis;
  /** The band the engine computes, whether or not a report outranks it. */
  engineBand?: HealthBand;
  /** Why `engineBand` is `not_computable`; null when it is a band. */
  healthReason?: HealthReason | null;
  /** When the report was filed or last confirmed; null with no report or an undated one. */
  healthReportedAt?: string | null;
  healthReportNote?: string;
  derivation?: HealthDerivation;
  atRiskCount: number;
  criticalCount: number;
  /** Tasks with health = at-risk (up to 5 shown in badge popover) */
  atRiskTasks: ShellStatTask[];
  /** Tasks on critical path that are incomplete (up to 5 shown in badge popover) */
  criticalTasks: ShellStatTask[];
  /** Live blocked tasks, counted in full by the server (ADR-1314). Optional for older mocks. */
  blockedCount?: number;
  /** When the server computed these figures (ADR-1314). */
  asOf?: string;
  /** Server definitions for the band and the counts. */
  definitions?: MetricDefinitions;
  onlineUsers: number;
}

// ---------------------------------------------------------------------------
// Task collaboration — ADR-0075 (#310 #311)
// ---------------------------------------------------------------------------

/** Inline user summary returned by collaboration serializers. */
export interface CollabUserMini {
  id: string;
  username: string;
  display_name: string;
}

/** Task attachment — file XOR external URL (DB CheckConstraint). */
export interface TaskAttachment {
  id: string;
  file: string;
  file_name: string;
  file_size: number | null;
  file_mime: string;
  external_url: string;
  external_title: string;
  is_pinned: boolean;
  uploaded_by: CollabUserMini | null;
  deleted_by: CollabUserMini | null;
  created_at: string;
  is_deleted: boolean;
  deleted_at: string | null;
}

/** Task comment — append-only thread with single-level reply nesting. */
export interface TaskComment {
  id: string;
  task: string;
  parent: string | null;
  author: CollabUserMini | null;
  body: string;
  edited_at: string | null;
  created_at: string;
  is_deleted: boolean;
  deleted_at: string | null;
  deleted_by: CollabUserMini | null;
  /** Count of distinct users who have ✅-acknowledged this comment. */
  acknowledged_count: number;
  /** Count of all reaction rows on this comment (0.2 allow-list: 👍 only). */
  reaction_count: number;
  /** Whether the requesting user has acknowledged this comment. */
  has_my_acknowledgement: boolean;
  /** Whether the requesting user has 👍-reacted to this comment. */
  has_my_reaction: boolean;
  /** The requesting user's reaction row id — DELETE this to un-react. Null when
   *  they haven't reacted. Only ever the caller's own reaction. */
  my_reaction_id: string | null;
}

/**
 * Task note (ADR-0143, issue 740) — an immutable, per-author, timestamped entry on a
 * task's why/decision log. Distinct from {@link TaskComment} (threaded
 * discussion): notes are flat, pinned-first, and append-with-edit-window.
 *
 * The author may edit their own note's `body` only within 15 minutes of
 * `created_at` (server-enforced); `edited_at` is set once edited. Pin is open to
 * any MEMBER+. Soft-deleted by the author or an ADMIN.
 */
export interface TaskNote {
  id: string;
  task: string;
  author: CollabUserMini | null;
  body: string;
  pinned: boolean;
  /**
   * Flags a note as a decision (ADR-0167, issue 748) — promotes it into the project and
   * sprint Decisions views. Toggled via the decision action (mirrors pin); surfaced as
   * a one-tap chip on the note row.
   */
  decision: boolean;
  edited_at: string | null;
  created_at: string;
  is_deleted: boolean;
  deleted_at: string | null;
  deleted_by: CollabUserMini | null;
}

/** Minimal sprint context on a {@link DecisionNote} (null = backlog). */
export interface DecisionSprintContext {
  id: string;
  name: string;
  state: string;
}

/**
 * A decision-flagged note as returned by the project Decisions list
 * (`GET /projects/{id}/decisions/`, ADR-0167, issue 748) — the note plus the task and
 * sprint context the Decisions view groups and links by.
 */
export interface DecisionNote {
  id: string;
  body: string;
  decision: boolean;
  pinned: boolean;
  author: CollabUserMini | null;
  edited_at: string | null;
  created_at: string;
  /** `qualified_id` is the citable reference (`PLAT-T-10`); absent from a pre-0.5 server. */
  task: { id: string; name: string; qualified_id?: string };
  sprint: DecisionSprintContext | null;
}

/** Read shape of the Decisions-view visibility policy (`GET /projects/{id}/decisions-policy/`). */
export interface DecisionsPolicy {
  oversight_visible: boolean;
  can_edit: boolean;
}

/** A revealed poker vote (only present once the round is revealed/committed). */
export interface PokerRevealedVote {
  voter: CollabUserMini | null;
  value: number | null;
  comment: string;
}

export type PokerSessionState = 'open' | 'revealed' | 'committed' | 'cancelled';

/**
 * An estimation-poker round (ADR-0179, issue 863), privacy-filtered by state: while `open`,
 * `votes` is empty and only `vote_count` + `my_vote` are exposed; on reveal `votes` lists
 * every member's value.
 */
/** The task's latest earlier committed round (issue 3307). */
export interface PokerPreviousRound {
  committed_points: number;
  rationale: string;
  committed_at: string;
}

export interface PokerSession {
  id: string;
  task: { id: string; name: string };
  state: PokerSessionState;
  committed_points: number | null;
  /** Why the round committed that value; empty until committed, or if none given. */
  rationale: string;
  previous_round: PokerPreviousRound | null;
  started_by: CollabUserMini | null;
  started_at: string;
  /** The caller's own vote — present so a page refresh restores the selected card. */
  my_vote: { value: number | null; comment: string } | null;
  vote_count: number;
  participant_count: number;
  votes: PokerRevealedVote[];
}

/** Per-user "I'm on it" ack — never triggers notification (ADR-0075 §A.3, Morgan blocker). */
export interface CommentAcknowledgement {
  id: string;
  user: CollabUserMini;
  created_at: string;
}

/** Lightweight emoji reaction — never triggers notification. */
export interface CommentReaction {
  id: string;
  user: CollabUserMini;
  emoji: string;
  created_at: string;
}

/** Response from GET /api/v1/projects/{id}/tasks/{tid}/attachments/{aid}/signed-url/ */
export interface SignedDownloadUrl {
  url: string;
  expires_at: string;
}
