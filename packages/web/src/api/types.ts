// Hand-maintained API types — edit manually.
//
// NOTE: despite the `generate:types` script in package.json, this file is NOT
// openapi-typescript output. It is a curated set of flat interfaces (some with
// issue-referencing JSDoc) kept in sync by hand against docs/api/openapi.json.
// Running `npm run generate:types` would overwrite this with a different
// (paths/components) shape and break the build — do not run it blindly. When the
// API schema changes, update the affected interfaces here by hand.
// Committed to version control so CI can typecheck without a running API.
//
// PARTLY GATED (#2633): scripts/check-web-types-drift.py (CI `lint:web-types-drift`,
// `make web-types-drift-check`) maps each interface here to its component schema in
// docs/api/openapi.json and fails when a field BOTH sides declare disagrees on
// primitive kind (number / string / boolean / array / object; inline object
// literals are followed). It does NOT check missing or extra fields, nullability,
// optionality, enum values or string formats, and it reads nothing outside this
// file — so `tsc --strict` plus that gate still does not prove an interface
// matches the server. Map a new interface (or list it as unmapped with a reason)
// in the script, or the gate fails.
//
// User ids: the auth User PK is an integer. Every user FK here is `number`.
// `/auth/me/` (`CurrentUser.id`) and the comment/mention author payloads encode
// the same PK as a decimal string — compare across the two with `isSameUser`
// (src/lib/userId.ts), never a bare `===`.
//
// What DID change: the Playwright mock layer is now bound to the schema at test
// time (#3440, packages/web/e2e/fixtures/schema-guard.ts). So a payload shape
// that reaches an e2e spec is checked; an interface in this file is not. When
// you edit one here, check it against docs/api/openapi.json by hand.

import type { ForecastDiagnosticWire } from '@/lib/forecastFlatMessage';

export type {};

/**
 * DRF PageNumberPagination envelope. The API uses PAGE_SIZE=50 globally
 * (settings/base.py).
 *
 * NOT every list endpoint returns it, despite what this comment used to claim.
 * Five nested list endpoints override `list()` and return a bare array —
 * `/projects/{id}/members/`, `/programs/{id}/members/`, both `mention-groups/`
 * routes and `/projects/{id}/phases/`. `useCurrentUserRole` and
 * `useProjectMembers` are written against the array and are correct; the
 * published schema is the artifact that is wrong there, tracked in #3649.
 * Reach for this type because you checked the endpoint, not by default.
 */
export interface PaginatedResponse<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

/**
 * A keyset (seek) page from an endpoint that supports `?pagination=keyset` —
 * today `GET /tasks/` (#3381). There is no `count` and no page number: follow
 * `next` until it is `null`. `previous` is always `null` (forward-only).
 */
export interface KeysetPaginatedResponse<T> {
  next: string | null;
  previous: string | null;
  results: T[];
}

/**
 * One row of `GET /schedule-tasks/` (#3382): the bar-drawing subset of a
 * `GET /tasks/` row. Every key carries the value the full list row carries for
 * the same task; the list's per-row annotations (notes, risks, links, blockers,
 * baselines, custom fields, edit capabilities) are absent, not defaulted.
 */
export interface TaskScheduleRow {
  id: string;
  short_id: string;
  short_id_display: string;
  name: string;
  wbs_path: string | null;
  status: string;
  status_source: string;
  board_lane: string;
  structure_role: string;
  own_status: string | null;
  own_estimate: number | null;
  auto_container: boolean;
  is_milestone: boolean;
  milestone_at_day_end: boolean;
  is_subtask: boolean;
  is_summary: boolean;
  is_phase: boolean;
  parent_id: string | null;
  duration: number;
  duration_is_placeholder: boolean;
  remaining_duration: number;
  percent_complete: number;
  planned_start: string | null;
  /** `planned_start`, else the sprint start (ADR-0168): the engine's start floor. */
  effective_start_floor: string | null;
  deadline: string | null;
  early_start: string | null;
  early_finish: string | null;
  scheduled_start: string | null;
  late_finish: string | null;
  total_float: number | null;
  free_float: number | null;
  is_critical: boolean | null;
  actual_start: string | null;
  actual_finish: string | null;
  optimistic_duration: number | null;
  most_likely_duration: number | null;
  pessimistic_duration: number | null;
  estimate_status: string | null;
  sprint: string | null;
  story_points: number | null;
  remaining_points: number | null;
  type: string;
  governance_class: string;
  delivery_mode: string;
  executor_kind: string;
  agent_state: string;
  server_version: number;
  /** `units` is a decimal string on the wire, e.g. `"0.50"`. */
  assignments: Array<{
    resource_id: string;
    resource_name: string;
    resource_kind?: ResourceKind;
    units: string;
  }>;
  labels: Array<{ id: string; name: string; color: string; position?: number }>;
}

/**
 * `GET /tasks/?project=…&ids_only=1&<shared filter keys>`: which of the project's tasks
 * match, unpaginated. The one match source for the Grid, Board and Schedule (ADR-1697),
 * so no view re-derives "overdue" or "blocked" on the client.
 */
export interface TaskMatchIds {
  /** Always `ids.length`. */
  count: number;
  ids: string[];
}

/** `GET /schedule-tasks/?project=` — every live task of a project as one page (#3382). */
export interface TaskScheduleBootstrap {
  count: number;
  /** Always null: the whole project is one page. */
  next: string | null;
  /** Always null. */
  previous: string | null;
  results: TaskScheduleRow[];
}

// ---------------------------------------------------------------------------
// Access / membership types (ADR-0061)
// ---------------------------------------------------------------------------

export interface UserSummary {
  id: number;
  username: string;
  email: string;
}

/**
 * Roster identity. `email` is null unless the caller is that member, a workspace
 * Admin, or an Admin of the roster being read (#1727).
 */
export interface RosterUserSummary extends Omit<UserSummary, 'email'> {
  email: string | null;
}

export interface ProjectMembership {
  id: string;
  server_version: number;
  project: string;
  user: number;
  user_detail: RosterUserSummary;
  role: number;
  role_label: string;
  /** ISO 8601 timestamp of when the member was added to the project. */
  joined_at: string;
  /** ISO 8601 timestamp of the last role change, or null if unchanged since joining. */
  role_changed_at: string | null;
  /** ISO 8601 timestamp this membership was last reinstated after a revoke, or null if it
   *  has never been revoked and re-added. The discriminator for joined_at: re-adding a
   *  revoked member keeps their original joined_at, so this is what tells "joined once,
   *  never left" apart from "was away and came back" (#3436). */
  reinstated_at: string | null;
  /** Count of other active (non-archived) projects this user belongs to, excluding this one (#598). */
  other_active_project_count: number;
  /** Names of those other projects, limited to ones the requesting user owns (visibility-gated). */
  other_active_project_names: string[];
}

export interface UserSearchResult {
  id: string;
  username: string;
  // email is intentionally NOT exposed by /users/search/ (#815) — the typeahead
  // matches on email server-side but never returns it, to prevent PII harvesting.
  display_name: string;
  initials: string;
}

/**
 * One result row from `GET /api/v1/me/search/` — the ⌘K global cross-program
 * Epic/Story omni-search (ADR-0508 D4, #2103). Hand-maintained (types.ts is not
 * codegen'd). `kind` distinguishes a committed schedule task from a program
 * backlog intake item so the palette routes to the schedule drawer vs. the
 * program backlog; `type` is the agile taxonomy value for the "Epic ▸ Story"
 * label. The breadcrumb is deliberately agile vocabulary (program / project /
 * parent epic names) and never a WBS code — `project_*` is null for a backlog
 * item, `parent_epic_*` is populated only for a story grouped under an epic.
 */
export interface OmniSearchResult {
  id: string;
  kind: 'task' | 'backlog_item';
  /** `milestone` is synthesized server-side from `is_milestone`, not a `TaskType`
   *  (ADR-0662) — the kinds are mutually exclusive, so a milestone never also
   *  arrives as its underlying agile type. */
  type: 'epic' | 'story' | 'task' | 'milestone';
  title: string;
  program_id: string | null;
  program_name: string | null;
  project_id: string | null;
  project_name: string | null;
  parent_epic_id: string | null;
  parent_epic_name: string | null;
}

// ---------------------------------------------------------------------------
// Program types (ADR-0070, #502)
// ---------------------------------------------------------------------------

/**
 * Program planning methodology — mirrors the API's Methodology enum and is
 * intentionally a string literal union so it survives JSON round-trips and
 * narrows naturally in switch statements.
 */
export type ProgramMethodology = 'WATERFALL' | 'AGILE' | 'HYBRID';

/**
 * `GET /{projects|programs}/{id}/methodology-provenance/` and
 * `GET /workspace/methodology-provenance/` (ADR-1721).
 *
 * `set_at: null` means nobody has set the methodology. A missing `set_at` means the
 * server does not know, which is not the same thing.
 */
export interface MethodologyProvenanceResponse {
  created_at?: string;
  set_at?: string | null;
  set_by?: string | null;
}

/**
 * Workspace policy for how the default methodology cascades to programs/projects
 * (ADR-0107, issue 955). Because methodology is NOT-NULL on every scope (no null
 * "inherit" sentinel), inheritance is policy-driven: `inherit` locks the per-scope
 * affordance to the workspace default (picker read-only); `suggest` (OSS default)
 * lets programs/projects override; `enforce` is the Enterprise hard lock — OSS
 * stores it but degrades it to `suggest` (no provider registered).
 */
export type MethodologyOverridePolicy = 'inherit' | 'suggest' | 'enforce';

/**
 * Resolved working-calendar payload embedded on Project/Program reads (ADR-0441,
 * issue #1987). `working_days` is a single integer bitmask (Mon=1, Tue=2, Wed=4,
 * Thu=8, Fri=16, Sat=32, Sun=64) — the same shape `describeWorkingDays` expects,
 * NOT a per-day array. `holiday_count` is the number of exception rows on the
 * calendar (0 for a plain work-week with no holidays configured).
 */
export interface EffectiveCalendar {
  id: string;
  name: string;
  working_days: number;
  hours_per_day: number;
  timezone: string;
  holiday_count: number;
}

/**
 * The composed calendar a project's CPM pass schedules with (#4170) — detail
 * responses only (`ProjectDetailSerializer.scheduling_calendar`). Unlike
 * {@link EffectiveCalendar} (the resolved BASE calendar, holiday count only),
 * this is the overlay of every applied calendar (base + layers): the AND-ed
 * weekday mask and the union of their exception ranges, inclusive ISO dates.
 * The Schedule's drag/resize/keyboard preview steps on it. Ranges arrive sorted
 * but may overlap — readers merge them (`workers/workingCalendar.ts`).
 */
export interface SchedulingCalendar {
  working_days: number;
  exceptions: { start: string; end: string }[];
}

/**
 * Which scope supplied a project's `effective_calendar` (ADR-0441, issue #1987):
 * the project's own override, its program, the workspace default, or nothing up
 * the chain (the hardcoded Mon-Fri/8h/UTC system default).
 */
export type ProjectCalendarSource = 'project' | 'program' | 'workspace' | 'system_default';

/**
 * Which scope supplied a program's `effective_calendar` (ADR-0441, issue #1987).
 * A program has no calendar of its own to report as the source — it is the top
 * of the Project → Program chain, so the source is either its own override
 * (`program`), the workspace default, or the system default.
 */
export type ProgramCalendarSource = 'program' | 'workspace' | 'system_default';

/**
 * Cascade policy for the workspace default working calendar (ADR-0441, issue
 * #1987). Mirrors `MethodologyOverridePolicy`: `inherit` locks the per-scope
 * affordance to the workspace default (picker read-only downstream); `suggest`
 * (OSS default) lets programs/projects override; `enforce` is the Enterprise
 * hard lock — OSS stores it but degrades it to `suggest` (no provider registered).
 */
export type CalendarOverridePolicy = 'inherit' | 'suggest' | 'enforce';

/**
 * Which tier supplied the timezone a project's quiet-hours window is read in
 * (issue #3377), reported read-only as `quiet_hours_timezone_source` on
 * `GET /api/v1/projects/<id>/notification-preferences/`. Mirrors the OpenAPI
 * `QuietHoursTimezoneSourceEnum`.
 *
 * The chain resolves top-down and stops at the first usable value: the
 * project's own `timezone`, the workspace default, the server's Django
 * `TIME_ZONE`, then UTC. It is reported because the winning tier is not
 * derivable from the values — a project and a workspace set to the same zone
 * are indistinguishable from outside.
 *
 * In normal operation only `project` and `workspace` occur; `server` (no
 * workspace row yet) and `fallback` (no tier usable at all) are degradation
 * signals.
 */
export type QuietHoursTimezoneSource = 'project' | 'workspace' | 'server' | 'fallback';

/**
 * Program health override. ``AUTO`` defers to the (future) rollup; the explicit
 * values are PM overrides. Mirrors ``apps.projects.models.Health`` (issue #523).
 */
export type ProgramHealth = 'AUTO' | 'ON_TRACK' | 'AT_RISK' | 'CRITICAL';

/**
 * What a program does when a cross-project dependency slips (issue 529). Mirrors
 * ``apps.projects.models.SlipPropagation``. Direct column, default `warn`.
 */
export type ProgramSlipPropagation = 'none' | 'warn' | 'block';

/**
 * How project health rolls up into the program health dot (ADR-0169, #527).
 * Mirrors ``apps.projects.models.AggregationPolicy``. Direct column, default
 * `worst`. Read-only on this serializer — writes go through the dedicated
 * `/rollup-config/` action.
 */
export type ProgramRollupAggregationPolicy = 'worst' | 'average' | 'weighted_by_budget' | 'task_weighted';

/**
 * Program listing scope. Queryset enforcement is a future change; the field is
 * stored and rendered today. Mirrors ``apps.projects.models.Visibility`` (#523).
 */
export type ProgramVisibility = 'WORKSPACE' | 'PRIVATE';

/**
 * Project health override (issue #520). Reuses the same enum values as Program
 * — both surface the same chip palette and labels. Defined as a distinct alias
 * so call sites read self-describingly even though the value set is identical.
 */
export type ProjectHealth = ProgramHealth;

/**
 * Project listing scope (issue #520). Same value set as ``ProgramVisibility``;
 * see that type's note about queryset enforcement landing in a future change.
 */
export type ProjectVisibility = ProgramVisibility;

/**
 * Default landing view when a project is opened without a view in the URL
 * (issue #520). Drives the redirect target only — every view stays reachable
 * by direct URL regardless of this preference.
 */
export type ProjectDefaultView = 'SCHEDULE' | 'BOARD' | 'TABLE' | 'OVERVIEW';

/**
 * Who may see the per-run attribution (which member triggered a Monte Carlo run)
 * on the forecast-history list (ADR-0144, issue 1232). `admin_owner` preserves the
 * historical default exactly; `scheduler_plus` widens it to Scheduler and above;
 * `none` hides attribution from everyone. Inheritable Workspace → Program → Project.
 *
 * The members are the **wire** values — Django's `MCAttributionAudience` TextChoices,
 * surfaced as `McHistoryAttributionAudienceEnum` in `docs/api/openapi.json`. They were
 * transcribed here in TypeScript's usual SCREAMING_CASE union style, which the
 * serializer's `ChoiceField` rejects with a 400 on write and matches nothing on read
 * (#2841). Do not re-case them: this file is hand-maintained (#2609) with no drift gate.
 */
export type MCAttributionAudience = 'admin_owner' | 'scheduler_plus' | 'none';

/**
 * Workspace policy for downstream forecast-history overrides (ADR-0144). Shares
 * the three-value `TermOverridePolicy` shape used by every other override policy:
 * `inherit`/`suggest` both let programs/projects override (OSS honors them
 * identically); `enforce` pins the workspace values and is Enterprise-enforced —
 * OSS stores it but never enforces the lock downstream. The old `allow`/`lock`
 * pair was a frontend-only invention the backend never accepted (#2010).
 */
export type MCHistoryOverridePolicy = 'inherit' | 'suggest' | 'enforce';

/** Hard ceiling on the retained-run count, enforced server-side (ADR-0144). */
export const MC_HISTORY_RETENTION_MIN = 1;
export const MC_HISTORY_RETENTION_MAX = 500;

/** Server-enforced bounds of the near-critical float threshold, in working days (#4907). */
export const NEAR_CRITICAL_THRESHOLD_MIN = 1;
export const NEAR_CRITICAL_THRESHOLD_MAX = 260;

/**
 * What happens to a task's percent-complete when its duration changes (ADR-0151,
 * issue 1254). `keep` (default) leaves the entered % untouched; `prorate` scales
 * it by the duration ratio server-side; `confirm` keeps the % server-side and the
 * desktop client offers an inline opt-in "Recalc %?" prompt. Inheritable
 * Workspace → Program → Project.
 */
export type DurationChangePercentPolicy = 'keep' | 'prorate' | 'confirm';

/**
 * Story-point estimation scale (ADR-0510, #2027). Governs which point picker and
 * display label a client renders for the stored integer `story_points` — never the
 * stored value or any velocity/rollup math. T-shirt sizes map to integers
 * client-side (see `lib/storyPoints.ts`). Inheritable Workspace → Program → Project.
 */
export type EstimationScale = 'fibonacci' | 'linear' | 'tshirt';

/**
 * Product-backlog prioritization scoring model for a project (ADR-0105 §3, #922).
 * `none` hides the scoring surface (pure manual drag); the others drive which
 * distinct Task input columns feed the computed prioritization score.
 */
export type PrioritizationModel = 'none' | 'wsjf' | 'rice' | 'value_effort';

/**
 * Estimate-governance mode for a project (ADR-0041, #769). `open` = any member
 * writes estimates; `suggest_approve` = members propose, a Scheduler approves;
 * `pm_only` = only Schedulers write. Scheduler+-writable server-side.
 */
export type EstimationMode = 'open' | 'suggest_approve' | 'pm_only';

/**
 * One row of a task's duration-change audit trail (ADR-0151, issue 1254), read
 * from `GET /api/v1/tasks/{id}/duration-events/`. Append-only;
 * `percent_complete_after` is set only when the policy mutated the % (prorate).
 * `actor_name` is null for automated (CPM-cascade) events.
 */
export interface TaskDurationChangeEvent {
  id: string;
  task: string;
  /** @deprecated Same value as `actor_id`; removed after one minor release (#4479). */
  actor: number | null;
  /** The acting user's integer id; null for automated events. Compare with `isSameUser`. */
  actor_id: number | null;
  actor_name: string | null;
  old_duration: number;
  new_duration: number;
  percent_complete_at_change: number;
  percent_complete_after: number | null;
  policy_applied: DurationChangePercentPolicy;
  source: 'user_edit' | 'cpm_cascade';
  sprint: string | null;
  created_at: string;
}

export interface Program {
  id: string;
  server_version: number;
  /**
   * Whether **the requesting user** has pinned this program (#2390, ADR-0627).
   * Private to its owner: answers "did I pin it", never "who pinned it".
   * Distinct from `TaskNote.pinned` / `TaskAttachment.is_pinned`, which are
   * shared curation any project writer may toggle.
   */
  is_pinned: boolean;
  name: string;
  description: string;
  /**
   * The program **key** (ADR-1237): a lowercase slug, unique and case-insensitive,
   * and the form the program takes in URLs (`/programs/atlas-platform-launch/…`).
   * The wire name stays `code`.
   */
  code: string;
  /**
   * Retired keys this program holds (ADR-1237 cap of 10). `null` on the list
   * endpoint, a number on retrieve/update — the settings page reads it to make
   * the key read-only at the cap.
   */
  retired_key_count?: number | null;
  methodology: ProgramMethodology;
  /** Read-only server-resolved methodology (ADR-0107): program ?? workspace, gated
   *  by the workspace policy. `inherited_methodology` is the workspace default the
   *  program shows under an active lock or when its own value is ignored. */
  effective_methodology: ProgramMethodology;
  inherited_methodology: ProgramMethodology;
  /** Iteration-container label override (ADR-0116, #1106). null = inherit the
   *  workspace default. */
  iteration_label: string | null;
  /** Read-only label inherited when the override is null — the workspace default. */
  inherited_iteration_label: string;
  /** Sharing overrides (ADR-0135). null = inherit the workspace value. */
  public_sharing: boolean | null;
  allow_guests: boolean | null;
  /** Read-only server-resolved effective values (program override ?? workspace). */
  effective_public_sharing: boolean;
  effective_allow_guests: boolean;
  /** Read-only values inherited if the override were cleared (the workspace value). */
  inherited_public_sharing: boolean;
  inherited_allow_guests: boolean;
  /** Forecast-history overrides (ADR-0144, issue 1232). null = inherit the workspace value. */
  mc_history_enabled: boolean | null;
  mc_history_retention_cap: number | null;
  mc_history_attribution_audience: MCAttributionAudience | null;
  /** Read-only server-resolved effective values (program override ?? workspace). */
  effective_mc_history_enabled: boolean;
  effective_mc_history_retention_cap: number;
  effective_mc_history_attribution_audience: MCAttributionAudience;
  /** Read-only values inherited if the override were cleared (the workspace value). */
  inherited_mc_history_enabled: boolean;
  inherited_mc_history_retention_cap: number;
  inherited_mc_history_attribution_audience: MCAttributionAudience;
  /**
   * Attachment-policy overrides (ADR-0153, issue 976). `attachments_enabled`: null =
   * inherit the workspace value. `allowed_attachment_types` is tri-state:
   * null = inherit, [] = explicit empty, [...] = explicit allow-list.
   */
  attachments_enabled: boolean | null;
  allowed_attachment_types: string[] | null;
  /** Read-only server-resolved policy (program override ?? workspace, denylist subtracted). */
  effective_attachments_enabled: boolean;
  effective_allowed_attachment_types: string[];
  /**
   * Team consent over AI/MCP agent reads at program scope (ADR-0678, issue 2482).
   * `null` = no opinion (inherit); `false` = closed to agent reads for this program
   * and every project under it. Restrictive-only: no scope grants over a denial.
   */
  mcp_enabled: boolean | null;
  effective_mcp_enabled: boolean;
  inherited_mcp_enabled: boolean;
  /** Read-only values inherited if the override were cleared (the workspace value). */
  inherited_attachments_enabled: boolean;
  inherited_allowed_attachment_types: string[];
  /** Duration-change percent policy override (ADR-0151, issue 1254). null = inherit
   *  the workspace value. */
  task_duration_change_percent_policy: DurationChangePercentPolicy | null;
  /** Read-only server-resolved effective policy (program override ?? workspace). */
  effective_task_duration_change_percent_policy: DurationChangePercentPolicy;
  /** Read-only policy inherited if the override were cleared (the workspace value). */
  inherited_task_duration_change_percent_policy: DurationChangePercentPolicy;
  /** Near-critical float threshold override, 1–260 working days (#4907). null = inherit. */
  near_critical_threshold_days: number | null;
  /** Read-only resolved threshold in working days (override ?? inherited). */
  effective_near_critical_threshold_days: number;
  /** Read-only threshold inherited if the override were cleared. */
  inherited_near_critical_threshold_days: number;
  /** Estimation-scale override (ADR-0510, #2027). null = inherit the workspace value. */
  estimation_scale: EstimationScale | null;
  /** Read-only server-resolved effective scale (program override ?? workspace). */
  effective_estimation_scale: EstimationScale;
  /** Read-only scale inherited if the override were cleared (the workspace value). */
  inherited_estimation_scale: EstimationScale;
  /** Sprint-picker "Ready only" default override (ADR-0758, #2670). null = inherit
   *  the workspace value. Advisory only — governs which stories the sprint story
   *  picker shows by default, never a commit-time block. */
  sprint_picker_ready_only_default: boolean | null;
  /** Read-only server-resolved effective default (program override ?? workspace). */
  effective_sprint_picker_ready_only_default: boolean;
  /** Read-only default inherited if the override were cleared (the workspace value). */
  inherited_sprint_picker_ready_only_default: boolean;
  /**
   * Calendar override (ADR-0441, issue #1987). null = inherit the workspace
   * calendar (or the system default when the workspace has none set either).
   */
  calendar: string | null;
  /**
   * Read-only server-resolved calendar (program override ?? workspace default),
   * or null when nothing up the chain sets one (CPM then uses the hardcoded
   * Mon-Fri/8h/UTC system default). Optional — absent on a stale cached response
   * from before #1987 shipped.
   */
  effective_calendar?: EffectiveCalendar | null;
  /**
   * Read-only calendar this program would show if its own override were cleared
   * (the workspace value), or null for the system default.
   */
  inherited_calendar?: EffectiveCalendar | null;
  /** Which scope supplied `effective_calendar`. */
  calendar_source?: ProgramCalendarSource;
  /** Cross-project dependency slip behaviour (issue 529). Direct column (default
   *  `warn`), not inheritable, so it carries no effective/inherited pair.
   *  Bulk-editable from the Workspace → Programs matrix (issue 1283). */
  risk_slip_propagation: ProgramSlipPropagation;
  /** Days behind baseline at which a cross-project predecessor counts as slipping (issue 529), 1–30
   *  (default 3). Bulk-editable from the Workspace → Programs matrix (issue 1283). */
  risk_escalation_days: number;
  /** Rollup config (ADR-0169, #527) — which KPIs the program overview surfaces.
   *  Read-only here; writes go through the dedicated `/rollup-config/` action. */
  rollup_enabled_kpis: string[];
  /** Read-only here; writes go through the dedicated `/rollup-config/` action. */
  rollup_aggregation_policy: ProgramRollupAggregationPolicy;
  /** PM health override; AUTO defers to the rollup. */
  health: ProgramHealth;
  /** Headline target finish date as an ISO `YYYY-MM-DD` string, or null when the
   *  program is open-ended (issue 560). Read/write; ADMIN+ to set. */
  target_date: string | null;
  /** Workspace or private listing scope. */
  visibility: ProgramVisibility;
  /** Accent color as #RRGGBB hex, or null when unset (#698). */
  color: string | null;
  /** User PK (integer) of the displayed program lead, or null when unset. */
  lead: number | null;
  /** Read-only nested user payload for the lead — null when ``lead`` is null. */
  lead_detail: { id: number; username: string; email: string | null } | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  /**
   * Caller's role ordinal on the program (see `@/lib/roles`: Viewer 1 … Owner 400),
   * or `null` when not a member. Absence is always `null` — never the number 0,
   * which is a permanently unassigned ordinal (ADR-0072 Amendment 1).
   */
  my_role: number | null;
  my_role_label: string | null;
  /** Live counts annotated on the list endpoint — defaults to 0. */
  project_count: number;
  member_count: number;
  /** True when this is bundled demo data (any project is_sample) (#375). */
  is_sample: boolean;
  /**
   * The day this sample's relative dates were anchored (#3481, ADR-1175).
   *
   * `null` for a program a person created, and `null` for a sample loaded before
   * #3481 — those carry no anchor, so `POST /programs/{id}/shift-sample-dates/`
   * refuses and the banner tells the user to reload instead.
   */
  sample_anchor_date: string | null;
  /**
   * Calendar days since `sample_anchor_date` — how far the demo has drifted.
   *
   * A **server** fact, never a client subtraction: the program banner and the
   * per-project indicator both render it, and two components computing it
   * independently is how they end up disagreeing. `null` whenever
   * `sample_anchor_date` is.
   */
  sample_days_stale: number | null;
  /** Lifecycle (#530) — closed programs are read-only at the program shell. */
  is_closed: boolean;
  closed_at: string | null;
  closed_by: number | null;
}

export interface ProgramMembership {
  id: string;
  server_version: number;
  program: string;
  user: number;
  user_detail: RosterUserSummary;
  role: number;
  role_label: string;
  /** Freeform functional-role label such as "Product Owner"; "" when unset (#565).
   *  Descriptive only: it grants nothing, unlike `role` / `role_label`. */
  role_title: string;
  /** ISO 8601 timestamp of when the member was added to the program (#878). */
  joined_at: string;
  /** ISO 8601 timestamp of the last role change, or null if unchanged since joining (#878). */
  role_changed_at: string | null;
  /** ISO 8601 timestamp this membership was last reinstated after a revoke, or null if it
   *  has never been revoked and re-added — mirrors ProjectMembership's field (#3436). */
  reinstated_at: string | null;
}

// ---------------------------------------------------------------------------
// Risk Register types (issues #52, #221). Hand-authored until openapi-typescript regeneration.
export interface Risk {
  id: string;
  /** Raw per-project decimal risk sequence as a string (e.g. "7"); #929 moved
   *  risks off the shared hex counter. Render `short_id_display`/`qualified_id`
   *  rather than formatting this directly. */
  short_id: string;
  /** Server-formatted compact identifier, e.g. "R-007" (#929). */
  short_id_display: string;
  /** Server-formatted fully-qualified identifier for exports / cross-project
   *  surfaces, e.g. "PLAT-R-007", or the compact form when the project has no
   *  code (#929). */
  qualified_id: string;
  server_version: number;
  project: string;
  title: string;
  description: string;
  status: 'OPEN' | 'MITIGATING' | 'RESOLVED' | 'ACCEPTED' | 'CLOSED';
  probability: number;
  impact: number;
  /** Computed by the API: probability × impact (1–25). */
  severity: number;
  owner: number | null;
  /** Display name for the owner — first+last, falls back to username. Null when unassigned. */
  owner_name?: string | null;
  /** 1–2 char initials for the owner — used in matrix bubbles and the register table avatar. */
  owner_initials?: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  tasks: string[];
  // Risk framework fields (ADR-0043, wave 7 issue #221) — all optional/nullable
  category?: 'TECHNICAL' | 'EXTERNAL' | 'ORGANIZATIONAL' | 'PROJECT_MANAGEMENT' | null;
  response?: 'AVOID' | 'MITIGATE' | 'TRANSFER' | 'ACCEPT' | null;
  mitigation_due_date?: string | null;
  trigger?: string;
  contingency?: string;
  /** Long-form PM annotations (ADR-0048). Empty string when unset. */
  notes: string;
}

// Risk comments — append-only discussion thread (ADR-0044, issue #244)
export interface RiskCommentAuthor {
  id: string;
  display_name: string;
}

export interface RiskComment {
  id: string;
  author: RiskCommentAuthor | null;
  message: string;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Program ceremony templates + phase-gate config (ADR-0079, issue #528)
// ---------------------------------------------------------------------------

export type CeremonyCadenceType = 'weekly' | 'biweekly' | 'monthly' | 'on_milestone';

export interface CeremonyTemplate {
  id: string;
  server_version: number;
  program: string;
  name: string;
  cadence_type: CeremonyCadenceType;
  /** Day specifier — weekday slug, "1st-thursday" form, or "" for on_milestone. */
  cadence_day: string;
  /** ISO time "HH:MM:SS" or null for on_milestone. */
  cadence_time: string | null;
  duration_minutes: number;
  owner_role: string;
  enabled: boolean;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface PhaseGateConfig {
  id: string;
  server_version: number;
  program: string;
  enabled: boolean;
  invite_template: string;
  updated_at: string;
}

// ===========================================================================
// CLIENT-PROJECTED SHAPES (camelCase) — NOT the wire contract.
//
// Unlike every interface above (snake_case, mirroring the DRF serializers),
// the Workspace block below is the *post-transform* output of the settings
// hooks (features/settings/hooks/useWorkspaceSettings.ts etc.), which map the
// snake_case API response (apps/workspace/serializers.py) into camelCase for
// the UI. Do NOT treat these as the schema: `fiscalYearStartMonth`, `workWeek`,
// `roleValue`, `projectCount`, `createdAt`, … do not exist on the wire — the
// serializer emits `fiscal_year_start_month`, `work_week`, `role_value`, etc.
// The OpenAPI schema (docs/api/openapi.json) is the authoritative wire shape.
// ---------------------------------------------------------------------------
// Workspace settings types (ADR-0032, #517–#520)
// ===========================================================================

/** Cascade policy for `publicSharing` (ADR-0135, #978). Mirrors `MethodologyOverridePolicy`. */
export type PublicSharingOverridePolicy = 'inherit' | 'suggest' | 'enforce';

/** Cascade policy for the workspace default iteration-container label (ADR-0116, #1106). */
export type IterationLabelOverridePolicy = 'inherit' | 'suggest' | 'enforce';

/** Cascade policy for the workspace attachment policy (ADR-0153, issue 976). */
export type AttachmentsOverridePolicy = 'inherit' | 'suggest' | 'enforce';

/** Cascade policy for the workspace task-duration-change-percent default (ADR-0151, issue 1254). */
export type TaskDurationChangePercentOverridePolicy = 'inherit' | 'suggest' | 'enforce';

/** A workspace area a workspace Admin can turn off for everyone (ADR-1460). */
export type WorkspaceCapabilityKey = 'agile' | 'resources' | 'time_cost' | 'agents';

/** One entry of ``capabilities[]`` on ``GET /workspace/`` and ``/workspace/capabilities/`` (ADR-1460). */
export interface WorkspaceCapability {
  key: WorkspaceCapabilityKey;
  enabled: boolean;
  /** True only for ``agents``: the server refuses MCP tokens while it is off. */
  enforced: boolean;
  /** Who last flipped it. Only a signed-in workspace Admin gets a name; else ``null``. */
  changed_by: string | null;
  changed_at: string | null;
}

/**
 * Workspace-level settings returned by GET /workspace/ and accepted by PATCH
 * /workspace/. `subdomain` is read-only on the wire and never sent in PATCH.
 */
export interface WorkspaceSettings {
  name: string;
  /** Read-only — set at workspace creation; never sent in PATCH. */
  subdomain: string;
  timezone: string;
  /** Fiscal-year anchor month, 1 (January) – 12 (December). */
  fiscalYearStartMonth: number;
  /** Fiscal-year anchor day of month, 1 – 31 (validated against the month). */
  fiscalYearStartDay: number;
  /** Read-only human label derived from month/day, e.g. "April 6". */
  fiscalYearStartDisplay: string;
  /** 7 booleans, Monday (index 0) through Sunday (index 6). */
  workWeek: boolean[];
  defaultProjectView: string;
  allowGuests: boolean;
  /** Members with guest status; read-only, served on the workspace-admin `/workspace/` route (#5102). Optional so a pre-0.5 server reads as unknown. */
  guestCount?: number;
  publicSharing: boolean;
  /** Cascade policy for `publicSharing` (ADR-0135, #978). `inherit`/`suggest`
   *  (OSS) let programs/projects narrow or widen freely; `enforce` is the
   *  Enterprise hard lock (stored, never enforced in OSS). */
  publicSharingOverridePolicy: PublicSharingOverridePolicy;
  /** Workspace-wide default iteration-container label (ADR-0116, #1106) — the
   *  root of the Workspace → Program → Project inheritance chain. */
  iterationLabel: string;
  /** Cascade policy. `inherit`/`suggest` (OSS) let lower scopes override;
   *  `enforce` locks the term and is an Enterprise capability (no-op in OSS). */
  iterationLabelOverridePolicy: IterationLabelOverridePolicy;
  /** Forecast-history config (ADR-0144, issue 1232) — the root of the
   *  Workspace → Program → Project inheritance chain (non-null at this scope). */
  mcHistoryEnabled: boolean;
  /** Retained-run cap; clamped server-side to [1, 500]. */
  mcHistoryRetentionCap: number;
  mcHistoryAttributionAudience: MCAttributionAudience;
  /** `allow` lets lower scopes override; `lock` is Enterprise-enforced (no-op in OSS). */
  mcHistoryOverridePolicy: MCHistoryOverridePolicy;
  /** Workspace-wide default planning methodology (ADR-0107, issue 955) — the
   *  non-null root of the Workspace → Program → Project methodology chain. New
   *  projects pre-fill from this default. */
  methodology: ProgramMethodology;
  /** How the workspace default cascades. `inherit` locks the per-scope affordance
   *  to the default; `suggest` (OSS default) lets programs/projects override;
   *  `enforce` is the Enterprise hard lock (no-op in OSS — stored, never enforced). */
  methodologyOverridePolicy: MethodologyOverridePolicy;
  /** Per-workspace attachment policy (ADR-0153, issue 976) — the non-null root of the
   *  Workspace → Program → Project chain. `attachmentsEnabled` gates task file
   *  uploads (external links are unaffected); `allowedAttachmentTypes` is the MIME
   *  allow-list seeded from the system default (the security denylist is always
   *  subtracted server-side). */
  attachmentsEnabled: boolean;
  /** Workspace area switches (ADR-1460); empty when the server sends none. */
  capabilities: WorkspaceCapability[];
  /** Token requests refused since Agents was turned off; null when not applicable. */
  agentRefusalsSinceOff?: number | null;
  /**
   * In-product feedback / report-a-bug control (#2392). `feedbackEnabled` false
   * hides it entirely for locked-down installs; `feedbackUrl` repoints it at the
   * operator's own tracker. An empty URL means the built-in public tracker —
   * resolved client-side, never stored, so an upgrade can move the default.
   */
  feedbackEnabled: boolean;
  feedbackUrl: string;
  allowedAttachmentTypes: string[];
  /** `suggest`/`inherit` (OSS) let lower scopes override freely; `enforce` is the
   *  Enterprise hard lock (stored, never enforced in OSS). */
  attachmentsOverridePolicy: AttachmentsOverridePolicy;
  /**
   * Workspace-scope agent read consent (ADR-0678). Non-null root of the cascade:
   * `false` closes agent reads for every program and project, and no lower scope
   * can re-enable them (restrictive-only).
   */
  mcpEnabled: boolean;
  /** Workspace-wide default for what happens to a task's % complete when its
   *  duration changes (ADR-0151, issue 1254) — the non-null root of the
   *  Workspace → Program → Project chain. */
  taskDurationChangePercentPolicy: DurationChangePercentPolicy;
  /** Workspace root near-critical float threshold, 1–260 working days (#4907). */
  nearCriticalThresholdDays: number;
  /** `suggest`/`inherit` (OSS) let programs/projects override; `enforce` is the
   *  Enterprise hard lock (stored, never enforced in OSS). */
  taskDurationChangePercentOverridePolicy: TaskDurationChangePercentOverridePolicy;
  /** Workspace-wide default estimation scale (ADR-0510, #2027) — the non-null root of
   *  the Workspace → Program → Project chain. No override policy: freely overridable
   *  at every scope (no enforcement seam). */
  estimationScale: EstimationScale;
  /** Workspace-wide default for the sprint story picker's "Ready only" filter
   *  (ADR-0758, #2670) — the non-null root of the Workspace → Program → Project
   *  chain. No override policy: advisory UI guidance, freely overridable at every
   *  scope, never a commit-time block. */
  sprintPickerReadyOnlyDefault: boolean;
  /** Workspace-wide default working calendar (ADR-0441, issue #1987) — the root of
   *  the Project → Program → Workspace → system-default chain. null = fall through
   *  to the system default (Mon–Fri, 8h/day); we do not materialize a system-default
   *  Calendar row. */
  calendar: string | null;
  /** `suggest`/`inherit` (OSS) let programs/projects override; `enforce` is the
   *  Enterprise hard lock (stored, never enforced in OSS). */
  calendarOverridePolicy: CalendarOverridePolicy;
  /** Read-only public serve URL for the uploaded workspace logo (#969, ADR-0149),
   *  or null when no logo is set. Carries a `?v=` cache-buster keyed to updated_at. */
  logoUrl: string | null;
}

/**
 * A single workspace member row returned by GET /workspace/members/ and PATCH
 * /workspace/members/{user_id}/.
 */
export interface WorkspaceMember {
  id: string;
  name: string;
  initials: string;
  color: string;
  email: string;
  /** Human-readable role label e.g. "Admin". */
  role: string;
  /** Integer role value: MEMBER=100, ADMIN=300, OWNER=400. */
  roleValue: number;
  groups: string[];
  projectCount: number;
  /** Human-readable last-active string (may be null from the API). */
  lastActive: string | null;
  status: 'active' | 'guest' | 'deactivated';
  sso: boolean;
  twoFa: boolean;
  /**
   * False when the account has no usable local password (an SSO-only member) —
   * the members a set-password link applies to (#5066). `undefined` when the
   * server withheld it: only Admin/Owner callers receive the field.
   */
  hasPassword?: boolean;
  /** Baseline availability, 0–100 (#542). 100 = fully available. */
  availabilityPercent: number;
  /** ISO date the baseline starts applying, or null for no start bound. */
  availabilityEffectiveFrom: string | null;
  /** ISO date the baseline stops applying, or null for open-ended. */
  availabilityEffectiveTo: string | null;
  availabilityNotes: string;
}

/**
 * One workspace invite row returned by GET /workspace/invites/.
 *
 * The endpoint defaults to `?status=pending`; pass a terminal status or `all` to
 * read the invite history, where `acceptedAt`/`acceptedBy` are populated (#2911).
 */
export interface WorkspaceInvite {
  id: string;
  email: string;
  /** Human-readable role label. */
  role: string;
  /** Integer role value. */
  roleValue: number;
  status: string;
  /** Initials of the inviter, or null when unknown. */
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
  /** When the invite was taken up; null on every non-accepted row. */
  acceptedAt: string | null;
  /** Initials of whoever accepted it, or null when it was never accepted. */
  acceptedBy: string | null;
}

/**
 * Subset of WorkspaceInvite used in the Members page pending-invite section —
 * matches the legacy stub shape so the existing component keeps compiling.
 */
export interface PendingInvite {
  /** Same as `WorkspaceInvite.id` — kept so revoke can reference it. */
  id: string;
  email: string;
  role: string;
  /** Initials of the sender (mapped from `invited_by`). */
  sentBy: string;
  /** Human-readable relative time (mapped from `created_at`). */
  sentAt: string;
}

/**
 * A member entry nested inside a WorkspaceGroup.
 */
export interface WorkspaceGroupMember {
  id: string;
  name: string;
  initials: string;
  color: string;
}

/**
 * A project a workspace group grants access to, with the conferred role (#2253).
 */
export interface WorkspaceGroupProject {
  /** Project UUID — used to revoke the grant. */
  id: string;
  name: string;
  /** Conferred role ordinal (Role enum; always < Owner). */
  role: number;
  /** Human-readable role label, e.g. "Team Member". */
  roleLabel: string;
}

/**
 * A workspace group row returned by GET /workspace/groups/.
 */
export interface WorkspaceGroup {
  id: string;
  name: string;
  description: string;
  /** Initials of the lead user, or null when unset. */
  lead: string | null;
  /** UUID of the lead user, or null when unset. */
  leadUserId: string | null;
  memberCount: number;
  members: WorkspaceGroupMember[];
  /** Projects this group grants access to, with the conferred role. */
  projects: WorkspaceGroupProject[];
}

// ---------------------------------------------------------------------------
// Agent-action audit log (ADR-0112, #1805) — the oversight-panel projection (#2020)
// ---------------------------------------------------------------------------

/** The decision outcome recorded for an agent action (AgentActionVerdict). */
export type AgentActionVerdict = 'allowed' | 'refused' | 'requires_approval';

/**
 * Why a refused action was refused (AgentActionRefusalReason). Empty string for
 * allowed actions. `identity` = no/invalid actor; `policy` = actor known but a
 * capability/permission was denied.
 */
export type AgentActionRefusalReason = 'identity' | 'policy' | '';

/**
 * What kind of actor performed the action. `mcp_token` is an agent's own call;
 * `person` is a person acting on an agent through the control plane (pause,
 * resume, scope edit, revoke — #4814), recorded in the same hash chain.
 */
export type AgentActorKind = 'mcp_token' | 'person';

/**
 * Non-hashed refusal telemetry attached to a refused action (ADR-0421, #1850).
 * `constraint` is the finer guard that fired; `projected_impact` is the durable
 * slot the 0.6 gated-write surface populates (an empty object until then).
 */
export interface AgentActionRefusalDetail {
  constraint: string;
  projected_impact: Record<string, unknown>;
}

/**
 * One append-only, hash-chained record of an MCP/agent decision, as read by the
 * team-facing `GET /api/v1/agent-actions/` log. Maps 1:1 to AgentActionSerializer.
 * The chain fields (`sequence`, `record_hash`, `payload_hash`) are integrity
 * anchors, not secrets; only the 8-char `actor_token_prefix` is exposed, never
 * token material. `refusal_detail` is null for allowed actions.
 */
export interface AgentAction {
  id: string;
  schema_version: number;
  sequence: number;
  actor_kind: AgentActorKind;
  actor_token_prefix: string;
  /** User PK (integer) of the accountable human who owns the acting token, or null. */
  principal: number | null;
  action: string;
  method: string;
  object_type: string;
  object_id: string;
  /** UUID of the project the action targeted, or null. */
  project: string | null;
  capability_used: string;
  verdict: AgentActionVerdict;
  refusal_reason: AgentActionRefusalReason;
  refusal_detail: AgentActionRefusalDetail | null;
  engine_version: string;
  payload_hash: string;
  record_hash: string;
  summary: string;
  occurred_at: string;
}


// ---------------------------------------------------------------------------
// Workspace Agents page + control plane (#4814, #4757)
// ---------------------------------------------------------------------------

/**
 * A capability level on the ladder none < read < propose < write. `propose` is
 * shown as "Dry run" in 0.5 (#1813); `write` is the 0.6 committing path and the
 * server refuses to grant it.
 */
export type AgentScopeLevel = 'none' | 'read' | 'propose' | 'write';

/** Area → level. Keys are the `areas[].key` values from `GET /agents/`. */
export type AgentScope = Record<string, AgentScopeLevel>;

export interface AgentPerson {
  id: number;
  name: string;
}

export interface AgentRow {
  id: string;
  name: string;
  token_prefix: string;
  principal: AgentPerson;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  /** Null when running. `paused_by` is null only when that account was deleted. */
  paused: { paused_at: string; paused_by: AgentPerson | null } | null;
  /** The stored grant. */
  scope: AgentScope;
  /** The grant ∩ what the principal can do now — what the server enforces. */
  effective_scope: AgentScope;
  /** `summary` is empty and `redacted` true when its project is not readable. */
  last_action: {
    occurred_at: string;
    verdict: AgentActionVerdict;
    summary: string;
    redacted: boolean;
  } | null;
  /** Refused calls in the last 7 days, among actions the viewer can see. */
  refusals_7d: number;
  /** Programs the agent acted in that the viewer can see. */
  programs: { id: string; name: string }[];
  /** The principal, or a workspace Admin. */
  can_manage: boolean;
}

export interface AgentRecentAction {
  id: string;
  occurred_at: string;
  actor_kind: AgentActorKind;
  action: string;
  verdict: AgentActionVerdict;
  constraint: string;
  summary: string;
  redacted: boolean;
}

export interface AgentDetail extends AgentRow {
  recent_actions: AgentRecentAction[];
}

export interface AgentListResponse {
  agents: AgentRow[];
  /** True when the server capped the list and more agents exist. */
  truncated: boolean;
  /** Each scope area, its label, and the endpoint families it governs (server words). */
  areas: { key: string; label: string; covers: string }[];
  grantable_levels: AgentScopeLevel[];
  /** True for a workspace Admin: only they may call `GET /agents/audit-verify/`. */
  can_verify_log: boolean;
}

/** `GET /agents/audit-verify/` — the "Action log verified" line. */
export interface AgentAuditVerify {
  ok: boolean;
  record_count: number;
  checked_at: string;
  anchor: string;
  break_sequence: number | null;
}

/**
 * One entry from `GET /me/pinned/` — the caller's own pinned items,
 * projects and programs merged, in the order they arranged them, then the rest most
 * recently pinned first (#2390, ADR-0627, ADR-1740).
 *
 * `pinned_at` is exposed here and nowhere else: a recency timestamp on a shared
 * payload is what would let a pin be read as an engagement signal.
 */
export interface PinnedItem {
  kind: 'project' | 'program';
  id: string;
  name: string;
  /** Programs carry a short code; projects do not. */
  code: string | null;
  /** Parent program of a pinned project — null for a program or a standalone project. */
  program_id: string | null;
  program_name: string | null;
  pinned_at: string;
  /** The caller's own rank, 1 first. Null until they arrange their pins; owner-only like `pinned_at`. */
  position: number | null;
}

/** What `GET /api/v1/resolve/` resolved a reference to (ADR-1237 §5). */
export type ResolveResponseType = 'project' | 'program' | 'task' | 'sprint' | 'risk';

/**
 * `GET /api/v1/resolve/?kind=project|program&ref=<ref>` — a key, a retired key, a
 * UUID, or a `PLAT-T-10` reference turned into the UUIDs every other endpoint
 * takes (ADR-1237 §5). `key` and `canonical_ref` are always the **current** form,
 * so a caller holding a retired key learns the new one. Anything the caller
 * cannot read is the same `404 {"detail": "Not found."}` as something that does
 * not exist.
 */
export interface ResolveResponse {
  type: ResolveResponseType;
  /** UUID of the resolved object (the project, program, task, sprint or risk). */
  id: string;
  project_id: string | null;
  program_id: string | null;
  /** Current key of the owning project/program; null for a keyless project. */
  key: string | null;
  /** `PLAT`, `atlas-platform-launch`, `PLAT-T-10` … or the UUID when keyless. */
  canonical_ref: string;
}

/** Why `GET /api/v1/keys/?key=` refused a key (ADR-1237 §6). */
export type KeyUnavailableReason = 'taken' | 'reserved' | 'invalid';

/**
 * `GET /api/v1/keys/` (ADR-1237 §6). With `name`, only `suggestion` is present.
 * With `key`, `available` and `reason` are present too. A taken key never names
 * its holder — the endpoint is a deliberate existence oracle, nothing more.
 */
export interface KeySuggestionResponse {
  available?: boolean;
  reason?: KeyUnavailableReason | null;
  /** A free key: derived from `name`, or the next free suffix of `key`. */
  suggestion: string;
}

/** `_provenance` answer stamp on a computed response (ADR-0112 §2.1, ADR-1381). */
export interface AnswerProvenance {
  schema_version: number
  engine_version: string
  api_version: string
  /** `sha256:<hex>` over the canonical engine input. */
  input_hash: string
  computed_at: string
}

/** Sprint binding of a driving-chain node — id, name and finish date only. */
export interface DrivingChainSprint {
  id: string
  name: string
  /** Project-qualified sprint reference, such as PLAT-SP-3. */
  qualified_id?: string
  finish_date: string | null
}

/** One task on a driving chain (`GET /projects/{id}/schedule/driving-chain/`). */
export interface DrivingChainNode {
  task_id: string
  /** How a person cites the task, project key first (`PLAT-T-10`, ADR-1237). Null only
   *  for a node with no task row. */
  qualified_id: string | null
  name: string
  status: string | null
  direction: 'self' | 'upstream' | 'downstream'
  hops: number
  early_start: string | null
  early_finish: string | null
  total_float: Duration<'working_days'>
  /** Open set: tolerate a value you do not know. */
  band: string
  is_critical: boolean
  is_project_finish: boolean
  sprint: DrivingChainSprint | null
}

/** A duration with its unit spelled out; float is working days, lag calendar days. */
export interface Duration<U extends string = string> {
  value: number
  unit: U
}

/** A summary task a leaf driving link was expanded from. */
export interface DrivingChainViaSummary {
  task_id: string
  name: string | null
}

/** One leaf-level driving link; `via_summary` names the summary it was expanded from. */
export interface DrivingChainEdge {
  predecessor_id: string
  successor_id: string
  dep_type: 'FS' | 'SS' | 'FF' | 'SF'
  lag: Duration<'calendar_days'>
  is_driving: boolean
  via_summary: DrivingChainViaSummary[] | null
}

/** The task at the other end of an accepted cross-project link (ADR-0120 D5 card). */
export interface ExternalTaskCard {
  id: string
  title: string
  hex_id: string
  project_id: string
  project_name: string
  is_milestone: boolean
  // Deliberately the remaining-work window (ADR-0752), not the task span.
  early_start: string | null
  early_finish: string | null
  is_critical: boolean | null
  /** #4079: the milestone sits at the END of its early_start day. */
  milestone_at_day_end?: boolean
}

/** An accepted dependency from another project that holds a task on the chain (#5432). */
export interface ExternalPredecessor {
  task_id: string
  /** Null only for an agent token, when that project is closed to agent reads. */
  predecessor: ExternalTaskCard | null
  predecessor_qualified_id: string | null
  dep_type: 'FS' | 'SS' | 'FF' | 'SF'
  lag: Duration<'calendar_days'>
  is_driving: boolean
}

/** One task in a dependency loop the schedule-feasibility check found (#5106). */
export interface ScheduleFeasibilityTask {
  id: string
  name: string
}

/**
 * `GET /projects/{id}/schedule/feasibility/` (#5106): whether the project's
 * dependency links form a loop. It answers only that question — `computable` means
 * "no loop found", not that every other scheduler check passes. The loop is the
 * engine's `find_cycle` result, served in order with each task once; `definition`
 * is the server's sentence for `code`.
 */
export interface ScheduleFeasibility {
  project_id: string
  computable: boolean
  code: 'cyclic_dependency' | null
  cycle: ScheduleFeasibilityTask[]
  definition: string | null
  as_of: string
}

/** One open critical task and how many come after it (`GET /projects/{id}/critical-downstream/`). */
export interface CriticalDownstreamCount {
  task_id: string;
  /** A count, never a slip: the stored schedule does not say how far each would move. */
  downstream_count: number;
}

export interface CriticalDownstream {
  tasks: CriticalDownstreamCount[];
}

export interface CriticalDownstreamTask {
  task_id: string;
  qualified_id: string;
  name: string;
  finish: string | null;
  is_milestone: boolean;
}

/** The critical tasks after one task (`GET /projects/{id}/critical-downstream/{task}/`). */
export interface CriticalDownstreamDetail {
  task_id: string;
  downstream_count: number;
  tasks: CriticalDownstreamTask[];
  truncated: boolean;
}

/** Bounded, provenance-stamped driving chain through one task (ADR-1381, #4891). */
export interface ScheduleDrivingChain {
  schema_version: number
  project_id: string
  task_id: string
  computable: boolean
  reason: 'backlog' | 'not_committed' | 'summary' | 'not_in_network' | null
  project_finish: string | null
  depth: number
  node_cap: number
  truncated: boolean
  truncated_reason: 'depth' | 'node_cap' | null
  total_links: number
  omitted_non_driving_count: number
  near_critical_threshold: Duration<'working_days'>
  calendar_id: string | null
  nodes: DrivingChainNode[]
  edges: DrivingChainEdge[]
  /** Links from other projects into the tasks in `nodes`; the chain stops at them. */
  external_predecessors?: ExternalPredecessor[]
  _provenance: AnswerProvenance
}

/**
 * How accepted links from other projects entered this project's network. Null on the
 * parent when no other project holds this one.
 */
export interface ExternalInputs {
  links: number
  /** Links not applied because the other task has no dates yet; above zero, dates can be too early. */
  links_without_dates: number
  /** Always false today: the other project's dates are held fixed, not simulated. */
  uncertainty_modeled: boolean
}

// ── GET /projects/{id}/monte-carlo/whatif/ (#993, #3899) ───────────────────
// Changes ONE task's duration in memory and forecasts with and without it. It
// models nothing else (no people, time off or calendars) and stores nothing.

/** The change as the server resolved it, in working days. */
export interface MonteCarloWhatIfApplied {
  base_duration_days: number
  duration_delta_days: number
  /** 0 also means "no work left" on a task a pull-in used up (ADR-1474). */
  new_duration_days: number
}

/** One forecast: `current` (without the change) or `whatif` (with it). */
export interface MonteCarloWhatIfLeg {
  p50: string
  p80: string
  p95: string
  p50_at_day_start: boolean
  p80_at_day_start: boolean
  p95_at_day_start: boolean
  cpm_finish: string | null
  cpm_finish_at_day_start: boolean | null
  critical_path: string[]
  critical_path_qualified_ids: string[]
}

/** `whatif` minus `current` in calendar days measured in working time; positive is later. */
export interface MonteCarloWhatIfDelta {
  p50: number | null
  p80: number | null
  p95: number | null
  cpm_finish: number | null
}

export interface MonteCarloWhatIfResponse {
  task_id: string
  qualified_id: string
  applied: MonteCarloWhatIfApplied
  current: MonteCarloWhatIfLeg
  whatif: MonteCarloWhatIfLeg
  critical_path_changed: boolean
  delta_vs_current: MonteCarloWhatIfDelta
  n_simulations: number
  seed: number
  cpm_status_date: string
  mc_status_date: string
  external_inputs: ExternalInputs | null
}

// ── GET /projects/{id}/schedule/derivation/ (ADR-0218) ─────────────────────

/** A task whose duration moves the simulated finish, strongest first. */
export interface ScheduleDerivationDriver {
  task_id: string
  index: number
  criticality_index?: number | null
  ssi?: number | null
  cruciality?: number | null
  qualified_id: string
}

/** The percentile form (`quantity=p50|p80|p95`): what is behind the last SAVED forecast. */
export interface ScheduleMonteCarloDerivation {
  quantity: 'p50' | 'p80' | 'p95'
  pass: 'monte_carlo'
  value: string | null
  value_at_day_start: boolean | null
  cpm_finish: string | null
  cpm_finish_at_day_start: boolean | null
  delta_vs_cpm_days: number | null
  drivers: ScheduleDerivationDriver[]
  external_inputs: ExternalInputs | null
  n_simulations: number
  last_run_at: string
  forecast_staleness: 'current' | 'project_changed' | 'aged' | 'unknown' | 'engine_superseded'
  plan_version: number | null
  plan_version_current: number | null
}

/** The computed values the CPM form of the derivation can explain. */
export type ScheduleCpmQuantity =
  | 'early_start'
  | 'early_finish'
  | 'late_start'
  | 'late_finish'
  | 'total_float'
  | 'free_float'
  | 'scheduled_start'

/** One term the engine weighed. `kind` is an open vocabulary: a later engine may add one. */
export interface ScheduleDerivationContribution {
  kind: string
  source_task_id: string | null
  source_qualified_id: string | null
  source_task_name: string | null
  dep_type: 'FS' | 'SS' | 'FF' | 'SF' | null
  /** Calendar days. */
  lag_days: number | null
  imposed_date: string | null
  /** Calendar days the working-day snap moved the date. */
  calendar_days_added: number | null
  /** Working days of slack, or of duration on the duration kinds. */
  slack_days: number | null
  is_binding: boolean
}

/** The task form (`task_id` + a CPM `quantity`): computed afresh from the plan as it is now. */
export interface ScheduleCpmDerivation {
  task_id: string
  qualified_id: string
  task_name: string
  quantity: ScheduleCpmQuantity
  /** An ISO date, or a working-day count for the float quantities. */
  value: string | number | null
  pass: 'forward' | 'backward' | 'float'
  is_critical: boolean
  binding: ScheduleDerivationContribution | null
  contributions: ScheduleDerivationContribution[]
  external_predecessors: ExternalPredecessor[]
}

// ── GET /me/people-load/ (#4777, ADR-1314) ─────────────────────────────────
// A person's weekly load across the projects where the viewer holds Scheduler or
// above. The server computes every figure; the client bins `load_pct` for color
// and never derives a load (metricProvenance.conformance.test.ts).

/** Why a whole people-load payload has no rows (rule 119). */
export type PeopleLoadReason = 'no_projects' | 'no_people' | 'all_withheld';

/** One person-week. `load_pct` is null exactly when `reason` is set. */
export interface PeopleLoadCell {
  week_start: string;
  load_pct: number | null;
  overallocated: boolean;
  /** The week's load includes a full-time estimate for an open task whose assignee has no resource assignment of theirs (#4936). */
  includes_estimate?: boolean;
  /** A Team tab booking adds load beyond the person's task units on that project. */
  includes_booking?: boolean;
  /** All of the week's load is bookings: no task adds to it. */
  booking_only?: boolean;
  /**
   * The booking check judges a week by its busiest day, and that day is over capacity.
   * `load_pct` averages the week, so it can be 100 or less. Null in the what-if's `after`.
   */
  busiest_day_over?: boolean | null;
  reason: 'no_capacity' | null;
}

export interface PeopleLoadPerson {
  resource_kind?: ResourceKind;
  resource_id: string;
  name: string;
  initials: string;
  job_role: string;
  overallocated: boolean;
  /** Any week's load includes a bare-assignee estimate (see `cells`). */
  includes_estimate?: boolean;
  peak_load_pct: number | null;
  project_count: number;
  /** One per entry of `PeopleLoadResponse.weeks`, in order. */
  cells: PeopleLoadCell[];
}

export interface PeopleLoadResponse {
  as_of: string;
  window: { start: string; end: string };
  /** Week-start Mondays (YYYY-MM-DD). */
  weeks: string[];
  scope: {
    project_count: number;
    withheld_project_count: number;
    /** Subset of withheld projects dropped only by the team's capacity signal (ADR-0104). */
    capacity_withheld_project_count: number;
    program_id: string | null;
  };
  /** Most loaded first. */
  people: PeopleLoadPerson[];
  over_allocated_count: number;
  reason: PeopleLoadReason | null;
  definitions: { load_pct: string; over_allocated_count: string };
}

/** One task's part of a person-week (`GET /me/people-load/{resource_id}/`). */
export interface PeopleLoadWeekTask {
  id: string;
  name: string;
  status: string;
  /** The task's own dates, which can reach outside the week. */
  start: string;
  finish: string;
  units: number;
  /** Working days of the week the task covers. */
  working_days: number;
  /** `units` times `working_days`. */
  booked_days: number;
  /** Counted as full time: the person is the assignee with no resource assignment. */
  is_estimate: boolean;
}

/** A project's booking as one week reads it. The dates can reach outside the week. */
export interface PeopleLoadWeekBooking {
  share_pct: number;
  start: string;
  end: string;
  /** Days it adds beyond the project's tasks; 0 when they use it up. */
  added_days: number;
}

export interface PeopleLoadWeekProject {
  id: string;
  name: string;
  code: string;
  /** The tasks' days plus the booking's `added_days`. */
  booked_days: number;
  /** The person's booking here, when it covers a working day of the week. */
  booking?: PeopleLoadWeekBooking | null;
  /** Tasks that add to the week; `tasks` can hold fewer. */
  task_count: number;
  tasks: PeopleLoadWeekTask[];
}

/** The projects and tasks behind one `PeopleLoadCell`. */
export interface PeopleLoadWeek {
  as_of: string;
  window: { start: string; end: string };
  resource_id: string;
  name: string;
  initials: string;
  cell: PeopleLoadCell;
  /** `cell.load_pct` is `booked_days` divided by `capacity_days`. */
  booked_days: number;
  capacity_days: number;
  task_count: number;
  projects: PeopleLoadWeekProject[];
  scope: PeopleLoadResponse['scope'];
  definitions: { load_pct: string };
}

/** Why the capacity what-if has no grid (`GET /me/capacity-what-if/`, #4807). */
export type CapacityWhatIfReason = PeopleLoadReason | 'no_roles' | 'no_people_in_role';

/** The inputs the server used, every default filled in. */
export interface CapacityWhatIfInputs {
  role: string | null;
  start: string;
  /** The Monday the hire's first whole week starts. */
  start_week: string;
  ramp_weeks: number;
  ramp_from_pct: number;
  capacity_pct: number;
  project_ids: string[];
}

export interface CapacityWhatIfRole {
  role: string;
  people_count: number;
  over_person_weeks: number;
}

/** Person-weeks still over 100%, by cause. The first three add up to the "after" figure. */
export interface CapacityWhatIfRemaining {
  before_start: number;
  seat_full: number;
  other_projects: number;
  /** People without the role; not part of `over_person_weeks`. */
  other_roles: number;
}

/** One modeled hire over 13 weeks. Computed per request; nothing is stored. */
export interface CapacityWhatIfResponse {
  as_of: string;
  window: { start: string; end: string };
  weeks: string[];
  scope: PeopleLoadResponse['scope'];
  inputs: CapacityWhatIfInputs;
  ignored_project_count: number;
  roles: CapacityWhatIfRole[];
  projects: { id: string; name: string }[];
  /** `after` lists the same people in the same order. */
  before: PeopleLoadPerson[];
  after: PeopleLoadPerson[];
  /** The modeled hire's own weeks; empty when there is no grid. */
  seat: PeopleLoadCell[];
  over_person_weeks: { before: number; after: number };
  /** Null when the hire starts after the last week, or no week is computable. */
  peak_after_start_pct: { before: number | null; after: number | null };
  remaining: CapacityWhatIfRemaining;
  reason: CapacityWhatIfReason | null;
  definitions: { load_pct: string; over_person_weeks: string; peak_after_start_pct: string };
}

// ---------------------------------------------------------------------------
// Allocation (ADR-1500): the booking check and save (POST /allocations/), the task
// assignment check (GET /projects/{id}/assignment-check/) and the roster read
// (GET /projects/{id}/roster-load/). The server computes every figure. A null figure
// with a `withheld` reason is load the caller may not read: never render it as 0.
// ---------------------------------------------------------------------------

/** Why a figure is null. */
export type AllocationWithheld = 'withheld';

/** One line of what adds up to a week. `other_work` is unnamed and its `pct` is null. */
export interface AllocationContribution {
  kind: 'this_change' | 'this_project' | 'other_project' | 'other_work' | 'time_off';
  project_id: string | null;
  project_name: string | null;
  pct: number | null;
}

export interface AllocationWeek {
  week_start: string;
  load_pct: number | null;
  /** The week without the change. Null when `load_pct` is, for the same reason. */
  current_load_pct: number | null;
  reason: AllocationWithheld | null;
  ceiling_pct: number;
  /** Over the ceiling with this change. */
  over: boolean;
  /** Over the ceiling because of this change; only this refuses a save. */
  breaks: boolean;
}

export interface AllocationBreakingWeek {
  week_start: string;
  load_pct: number | null;
  current_load_pct: number | null;
  reason: AllocationWithheld | null;
  ceiling_pct: number;
  contributions: AllocationContribution[];
}

/** What one way out would leave. All fields but `available` are null when it is false. */
export interface AllocationResolution {
  available: boolean;
  start: string | null;
  end: string | null;
  peak_pct: number | null;
  peak_reason: AllocationWithheld | null;
}

export interface AllocationResolutions {
  shorten: AllocationResolution;
  move: AllocationResolution;
  accept: AllocationResolution;
}

export interface AllocationVerdict {
  fits: boolean;
  ceiling_pct: number;
  peak_pct: number | null;
  peak_reason: AllocationWithheld | null;
  /** Null when it fits. */
  first_breaking_week: AllocationBreakingWeek | null;
  weeks: AllocationWeek[];
  /** Null when it fits. */
  resolutions: AllocationResolutions | null;
  as_of: string;
  definitions: Record<string, string>;
}

/** One project's part of `POST /resources/{id}/assignments/units/`. */
export interface BulkUnitsProject {
  project: string;
  project_name: string;
  /** Selected assignments here whose allocation differs from the new one. */
  changing: number;
  /** Null when nothing is known to break and some could not be judged. Not "fits". */
  fits: boolean | null;
  not_judged_reasons: AssignmentNotJudgedReason[];
  /** Null unless a week breaks. Its `resolutions` is null: units have no dates to move. */
  verdict: AllocationVerdict | null;
}

/** 200 body of the bulk allocation change, for the dry run and the save. */
export interface BulkUnitsResult {
  dry_run: boolean;
  saved: boolean;
  changed: number;
  projects: BulkUnitsProject[];
}

/** Body of POST /allocations/ (`?dry_run=1` to check only). `share_pct: 0` removes it. */
export interface AllocationRequest {
  project: string;
  resource: string;
  share_pct: number;
  start: string;
  end: string;
  accept_overage?: boolean;
  /** Required when `accept_overage` is true. */
  reason?: string;
}

export interface AllocationResult {
  dry_run: boolean;
  saved: boolean;
  allocation_id: string | null;
  verdict: AllocationVerdict;
}

/** The 409 of a booking, or of an assignment sent with `accept_overage: false`. */
export interface AllocationRefusal {
  /** `allocation_over_ceiling` */
  code: string;
  detail: string;
  verdict: AllocationVerdict;
}

export type AssignmentNotJudgedReason =
  | 'not_on_your_roster'
  | 'no_upcoming_dates'
  | 'not_counted'
  | 'window_too_long';

/** Not judged is not the same as fits: say why instead of showing no warning. */
export interface AssignmentCheck {
  judged: boolean;
  not_judged_reason: AssignmentNotJudgedReason | null;
  proposed_pct: number;
  /** Null exactly when `judged` is false. */
  verdict: AllocationVerdict | null;
}

export interface RosterBooking {
  share_pct: number;
  start: string | null;
  end: string | null;
}

export type ResourceKind = 'person' | 'ai_agent' | 'machine' | 'crew';
export type UsageCeilingUnit = 'tokens' | 'iterations' | 'calls';

/** Server-computed review verdict for a non-human resource. Decimals are strings. */
export interface ReviewLimit {
  status: 'review_bound' | 'not_review_bound' | 'not_computable';
  reason: 'no_throughput' | 'no_review_minutes' | 'no_review_hours' | null;
  throughput: string | null;
  review_hours_per_day: string | null;
  review_minutes_per_unit: string | null;
  review_rate: string | null;
  effective_rate: string | null;
}

/** A kind of task a non-human resource does at its own pace. */
export interface ResourceTaskKind {
  name: string;
  /** Null here or in `review_minutes_per_unit`: the resource's own figure applies. */
  throughput: string | null;
  review_minutes_per_unit: string | null;
  /** For a day spent only on this kind; its inputs are the figures that applied. */
  review: ReviewLimit | null;
}

export type TaskKindReview = Pick<ResourceTaskKind, 'name' | 'review'>;

/** `POST /resources/preview/`: the verdict on a resource that is not saved. */
export interface ResourcePreviewResult {
  resource_kind: ResourceKind;
  /** Null for a person. */
  review: ReviewLimit | null;
  /** In the order sent. */
  task_kinds: TaskKindReview[];
}

export interface RosterLoadPerson {
  resource_kind?: ResourceKind;
  /** Null for a person. */
  review?: ReviewLimit | null;
  /** The roster entry (`/project-resources/{id}/`). */
  id: string;
  resource: string;
  resource_name: string;
  role_title: string;
  /** Readable by every member, whatever `reason` says. */
  booking: RosterBooking | null;
  /** `ceiling_pct`, `peak_pct` and `shares` describe `peak_week`. */
  ceiling_pct: number | null;
  peak_pct: number | null;
  peak_week: string | null;
  over: boolean | null;
  reason: AllocationWithheld | null;
  shares: AllocationContribution[];
}

export interface RosterLoad {
  start: string;
  end: string;
  weeks: number;
  people: RosterLoadPerson[];
  as_of: string;
  definitions: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Project status updates (#4803/#4804): GET/POST /projects/{id}/status-updates/
// ---------------------------------------------------------------------------

/** The #4760 provenance shape for one frozen figure. `reason` only when `value` is null. */
export interface StatusUpdateMetric<T = string | number | null> {
  value: T
  as_of: string | null
  definition: string
  reason?: string | null
}

export interface StatusUpdateMilestone {
  task_id: string
  short_id: string | null
  name: string
  cpm_finish: string | null
  cpm_finish_at_day_start: boolean | null
  baseline_finish: string | null
  baseline_finish_at_day_start: boolean | null
  variance_days: number | null
}

/** A frozen root-level phase (#5610). Updates posted before capture have no `phases` key. */
export interface StatusUpdatePhase {
  task_id: string
  short_id: string | null
  name: string
  cpm_start: string | null
  cpm_finish: string | null
  cpm_finish_at_day_start: boolean | null
  // The baseline fields are stripped for an agent with no Baselines access.
  baseline_start?: string | null
  baseline_finish?: string | null
  baseline_finish_at_day_start?: boolean | null
  /** Signed working days; positive is later than the baseline. */
  variance_days?: number | null
  variance_reason?: 'no_baseline' | 'not_in_baseline' | 'no_cpm_finish' | null
}

export interface StatusUpdateRisk {
  risk_id: string
  short_id: string | null
  title: string
  probability: number
  impact: number
  severity: number
  status: string
  owner: string | null
}

/** Unit a stored slip figure is in (#5626). Phase slip is always working days. */
export type StatusSlipUnit = 'working_days' | 'calendar_days'

/** The server-frozen snapshot (`status_update_services.build_snapshot`). Never recomputed. */
export interface StatusUpdateSnapshot {
  /** Present and true when the reader may not see this snapshot's program decisions. */
  decisions_withheld?: boolean
  schema_version: number
  as_of: string
  /** Unit of the headline and milestone slip. Absent on an older update: calendar days. */
  slip_unit?: StatusSlipUnit
  previous_seq: number | null
  forecast: {
    p50: StatusUpdateMetric<string | null>
    p80: StatusUpdateMetric<string | null>
    cpm_finish: StatusUpdateMetric<string | null>
    cpm_finish_at_day_start: boolean | null
    baseline_finish: string | null
    baseline_finish_variance_days: StatusUpdateMetric<number | null>
  }
  milestones: StatusUpdateMilestone[]
  milestones_truncated: boolean
  phases?: StatusUpdatePhase[]
  phases_truncated?: boolean
  counts: {
    completed_since_previous: StatusUpdateMetric<number | null>
    slipped_since_previous: StatusUpdateMetric<number | null>
  }
  risks: StatusUpdateRisk[]
  decisions: unknown[]
}

/**
 * One live-diff entry: the current value of a dotted snapshot key that has moved
 * since posting. `reason: "removed"` when a milestone left the plan.
 */
export interface StatusUpdateLiveDiffEntry {
  value: string | number | null
  as_of?: string | null
  reason?: string
}

export interface StatusUpdate {
  id: string
  project: string
  seq: number
  rag: 'green' | 'amber' | 'red'
  narrative: string
  author: number | null
  author_name: string | null
  posted_at: string
  computed_health: string
  snapshot: StatusUpdateSnapshot
  snapshot_sha256: string
  snapshot_verified: boolean
  live_diff: Record<string, StatusUpdateLiveDiffEntry>
}

/** Why a view is or is not shown (ADR-1478 §3). Server-resolved; the web never re-derives it. */
export type ViewSource = 'always' | 'methodology' | 'capability' | 'seed' | 'user' | 'project' | 'default';
/** `enforced` = the workspace turned the area off (AreaOff). Everything else is `advisory`: it still opens from More and by URL. */
export type ViewBinding = 'advisory' | 'enforced';

/** One entry of `GET /projects/{id}/views/`. */
export interface ResolvedView {
  key: string;
  visible: boolean;
  source: ViewSource;
  binding: ViewBinding;
  lens: string | null;
  at: string | null;
}

/** `GET /projects/{id}/views/` — the caller's own resolved view set (ADR-1478 §5). */
/** How the caller left the Board; an absent key means the Board's own default. */
export interface BoardPrefs {
  group?: 'phase' | 'person' | 'epic' | 'none';
  density?: 'comfortable' | 'compact';
  backlog_open?: boolean;
  collapsed_lanes?: string[];
}

export interface ProjectViewSet {
  views: ResolvedView[];
  lens: string;
  seeded_lens: string | null;
  seed_line: { lens: string; hidden_count: number } | null;
  lens_offer: string | null;
  landing: string | null;
  last_layouts: Record<string, string>;
  /** Views the project default hides; null or absent when the project has none. */
  project_default?: string[] | null;
  /** Optional only so older fixtures need not set them; the API always sends both. */
  board_prefs?: BoardPrefs;
  sprint_cards_seen?: string[];
}

/** `POST /projects/{id}/views/apply-seed/` and `…/reset/` — the lens-change diff (frame 1C). */
export interface SeedDiff {
  lens: string;
  will_hide: string[];
  will_show: string[];
  will_open_on: string | null;
  kept: Array<{ view: string; hidden: boolean }>;
  change_count: number;
  applied: boolean;
}

/** Review state of a timesheet week (ADR-1495 §2). */
export type TimesheetStatus = 'draft' | 'submitted' | 'approved' | 'returned';

/** What kind of time an entry is (ADR-1495 §4). Only `task` is costed to a project. */
export type TimeEntryCategory = 'task' | 'pto' | 'admin' | 'training';

/** Who wrote a time entry (ADR-1810 §3). An open list: tolerate a value not named here. */
export type TimeEntryWriter = 'person' | 'token' | 'system';

/** What an edited time entry was first saved with (ADR-1810 §3). */
export interface TimeEntryOriginal {
  minutes: number;
  entry_date: string;
  note: string;
  note_withheld: boolean;
}

/** The provenance fields every time entry carries; optional because 0.4 does not send them. */
export interface TimeEntryProvenance {
  /** When it was last edited; null if it never was (ADR-1810). */
  edited_at?: string | null;
  /** Who created it. An open list; null on entries from before this was recorded. */
  written_by?: TimeEntryWriter | null;
  written_by_token_name?: string | null;
  /** What it was first saved with; null if it was never edited. */
  original?: TimeEntryOriginal | null;
  /** True on a row that cannot be edited or deleted here. */
  read_only?: boolean;
}

/** The Jira issue a read-only row of the week was logged on (ADR-1813 §4). */
export interface ExternalTimeRow {
  key: string;
  /** Other people's words. Empty when withheld, and possibly in a submitted week. */
  title: string;
  /** True only for an agent token. */
  title_withheld: boolean;
  /** May be empty. */
  url: string;
}

/** `external` on `GET /me/time-entries/`; null when reading was never turned on. */
export interface ExternalTimeSummary {
  /** `jira`. An open list. */
  source: string;
  enabled: boolean;
  /** Open list: ok, partial, rate_limited, auth_failed, unavailable, tracking_off. Null before the first read. */
  status: string | null;
  as_of: string | null;
  skipped_issues: number;
  /** Already part of the totals. */
  range_minutes: number;
  /** Jira differs from a submitted or approved week in the range. Its hours did not move. */
  changed_since_submit: boolean;
}

/** One task and day with time both here and in Jira. Both are in the totals. */
export interface DoubleCounted {
  task: string;
  entry_date: string;
  entries: string[];
  entry_minutes: number;
  external_minutes: number;
}

/** What a time entry said on one side of a change. `note` is null only when `note_withheld`. */
export interface TimeEntryChangeSide {
  minutes: number;
  entry_date: string;
  note: string | null;
  category: TimeEntryCategory;
}

/** One step of the caller's own history: `GET /me/time-entry-changes/` (ADR-1810 §4). */
export interface TimeEntryChange {
  id: string;
  entry: string;
  /** An open list: tolerate a value not named here. */
  kind: 'edited' | 'deleted';
  at: string;
  task: string | null;
  project: string | null;
  old: TimeEntryChangeSide;
  /** Null for a deletion. */
  new: TimeEntryChangeSide | null;
  written_by: TimeEntryWriter;
  token_name: string | null;
  after_first_submit: boolean;
  note_withheld: boolean;
}

/** `GET /me/time-entry-changes/` — newest first, at most 500. */
export interface MeTimeEntryChangesResponse {
  results: TimeEntryChange[];
  truncated: boolean;
  total_count: number;
}

/** `GET /me/time-entries/recent-tasks/` row — a task the caller logged to and still can. */
export interface RecentTask {
  task: string;
  name: string;
  ref: string;
  project: string;
  project_name: string;
  last_minutes: number;
  last_entry_date: string;
}

/** `TimesheetPerson` — a report as the manager's queue names them. */
export interface TimesheetPerson {
  id: number;
  username: string;
  name: string;
}

/** One line of a report's week: a project you can open, or a lump of the rest. */
export interface TimesheetReportProject {
  /**
   * An open list (`project`, `other_projects`, `non_project`, `external_unmatched`): tolerate a
   * value not named here. `external_unmatched` is Jira time on issues that match no task.
   */
  kind: string;
  /** Null, with `name`, for every kind but `project`. */
  project: string | null;
  name: string | null;
  /** Null when the person has no linked resource: not the same as 0. */
  planned_minutes: number | null;
  logged_minutes: number;
  /** Logged in Jira, as submitted. Not part of `logged_minutes`. */
  external_minutes: number;
  /** A task has time both here and in Jira on one day. Both are counted. */
  may_double_count: boolean;
}

/** `GET /me/reports/?week=` row — one direct report's week. For a draft every figure is null. */
export interface TimesheetReportRow {
  user: TimesheetPerson;
  week_start: string;
  status: TimesheetStatus;
  submitted_at: string | null;
  /** Logged here plus logged in Jira. */
  week_minutes: number | null;
  logged_minutes: number | null;
  external_minutes: number | null;
  may_double_count: boolean | null;
  /** Also null on a submitted week when the person has no linked resource. */
  planned_minutes: number | null;
  planned_includes_estimate: boolean | null;
  changed_after_submit: boolean | null;
  projects: TimesheetReportProject[];
}

/** One entry of a report's week; `restricted` entries hide task, project and note. */
export interface TimesheetReportEntry {
  id: string;
  entry_date: string;
  minutes: number;
  category: TimeEntryCategory;
  restricted: boolean;
  task: string | null;
  task_name: string | null;
  project: string | null;
  project_name: string | null;
  note: string;
}

/** A report's Jira time on one day and task (ADR-1813). The issue is never named. */
export interface TimesheetReportExternalTime {
  /** An open list (`jira`): tolerate a value not named here. */
  source: string;
  entry_date: string;
  minutes: number;
  /** True for projects the reviewer cannot open. False with a null `project`: no matching task. */
  restricted: boolean;
  task: string | null;
  task_name: string | null;
  project: string | null;
  project_name: string | null;
  may_double_count: boolean;
}

/** One change to a report's entry, made after the week was first submitted (ADR-1810 §4). */
export interface TimesheetReportChange {
  id: string;
  entry: string;
  /** An open list: tolerate a value not named here. */
  kind: 'edited' | 'deleted';
  at: string;
  restricted: boolean;
  task: string | null;
  task_name: string | null;
  project: string | null;
  project_name: string | null;
  /** Set when the change moved the entry into or out of this week; the other side is null. */
  moved: 'in' | 'out' | null;
  old: TimeEntryChangeSide | null;
  new: TimeEntryChangeSide | null;
  written_by: TimeEntryWriter;
  after_first_submit: boolean;
  note_withheld: boolean;
}

/** `GET /me/reports/{user_id}/timesheets/{week_start}/` and the approve / return responses. */
export interface TimesheetReportWeek {
  user: TimesheetPerson;
  week_start: string;
  status: TimesheetStatus;
  submitted_at: string | null;
  reviewed_at: string | null;
  return_reason: string;
  /** Logged here plus logged in Jira. */
  week_minutes: number;
  logged_minutes: number;
  external_minutes: number;
  entries: TimesheetReportEntry[];
  external_time: TimesheetReportExternalTime[];
  /** Newest first. */
  changes_after_submit: TimesheetReportChange[];
}

/** Workspace role ordinals an invite may carry (`WorkspaceRole` on the server). */
export type WorkspaceInviteRoleValue = 100 | 300;

/** One row of `POST /workspace/invites/bulk/` (wire shape, snake_case). */
export interface WorkspaceInviteBulkRow {
  email: string;
  role: WorkspaceInviteRoleValue;
}

export type BulkInviteOutcome = 'invited' | 'already_pending' | 'already_member';

/** `invite` is the created invite (wire shape) for `invited`, else null. */
export interface WorkspaceInviteBulkResult {
  email: string;
  outcome: BulkInviteOutcome;
  invite: {
    id: string;
    email: string;
    role: string;
    role_value: number;
    status: string;
    invited_by: string | null;
    created_at: string;
    expires_at: string;
    accepted_at: string | null;
    accepted_by: string | null;
  } | null;
}

export interface WorkspaceInviteBulkResponse {
  results: WorkspaceInviteBulkResult[];
}

/** `GET /workspace/invite-link/`: metadata only, never the token. `role` is always "Member". */
export interface WorkspaceInviteLink {
  active: boolean;
  role: string;
  created_at: string | null;
  expires_at: string | null;
  redemption_count: number;
  max_redemptions: number;
}

/** `POST /workspace/invite-link/`: the token is returned once and never again. */
export interface WorkspaceInviteLinkIssued extends WorkspaceInviteLink {
  token: string;
}

/** `GET/PATCH /workspace/onboarding/`. The server owns the transition table. */
export type OnboardingState = 'pending' | 'dismissed' | 'completed';
export type OnboardingStage = 'workspace' | 'first_project' | 'invite';
export interface WorkspaceOnboarding {
  state: OnboardingState;
  stage: OnboardingStage;
  /** Set once on the first completion and never overwritten. */
  completed_at: string | null;
}

/** One PENDING commitment change waiting on the caller (`GET /me/commitment-requests/`, ADR-1485 D8). */
export interface MyCommitmentRequest {
  id: string;
  kind: 'injection' | 'slip';
  batch_id: string | null;
  task_id: string | null;
  task_name: string;
  requested_by: number | null;
  requested_by_name: string | null;
  requested_at: string;
  age_seconds: number;
  proposed_start: string | null;
  proposed_finish: string | null;
  reason: string;
  project_id: string;
  project_name: string;
  sprint_id: string;
  sprint_name: string;
  sprint_finish_date: string | null;
}

/** `GET /me/commitment-requests/`: exact counts, the oldest age, and a bounded list. */
export interface MyCommitmentRequests {
  pending_count: number;
  slip_count: number;
  injection_count: number;
  oldest_requested_at: string | null;
  oldest_age_seconds: number | null;
  /** Oldest first, at most 50; `truncated` when the counts exceed it. */
  requests: MyCommitmentRequest[];
  truncated: boolean;
  as_of: string;
}

/** `POST /project-templates/{id}/preview/` body. */
export interface ProjectTemplatePreviewRequest {
  /** ISO date. */
  start: string;
  /** Null or absent inherits a calendar, as a new project does. */
  calendar?: string | null;
}

/** The calendar a preview was scheduled on, and which scope supplied it. */
export interface ProjectTemplatePreviewCalendar {
  id: string | null;
  name: string | null;
  source: 'project' | 'workspace' | 'system_default';
}

/** One row applying the template would write, in WBS order. */
export interface ProjectTemplatePreviewTask {
  /** Stable per template row; not the id of a task `apply` creates. */
  id: string;
  name: string;
  kind: 'phase' | 'gate' | 'milestone' | 'task';
  wbs_path: string | null;
  depth: number;
  /** Working days. */
  duration: number;
  optimistic_duration: number | null;
  most_likely_duration: number | null;
  pessimistic_duration: number | null;
  /** Null for an epic, which is written but never scheduled. */
  early_start: string | null;
  early_finish: string | null;
  milestone_at_day_end: boolean;
  total_float: number | null;
  is_critical: boolean | null;
}

/** Calendar days each percentile falls after the CPM finish. */
export interface ProjectTemplatePreviewDelta {
  p50: number | null;
  p80: number | null;
  p95: number | null;
}

/**
 * What applying a template would schedule, computed without creating anything.
 *
 * `p50`, `p80` and `p95` are null together when there is no range to forecast;
 * `forecast_diagnostic.reason` then says why.
 */
export interface ProjectTemplatePreview {
  template: string;
  template_version: number;
  start: string;
  /** The data date used: work is never scheduled before it. */
  status_date: string;
  calendar: ProjectTemplatePreviewCalendar;
  /** Null only for a template with nothing to schedule. */
  cpm_finish: string | null;
  cpm_finish_at_day_start: boolean | null;
  p50: string | null;
  p80: string | null;
  p95: string | null;
  p50_at_day_start: boolean | null;
  p80_at_day_start: boolean | null;
  p95_at_day_start: boolean | null;
  delta_vs_cpm: ProjectTemplatePreviewDelta;
  /** Null when no task had a range to sample. */
  n_simulations: number | null;
  forecast_diagnostic: ForecastDiagnosticWire;
  tasks: ProjectTemplatePreviewTask[];
  /** Links the template carries that applying it would leave out. */
  warnings: string[];
}

/** One side of a baseline comparison (ADR-1756 B2). */
export interface ComparedBaseline {
  id: string;
  name: string;
  created_at: string;
  is_active: boolean;
  has_cpm_dates: boolean;
  calendar_matches_capture: boolean | null;
}

export interface BaselineComparisonRow {
  task_id: string;
  task_qualified_id: string | null;
  task_name: string;
  is_milestone: boolean;
  is_summary: boolean;
  presence: 'both' | 'only_in_from' | 'only_in_to';
  from_start: string | null;
  from_finish: string | null;
  to_start: string | null;
  to_finish: string | null;
  /** Signed working days, positive = later in `to`. */
  start_delta_working_days: number | null;
  finish_delta_working_days: number | null;
}

export interface ComparisonCalendarRef {
  id: string;
  name: string;
}

export interface ComparisonCalendar {
  calendars: ComparisonCalendarRef[];
  working_days: number;
}

export interface ComparisonTopSlip {
  task_id: string;
  task_qualified_id: string | null;
  task_name: string;
  from_finish: string | null;
  to_finish: string | null;
  finish_delta_working_days: number;
}

export interface ComparisonProjectFinish {
  from_finish: string | null;
  to_finish: string | null;
  delta_working_days: number | null;
}

export interface BaselineComparisonSummary {
  tasks_compared: number;
  tasks_moved: number;
  tasks_finishing_later: number;
  tasks_finishing_earlier: number;
  finish_slip_working_days_total: number;
  top_slip: ComparisonTopSlip | null;
  project_finish: ComparisonProjectFinish;
}

/** `GET /projects/{id}/baselines/{from}/compare/{to}/` — one page of rows. */
export interface BaselineComparison {
  count: number;
  next: string | null;
  previous: string | null;
  results: BaselineComparisonRow[];
  from_baseline: ComparedBaseline;
  to_baseline: ComparedBaseline;
  calendar: ComparisonCalendar;
  min_days: number;
  only_in_from: number;
  only_in_to: number;
  summary: BaselineComparisonSummary;
  definitions: Record<string, string>;
  as_of: string;
}

/** The scope that supplied a resolved setting (ADR-1762). `workspace` = stored there, not "chosen". */
export type SettingSource = 'instance' | 'workspace' | 'program' | 'project' | 'default';

/** Why a project cannot change a resolved setting (ADR-1762). */
export type SettingLock = 'inherit_policy' | 'enforce_policy' | 'parent_denial' | 'instance';

/** One inherited setting in `GET /projects/{id}/settings/`. */
export interface ResolvedSetting {
  value: unknown;
  inherited_value: unknown;
  source: SettingSource;
  /** About the setting, never the caller's role. */
  overridable: boolean;
  /** Null exactly when `overridable` is true. */
  locked_by: SettingLock | null;
  /** False when nothing acts on the value: it is stored and at most displayed back. */
  has_consumer: boolean;
}

/** One settings resource, as its own endpoint returns it to this caller. */
export interface ComposedSection {
  url: string;
  status: 'included' | 'withheld';
  count: number | null;
  truncated: boolean;
  data: unknown;
}

/** `GET /projects/{id}/settings/` (ADR-1762). Both maps are open sets. */
export interface ResolvedProjectSettings {
  project: string;
  program: string | null;
  settings: Record<string, ResolvedSetting>;
  sections: Record<string, ComposedSection>;
  not_composed: { key: string; url: string }[];
}
