import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type {
  EffectiveCalendar,
  MCAttributionAudience,
  ProjectCalendarSource,
  ProjectDefaultView,
  ProjectHealth,
  ProjectVisibility,
  SchedulingCalendar,
  DurationChangePercentPolicy,
  EstimationScale,
  PrioritizationModel,
} from '@/api/types';
import type { BoardCadence, DeliveryMode, GovernanceClass, Methodology } from '@/types';
import { safeHoursPerDay } from '@/features/schedule/duration/durationUnit';

/**
 * Resolved visibility of the four independently-toggleable leaf surfaces
 * (ADR-0193, issue 956). Server-computed (project override ?? methodology
 * default); clients read this and never re-derive the methodology-default map.
 * Hide-only — a false value hides chrome, it never gates the route or endpoint.
 */
export interface SurfaceVisibility {
  reporting: boolean;
  time_tracking: boolean;
  baselines: boolean;
  monte_carlo: boolean;
}

/**
 * Whether any client acts on each stored view preference (#3400). `default_view` is
 * not a leaf surface but carries the same kind of claim.
 */
export interface SurfaceConsumers extends SurfaceVisibility {
  default_view: boolean;
}

export interface ApiProjectDetail {
  id: string;
  server_version: number;
  name: string;
  description: string;
  start_date: string;
  /** The finish the project is measured against when it has no active baseline (ADR-1464). */
  commitment_date?: string | null;
  /** Why the project manager filed the current health report; empty while health is AUTO. */
  health_report_note?: string;
  /**
   * First working day on or after `start_date` — the effective schedule floor
   * (#884). The CPM engine floors task `early_start` here, so the before-start
   * prompt and "snap to project start" target this, not the literal start_date.
   * Equals `start_date` when the start is already a working day. Detail
   * responses only (ProjectDetailSerializer).
   */
  start_floor?: string;
  /**
   * Data date for progress-aware forecasting (ADR-0132): Monte Carlo and
   * %-complete are measured as of this date. `null` = no explicit anchor (falls
   * back to today).
   */
  status_date: string | null;
  /**
   * The data date the next CPM pass uses, resolved by the server (#5212):
   * {@link status_date}, else today in the PROJECT's time zone. The Schedule's
   * drag/keyboard preview floors at this instead of computing a browser-UTC today,
   * which disagreed with the server for the hours around local midnight.
   * Read-only, detail responses only; optional because cached responses that
   * predate the field omit it.
   */
  data_date?: string;
  calendar: string | null;
  /**
   * Read-only server-resolved calendar (ADR-0441, issue #1987): project override
   * ?? program ?? workspace ?? null (the system default). Optional — absent on a
   * stale cached response from before #1987 shipped; callers must guard for that.
   */
  effective_calendar?: EffectiveCalendar | null;
  /** Which scope supplied `effective_calendar` (ADR-0441, issue #1987). */
  calendar_source?: ProjectCalendarSource;
  /**
   * The composed calendar CPM schedules with — base + layers, with exception
   * dates (#4170). Feeds the Schedule's drag preview. Optional: absent on a
   * response from a server that predates #4170, which previews on Mon–Fri.
   */
  scheduling_calendar?: SchedulingCalendar;
  /**
   * Program UUID this project belongs to (ADR-0070), or null for a standalone
   * project. Drives the cross-project dependency picker (ADR-0120): the schedule
   * picker only offers sibling-project tasks when this is non-null.
   */
  program: string | null;
  estimation_mode: string;
  /**
   * Product-backlog prioritization scoring model (ADR-0105, #922). Drives which
   * Task input columns feed the computed `prioritization_score`. `none` hides the
   * scoring surface (pure manual drag).
   */
  prioritization_model: PrioritizationModel;
  /** Stale-task notification nudge threshold, in days (ADR-0200, #646). 1–365. */
  stale_task_threshold_days: number;
  /** Project end-date-shift notification threshold, in days (#1911). 1–365. */
  end_date_shift_threshold_days: number;
  agile_features: boolean;
  /**
   * Raw per-project methodology OVERRIDE (ADR-0107, issue 955). Always non-null
   * (no inherit sentinel). Display/edit only on the settings picker — never read
   * this for tab-gating; read `effective_methodology` so the resolved workspace →
   * program → project preset drives visibility.
   */
  methodology: Methodology;
  /**
   * Server-resolved methodology (ADR-0107, issue 955): project ?? program ??
   * workspace, gated by the workspace override policy. The shell tab-gate reads
   * THIS, not the raw override. Under an active workspace lock (INHERIT, or
   * Enterprise ENFORCE) this is the workspace default regardless of the override.
   */
  effective_methodology: Methodology;
  /**
   * What a new task here starts as (#3300). Server facts: do not work them out from the
   * methodology. Optional because a payload cached before 0.5 lacks them.
   */
  default_delivery_mode?: DeliveryMode;
  default_governance_class?: GovernanceClass;
  /**
   * Methodology this project would show if its own override were ignored
   * (program ?? workspace). Drives the settings "Inherited from the
   * {program|workspace} default (X)" affordance and the policy-driven read-only
   * treatment. The scope noun follows `program`, not the value — a program's
   * methodology is NOT-NULL, so a project with a program always reads it (#3293).
   */
  inherited_methodology: Methodology;
  /**
   * Estimation-scale OVERRIDE (ADR-0510, #2027). null = inherit the program/workspace
   * scale. Scheduler+-writable. Governs which point picker and display labels the
   * client renders (see `lib/storyPoints.ts`) — never the stored integer
   * `story_points`. Read `effective_estimation_scale` to drive a picker, not this.
   */
  estimation_scale: EstimationScale | null;
  /** Server-resolved scale (project ?? program ?? workspace). The value every point
   *  picker on this project reads. */
  effective_estimation_scale: EstimationScale;
  /** Near-critical float threshold override, 1–260 working days (#4907). null = inherit. */
  near_critical_threshold_days: number | null;
  /** Read-only resolved threshold in working days (override ?? inherited). */
  effective_near_critical_threshold_days: number;
  /** Read-only threshold inherited if the override were cleared. */
  inherited_near_critical_threshold_days: number;
  /** Scale this project would show if its own override were cleared (program ??
   *  workspace). Drives the settings "Inherit (X)" affordance. */
  inherited_estimation_scale: EstimationScale;
  /**
   * Sprint story-picker "Ready only" default OVERRIDE (ADR-0758, #2670). null =
   * inherit the program/workspace default. Scheduler+-writable. Governs which
   * stories the sprint story picker shows/defaults to by default — advisory only,
   * never a commit-time block. Read `effective_sprint_picker_ready_only_default`
   * to seed the picker, not this.
   */
  sprint_picker_ready_only_default: boolean | null;
  /** Server-resolved default (project ?? program ?? workspace). The value the
   *  sprint story picker reads to seed its "Ready only" toggle. */
  effective_sprint_picker_ready_only_default: boolean;
  /** Default this project would show if its own override were cleared (program ??
   *  workspace). Drives the settings "Inherit (X)" affordance. */
  inherited_sprint_picker_ready_only_default: boolean;
  /**
   * Board cadence (ADR-0164, issue 410). `sprint` (default) shows the sprint chrome;
   * `continuous` hides it for continuous-flow Kanban. Scheduler+-writable. Not an
   * inheritable override — a project-local board setting.
   */
  board_cadence: BoardCadence;
  /**
   * Whether **the requesting user** has pinned this project (#2390, ADR-0627).
   * A pin is private: this answers "did I pin it" and there is no field or
   * endpoint anywhere that answers "who pinned it" or "how many pinned it".
   *
   * Not the same concept as `TaskNote.pinned` / `TaskAttachment.is_pinned`,
   * which are shared curation any project writer may toggle.
   */
  is_pinned: boolean;
  /**
   * Default RBAC role (ADR-0363, #157) applied when a member is added without an
   * explicit role. A convenience default only — no lock/enforcement. One of the
   * `ROLE_*` ordinals below Owner. `default_member_role_label` is the read-only
   * human name ("Team Member") for rendering without an ordinal→label map.
   */
  default_member_role: number;
  default_member_role_label: string;
  /**
   * The project **key** (ADR-1237) — unique across the workspace, case-insensitive,
   * and the form the project takes in URLs (`/projects/PLAT/…`) and references
   * (`PLAT-T-10`). New keys are `[A-Z][A-Z0-9]{1,9}`; pre-0.4 hyphenated codes are
   * grandfathered. The wire name stays `code`. Empty only on a project created by a
   * pre-0.4 pod during a rolling upgrade, which is then addressable by UUID alone.
   */
  code: string;
  /**
   * Whether new status-update share links publish cost totals (#4810). Absent for a
   * caller below project Admin, like the budget it exposes.
   */
  show_cost_on_share_links?: boolean;
  /**
   * How many keys this project has retired (ADR-1237 threat model: at most 10).
   * The settings page makes the key read-only at the cap rather than letting a
   * rename reach a 400 the server will certainly return. Optional because it is
   * on the detail response only.
   */
  retired_key_count?: number;
  /** PM health override; AUTO defers to the (future) rollup. */
  health: ProjectHealth;
  /** Workspace or private listing scope. */
  visibility: ProjectVisibility;
  /** IANA timezone identifier; empty string defers to the workspace default. */
  timezone: string;
  /** The view the project states it leads with. Nothing routes on it (`surface_consumers.default_view`). */
  default_view: ProjectDefaultView;
  /** User id of the displayed project lead, or null when unset (#966). */
  lead: string | null;
  /** Read-only nested user payload for the lead — null when `lead` is null (#966). */
  lead_detail: { id: string; username: string; email: string | null } | null;
  /**
   * Iteration-container label OVERRIDE for this project (ADR-0111/0116). NULL =
   * inherit the program/workspace default. Display-only — never gates behavior.
   * To render the label use `useIterationLabel` (which reads the resolved value
   * below), not this raw override.
   */
  iteration_label: string | null;
  /**
   * Server-resolved effective label (ADR-0116, #1106): project override ??
   * program override ?? workspace default ?? "Sprint". This is the single value
   * clients render — the inheritance precedence lives on the server, not here.
   */
  effective_iteration_label: string;
  /**
   * Read-only label this project would show if its own override were cleared
   * (program ?? workspace default ?? "Sprint"). Drives the settings "Inherit (X)"
   * affordance (ADR-0116, #1106).
   */
  inherited_iteration_label: string;
  /** Sharing overrides (ADR-0135). null = inherit program/workspace value. */
  public_sharing: boolean | null;
  allow_guests: boolean | null;
  /** Read-only server-resolved effective values (project ?? program ?? workspace). */
  effective_public_sharing: boolean;
  effective_allow_guests: boolean;
  /** Read-only values inherited if the override were cleared (program ?? workspace). */
  inherited_public_sharing: boolean;
  inherited_allow_guests: boolean;
  /** Forecast-history overrides (ADR-0144, issue 1232). null = inherit program/workspace value. */
  mc_history_enabled: boolean | null;
  mc_history_retention_cap: number | null;
  mc_history_attribution_audience: MCAttributionAudience | null;
  /** Read-only server-resolved effective values (project ?? program ?? workspace). */
  effective_mc_history_enabled: boolean;
  effective_mc_history_retention_cap: number;
  effective_mc_history_attribution_audience: MCAttributionAudience;
  /** Read-only values inherited if the override were cleared (program ?? workspace). */
  inherited_mc_history_enabled: boolean;
  inherited_mc_history_retention_cap: number;
  inherited_mc_history_attribution_audience: MCAttributionAudience;
  /**
   * Attachment-policy overrides (ADR-0153, issue 976). `attachments_enabled`: null =
   * inherit the program/workspace value. `allowed_attachment_types` is tri-state:
   * null = inherit, [] = explicit empty (uploads on but nothing allowed),
   * [...] = explicit allow-list. The security denylist is subtracted server-side.
   */
  attachments_enabled: boolean | null;
  allowed_attachment_types: string[] | null;
  /**
   * Read-only server-resolved policy (project ?? program ?? workspace, denylist
   * subtracted). `effective_attachments_enabled` gates task file uploads;
   * `effective_allowed_attachment_types` is the MIME allow-list the task drawer
   * enforces client-side (mirroring the server).
   */
  effective_attachments_enabled: boolean;
  effective_allowed_attachment_types: string[];
  /** Read-only values inherited if the override were cleared (program ?? workspace). */
  inherited_attachments_enabled: boolean;
  inherited_allowed_attachment_types: string[];
  /**
   * Team consent over AI/MCP agent reads of this project (ADR-0678, issue 2482).
   * `null` = no opinion (inherit); `false` = closed to agent reads.
   *
   * Unlike the settings above, the cascade is RESTRICTIVE-ONLY: the effective value
   * ANDs workspace, program, and project, so any scope may deny and none may grant
   * over another's denial. `effective_mcp_enabled` deliberately EXCLUDES the
   * operator's instance-wide switch (ADR-0497) so the UI can show the team's own
   * decision as a distinct fact rather than collapsing two switches into one.
   */
  mcp_enabled: boolean | null;
  effective_mcp_enabled: boolean;
  inherited_mcp_enabled: boolean;
  /**
   * Percent-complete-on-duration-change policy override (ADR-0151, issue 1254).
   * null = inherit the program/workspace value. `keep` leaves % untouched,
   * `prorate` scales it by the duration ratio, `confirm` defers to the desktop
   * inline "Recalc %?" affordance (server keeps % unchanged either way).
   */
  task_duration_change_percent_policy: DurationChangePercentPolicy | null;
  /** Read-only server-resolved policy (project ?? program ?? workspace). This is
   *  the value the schedule client reads to decide whether to prompt on a
   *  duration edit. */
  effective_task_duration_change_percent_policy: DurationChangePercentPolicy;
  /** Read-only value inherited if the override were cleared (program ?? workspace). */
  inherited_task_duration_change_percent_policy: DurationChangePercentPolicy;
  /**
   * Independent leaf-surface visibility OVERRIDES (ADR-0193, issue 956). null =
   * inherit the methodology default; true/false = explicit per-project override.
   * Display/edit only on the settings toggles — never read these raw values to
   * gate a surface; read `effective_surface_visibility` so the resolved value
   * (override ?? methodology default) drives visibility.
   */
  show_reporting: boolean | null;
  show_time_tracking: boolean | null;
  show_baselines: boolean | null;
  show_monte_carlo: boolean | null;
  /**
   * Read-only server-resolved visibility of each leaf surface. The reports tab
   * gate and the in-Schedule baseline / Monte-Carlo sub-surfaces read THIS.
   * Hide-only (ADR-0041) — a false value hides chrome, never the route or data.
   */
  effective_surface_visibility: SurfaceVisibility;
  /**
   * Visibility each surface falls back to if its override were cleared — the
   * methodology-default map. Drives the settings "Inherit (On/Off)" affordance.
   */
  inherited_surface_visibility: SurfaceVisibility;
  /**
   * Server-owned: `false` means no client acts on the stored preference (at most it
   * is displayed back), so its settings row renders inert. Not a permission signal. Optional because an
   * API one release older does not send it.
   */
  surface_consumers?: SurfaceConsumers;
  /**
   * Whether anyone has agreed to this plan yet (#2962). `draft` until the plan is
   * committed, `active` afterwards.
   *
   * **Not the same axis as `is_archived` below, and the two must never be collapsed.**
   * `is_archived` means "this is history, do not touch it" and makes the project hard
   * read-only. `lifecycle` means "nobody has agreed to this yet" — a draft is fully
   * writable. What a draft is *not* is visible: the server holds it out of program
   * rollup, portfolio health, search, My Work and the notification fan-out, so a
   * half-built plan cannot turn an aggregate into a guess with a chart around it.
   *
   * Read-only here and on the server (#3127). The only legal `draft -> active`
   * transition is `POST /projects/{id}/commit/` — a PATCH naming this field gets 200
   * with the write silently dropped, because DRF strips read-only fields before
   * `validate()` runs. Do not build an edit control on it; use `useCommitProject`.
   *
   * Optional because responses cached before #3129 do not carry it. Treat absent as
   * "unknown", never as `draft` — defaulting to draft would offer a Commit button on
   * an already-committed plan.
   */
  lifecycle?: 'draft' | 'active';
  /** When the project entered draft (#2962); null for a project that never was one. */
  draft_started_at?: string | null;
  /** Lifecycle (#530) — archived projects are hard read-only across all writes. */
  is_archived: boolean;
  archived_at: string | null;
  archived_by: string | null;
  /**
   * Set by the CPM recalc task on success; null until the first schedule pass
   * completes after import (#1053). The Schedule view shows a non-blocking
   * "recalculating" badge while this is null on a sample project.
   */
  recalculated_at: string | null;
  /**
   * When the latest recalculation failed; null once one succeeds (#5186). While
   * set, task dates are the last ones that computed, not current.
   */
  schedule_failed_at?: string | null;
  /** True when this project is bundled demo data (#375 / #1053). */
  is_sample: boolean;
  /**
   * The project's program — drives the per-project demo indicator's "part of …"
   * link. Null for unassigned projects.
   *
   * `sample_days_stale` (#3481) is how far a demo's dates have drifted, so the
   * strip can say so without a second request. Null for a non-sample program and
   * for a sample loaded before #3481. Optional on the type because older cached
   * responses omit the key entirely — `undefined` must not read as "0 days".
   */
  program_detail: { id: string; name: string; sample_days_stale?: number | null } | null;
  /**
   * Whether this reader can open the program's pages. `program_detail` names the program
   * to every project member, so a link needs this as well (#558, ADR-1740).
   */
  can_open_program?: boolean;
  /**
   * The caller's own Scrum-Master / Product-Owner team facets on this project
   * (ADR-0078 / #1095). Drives the render-gates for the sprint-goal edit (SM)
   * and the backlog manage controls (PO) — see `useMyFacets` / `useCanManageBacklog`.
   * Detail responses only; both false for non-facet members and anonymous reads.
   * Optional in the type so pre-#1095 fixtures need not set it; `useMyFacets`
   * defaults both facets to false when absent.
   */
  my_facets?: { is_scrum_master: boolean; is_product_owner: boolean };
  /**
   * The caller's role ordinal on THIS project (`@/lib/roles`), or `null` for a
   * non-member (e.g. a workspace admin with no membership). The per-project server
   * fact — not the org-wide `can_access_admin_settings` (#3005). Optional in the
   * type only so older fixtures stay valid; the serializer always emits it.
   */
  my_role?: number | null;
  /**
   * Whether the caller may author this project's plan (ADR-0773 §(d), #3034) —
   * the server's own answer, produced by the same `role_can_author_plan`
   * predicate `IsProjectPlanAuthor` enforces (ADR-0133, "one rule, called
   * twice"). The Designer's Read/Author gate reads THIS.
   *
   * It is not `my_role >= MEMBER` and must never be re-derived as one: the rule
   * excludes the 200–299 resource-management band, which is ordinally *above*
   * Member. Required (not optional) on purpose — the serializer always emits it,
   * and declaring it optional would let a future field drop degrade silently to
   * "nobody may author" instead of failing the typecheck. See `canAuthorPlan`.
   */
  can_author: boolean;
  /**
   * Whether the caller may **reverse** a recorded batch write on this project
   * (#3357, web rule 373(d)). Produced by the same `role_can_undo_batch_operation`
   * predicate the `/…-operations/{id}/undo/` endpoints enforce (ADR-0133).
   *
   * Not a duplicate of the `can_undo` on the cascade's own 200. That one answers
   * the question *after* the act, which is all a receipt needs; this one answers
   * it on a payload the surface already holds, so a control can disclose the
   * asymmetry **before** the irreversible act commits.
   *
   * Scope the plural: it answers for the ledgers routed through that predicate —
   * the classification cascade and paste-many — and, by inline copies of the same
   * comparison, the CSV-import fix and template apply. It does **not** answer for
   * structural operations, which deliberately use actor-or-Admin (ADR-0880 §4).
   *
   * It is also NOT `my_role >= ROLE_ADMIN`. See `shouldDiscloseUndoFloor` for the
   * two reasons, neither of which is the ordinal — the rule genuinely is a
   * threshold today, so a comparison would agree; what it cannot survive is the
   * floor moving (#3355) or `useCurrentUserRole`'s terminal `role: null`.
   *
   * Required, not optional, for the reason `can_author` is: the serializer always
   * emits it, and an optional declaration would let a field drop degrade silently.
   * Read it through `shouldDiscloseUndoFloor`, whose pessimism is INVERTED relative
   * to `canAuthorPlan` — see that function for why.
   */
  can_undo_batch_operations: boolean;
  /**
   * Whether the project's live-update WebSocket will accept the caller (#4375) —
   * the server's answer from `role_can_subscribe_live`, the predicate the
   * consumer's connect gate calls (one rule, called twice). `false` means the
   * socket would refuse with close 4003, so `ProjectShell` does not open it and
   * the store reports `refused`.
   *
   * **Optional on purpose**, unlike `can_author`: its only consumer treats an
   * absent value as "unknown — dial anyway", which is the pre-#4375 behavior and is
   * safe because the server enforces and its refusal is now terminal. Never
   * re-derive it client-side as `my_role >= ROLE_MEMBER`.
   */
  can_subscribe_live?: boolean;
  /**
   * Whether planning detail starts open for the caller (ADR-1766, #2863). A display
   * default the server owns, never a permission: read it through
   * `foldsPlanningDetail`, which folds only on an affirmative `false`. Optional so an
   * older server or fixture reads as "not folded".
   */
  shows_planning_detail?: boolean;
  /**
   * Today on the PROJECT's clock as the server resolves it, `YYYY-MM-DD` (#3075, #5213):
   * the project's time zone, else the workspace's, else the server's.
   *
   * Several server rules fire on this date: the burn window's horizon, and the
   * NOT_STARTED → IN_PROGRESS promote when a committed start has already arrived
   * (#336). A client that compares against the browser's date gets a different
   * answer across a timezone boundary, which is the one case where it matters.
   *
   * **Optional on purpose**, unlike `can_author` above. Its consumers disclose what a
   * write will do, and their documented behavior when it is absent is to say nothing
   * and keep the existing copy — so a server that does not send it degrades to today's
   * wording rather than to a wrong promise. Never substitute a browser clock for it.
   */
  server_date?: string;
}

/**
 * GET /api/v1/projects/{id}/ — fetch a single project's full record.
 *
 * Used by shell components (ViewTabs, BottomNav) that need methodology to
 * determine tab visibility. The `enabled` flag suppresses the request when
 * no projectId is in the route, avoiding a 404 on shell mount.
 */
export function useProject(projectId: string | null | undefined): UseQueryResult<ApiProjectDetail> {
  return useQuery({
    queryKey: ['project', projectId],
    queryFn: async () => {
      const res = await apiClient.get<ApiProjectDetail>(`/projects/${projectId}/`);
      return res.data;
    },
    enabled: !!projectId,
  });
}

/**
 * The server-resolved duration-change percent policy for a project (ADR-0151,
 * issue 1254), defaulting to `keep` until the detail resolves. Read by the
 * schedule row to decide whether a duration edit raises the inline "Recalc %?"
 * prompt. Shares the cached `useProject` query, so the ~30 virtualized rows add
 * no extra fetch and re-render only when the (rarely-changing) policy changes.
 */
export function useEffectiveDurationPolicy(
  projectId: string | null | undefined,
): DurationChangePercentPolicy {
  const { data } = useProject(projectId);
  return data?.effective_task_duration_change_percent_policy ?? 'keep';
}

/**
 * The project's resolved working-day length (`effective_calendar.hours_per_day`,
 * ADR-0441), defaulting to 8 until the detail resolves.
 *
 * Read by every surface that converts an hours entry to stored working days —
 * the `#Nh` authoring token and the task drawer's duration cell — so the two
 * agree on a non-8h calendar (#3042, completing #2975). Shares the cached
 * `useProject` query, so the ~30 virtualized rows add no extra fetch.
 */
export function useProjectHoursPerDay(projectId: string | null | undefined): number {
  const { data } = useProject(projectId);
  return safeHoursPerDay(data?.effective_calendar?.hours_per_day);
}
