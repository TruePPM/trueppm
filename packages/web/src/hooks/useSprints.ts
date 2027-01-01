import type { ResourceKind } from '@/api/types';
import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import { fetchAllPages } from '@/api/pagination';
import type { ApiSprint, MetricDefinitions, SprintState } from '@/types';
import type { CapacitySource } from '@/features/resource/resourceUtils';
import { invalidateMyWork } from '@/hooks/myWorkQueryKeys';
import { toast } from '@/components/Toast/toast';
import { parseGuardrailBlockedError, parseGuardrailWarnings } from '@/hooks/useTaskMutations';

interface PaginatedSprintResponse {
  count: number;
  next: string | null;
  previous: string | null;
  results: ApiSprint[];
}

export interface UseSprintsResult {
  /**
   * The sprints on the response's FIRST page — pagination is not followed.
   * Fine for membership and bucketing, wrong for anything a user reads as a
   * total; use `totalCount` for that (#3313).
   */
  sprints: ApiSprint[];
  /**
   * The server's `count` for this project's sprints — the total across every
   * page, which `sprints.length` is not once the list paginates.
   *
   * `0` while the query is loading or after it failed, so a caller that shows
   * this number, or branches on `> 0`, must read `isLoading` / `error` first —
   * an unresolved read is "unknown", not "none" (#3313).
   */
  totalCount: number;
  isLoading: boolean;
  error: Error | null;
  /**
   * Re-run just this query — wired to the surface's error-state retry.
   * Optional so happy-path mocks/consumers that never retry aren't forced to
   * thread it; the production hook always provides it.
   */
  refetch?: () => void;
  /** When the list was last read, epoch ms: the "as of" beside its live totals. */
  dataUpdatedAt?: number;
}

/** Stale window for the sprint list and burndown reads; mirrors `useBurnChart`. */
export const SPRINT_READ_STALE_MS = 5 * 60 * 1000;

/**
 * GET /api/v1/projects/{id}/sprints/ — fetch every sprint for a project.
 *
 * Returns the first page (PLANNED, ACTIVE, COMPLETED, CANCELLED) in
 * chronological order so the timeline strip can render with one query.
 * The active sprint is derived from the same payload via
 * `useActiveSprint`; no separate request is needed.
 *
 * The whole paginated envelope is cached rather than just `results`, so the
 * server's `count` survives to callers that need a truthful total.
 */
export function useSprints(projectId: string | null | undefined): UseSprintsResult {
  const query = useQuery({
    queryKey: ['sprints', projectId],
    queryFn: async () => {
      const res = await apiClient.get<PaginatedSprintResponse>(`/projects/${projectId}/sprints/`);
      return res.data;
    },
    enabled: !!projectId,
    // Lifecycle mutations and the sprint_* WS handlers invalidate this key, so
    // a zero stale window only buys a refetch on every focus/mount (Reports,
    // Board and Sprints all mount it). Matches useBurnChart.
    staleTime: SPRINT_READ_STALE_MS,
  });

  return {
    sprints: query.data?.results ?? [],
    totalCount: query.data?.count ?? 0,
    isLoading: query.isLoading,
    error: query.error,
    dataUpdatedAt: query.dataUpdatedAt,
    refetch: () => void query.refetch(),
  };
}

/**
 * Every ACTIVE and PLANNED sprint on a project, across all pages.
 *
 * `useSprints` reads only page one, ordered by start date ascending, so on a
 * project with more than a page of sprint history the live ones are not in it
 * (#480). Keyed under `['sprints', projectId]` so lifecycle mutations and the
 * sprint_* WS handlers invalidate it with the main list.
 */
export function useLiveSprints(projectId: string | null | undefined): ApiSprint[] {
  const query = useQuery({
    queryKey: ['sprints', projectId, 'live'],
    queryFn: async () => {
      const path = `/projects/${projectId}/sprints/`;
      const pages = await Promise.all(
        (['ACTIVE', 'PLANNED'] satisfies SprintState[]).map((state) =>
          fetchAllPages<ApiSprint>(path, { state }),
        ),
      );
      return pages.flat();
    },
    enabled: !!projectId,
    staleTime: SPRINT_READ_STALE_MS,
  });
  return query.data ?? NO_SPRINTS;
}

const NO_SPRINTS: ApiSprint[] = [];

export interface UseActiveSprintResult {
  sprint: ApiSprint | null;
  isLoading: boolean;
  /**
   * The underlying sprint-list fetch error.
   *
   * `sprint === null` encodes two different situations — "this project has no
   * active sprint" and "we could not find out" — so a caller that gates a write
   * affordance or a disclosure on it must read this alongside `isLoading`
   * (rule 392, #3455). Withholding on unknown is correct; *explaining* the
   * withhold as "not in the active sprint" is a claim a failed read cannot make.
   */
  error: Error | null;
  /**
   * Re-run the sprint list query — wired to a surface's retry control. Optional
   * so happy-path mocks aren't forced to thread it; the production hook always
   * provides it.
   */
  refetch?: () => void;
}

/**
 * Derive the current active sprint from `useSprints` — the API guarantees
 * at most one `ACTIVE` sprint per project (ADR-0037 single-active rule).
 *
 * Returns `null` while the underlying query is loading, after it failed, or
 * when the project genuinely has no active sprint — read `isLoading` / `error`
 * to tell those apart. Does not fire a separate request — it reads from the
 * already-cached list, so callers can mount this hook freely without
 * worrying about double-fetching.
 */
export function useActiveSprint(projectId: string | null | undefined): UseActiveSprintResult {
  const { sprints, isLoading, error, refetch } = useSprints(projectId);
  const sprint = useMemo(() => sprints.find((s) => s.state === 'ACTIVE') ?? null, [sprints]);
  return { sprint, isLoading, error, refetch };
}

export interface SprintsByState {
  closed: ApiSprint[];
  active: ApiSprint | null;
  planned: ApiSprint[];
}

/**
 * Bucket sprints into closed / active / planned for the timeline strip.
 *
 * `closed` aggregates `COMPLETED` and `CANCELLED` (the strip greys both).
 * Each bucket is sorted by `start_date` ascending so the user reads the
 * project's history left-to-right.
 */
export function useSprintsByState(projectId: string | null | undefined): SprintsByState & {
  isLoading: boolean;
  error: Error | null;
} {
  const { sprints, isLoading, error } = useSprints(projectId);
  return useMemo(() => {
    const sorted = [...sprints].sort((a, b) => a.start_date.localeCompare(b.start_date));
    const closed: ApiSprint[] = [];
    const planned: ApiSprint[] = [];
    let active: ApiSprint | null = null;
    for (const s of sorted) {
      if (s.state === 'ACTIVE') active = s;
      else if (s.state === 'COMPLETED' || s.state === 'CANCELLED') closed.push(s);
      else planned.push(s);
    }
    return { closed, active, planned, isLoading, error };
  }, [sprints, isLoading, error]);
}

export interface CreateSprintPayload {
  name: string;
  goal?: string;
  start_date: string;
  finish_date: string;
  /** Optional milestone task ID this sprint advances toward. */
  target_milestone?: string | null;
}

export interface CloseSprintPayload {
  /**
   * Carry-over policy for incomplete tasks (ADR-0037 §Q2):
   *  - `'backlog'` (default): clear sprint FK, set status=BACKLOG
   *  - `'none'`: leave tasks attached to the closed sprint (retro fidelity)
   *  - `<sprint-id>`: reassign incomplete tasks to that sprint
   */
  carry_over_to: string;
  /**
   * Disposition for tasks still pending acceptance at close (ADR-0102 §7).
   *  - `'carry'` (default): carry pending tasks to the next sprint, still
   *    flagged pending; a fresh PENDING scope-change row is recorded.
   *  - `'reject'`: reject all pending tasks (remove from sprint).
   * Advisory only — close is never blocked. Omit when nothing is pending. */
  pending_disposition?: 'carry' | 'reject';
}

interface CloseSprintResponse {
  queued: true;
  request_id: string;
  /**
   * True when a close was already live for this sprint and this request joined it
   * instead of starting a second one (#2996). `request_id` is then the existing
   * request's id, and the two fields below carry the disposition that close is
   * ACTUALLY using — this request's own `carry_over_to` / `pending_disposition`
   * were not applied. Absent (not `false`) on the request that created the close.
   */
  deduplicated?: true;
  carry_over_to?: string;
  pending_disposition?: 'carry' | 'reject';
  /**
   * Advisory present only when the sprint had pending scope changes at close
   * (ADR-0102 §7). Close is NEVER blocked by this. */
  scope_pending_on_close?: {
    code: 'scope_pending_on_close';
    detail: string;
    pending_count: number;
    items: Array<{ id: string; task: string; item_name: string }>;
    default_disposition: 'carry';
  };
}

export interface UpdateSprintPayload {
  name?: string;
  goal?: string;
  start_date?: string;
  finish_date?: string;
  target_milestone?: string | null;
  /**
   * Planning capacity in points (ADR-0073). Writable on PLANNED and ACTIVE
   * sprints; locked on COMPLETED and CANCELLED. Set to null to clear.
   */
  capacity_points?: number | null;
  /**
   * WIP-overload threshold (#546). Writable on PLANNED and ACTIVE sprints;
   * locked on COMPLETED and CANCELLED — same gate as capacity_points. Set to
   * null to clear (suppresses the WIP chip).
   */
  wip_limit?: number | null;
  /**
   * Hold this sprint out of the velocity average/band and forecast (ADR-0113) —
   * the "Sprint 0" / setup-iteration escape hatch. SCHEDULER+ only. Unlike
   * capacity_points, editable in EVERY state including COMPLETED (teams realise
   * the contamination retrospectively).
   */
  exclude_from_velocity?: boolean;
}

/**
 * One over-capacity warning from the activate response. Member identity and hours
 * are the ADR-0104 `capacity` signal: outside its audience (the PM/Admin band by
 * default) the server sends only `{ type, detail_suppressed: true }`, one per
 * over-allocated member, so the count still renders but no name or hours do.
 */
export interface CapacityWarning {
  type: 'over_capacity';
  detail_suppressed?: boolean;
  member_id?: string;
  member_name?: string;
  committed_hours?: number;
  available_hours?: number;
  max_units?: string;
  max_units_source?: CapacitySource;
  suggested_commitment_points?: number;
}

/**
 * Activate response is the SprintSerializer payload plus a non-blocking
 * `warnings` array enumerating any capacity overruns at activation time
 * (ADR-0037 Q2 amendment). Callers surface the warnings inline; they do
 * not block the activation.
 */
export interface ActivateSprintResponse extends ApiSprint {
  warnings?: CapacityWarning[];
}

/**
 * Sprint write mutations: create a planned sprint and close the active
 * sprint via the outbox endpoint. Both invalidate the sprint list cache so
 * the UI refreshes without a manual refetch. Close returns 202 + request
 * id; callers poll the sprint detail (or subscribe via WebSocket) to
 * observe `state=COMPLETED`.
 */
export function useSprintMutations(projectId: string | null | undefined) {
  const queryClient = useQueryClient();

  const createSprint = useMutation({
    mutationFn: async (payload: CreateSprintPayload) => {
      const res = await apiClient.post<ApiSprint>(`/projects/${projectId}/sprints/`, payload);
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
    },
  });

  const closeSprint = useMutation({
    mutationFn: async ({
      sprintId,
      payload,
    }: {
      sprintId: string;
      payload: CloseSprintPayload;
    }) => {
      const res = await apiClient.post<CloseSprintResponse>(`/sprints/${sprintId}/close/`, payload);
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      // Velocity history gates surfaces on the project detail (#3339).
      void queryClient.invalidateQueries({ queryKey: ['project', projectId], exact: true });
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'sprint' && q.queryKey[2] === 'burndown',
      });
    },
  });

  // POST /api/v1/sprints/{id}/activate/ — PLANNED → ACTIVE.
  // The API enforces the single-active-sprint constraint (409 on conflict)
  // and returns the updated sprint plus a non-blocking capacity warnings
  // array; the caller renders them inline (issue #299).
  const activateSprint = useMutation({
    mutationFn: async (sprintId: string) => {
      const res = await apiClient.post<ActivateSprintResponse>(
        `/sprints/${sprintId}/activate/`,
        {},
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'sprint' && q.queryKey[2] === 'burndown',
      });
    },
  });

  // PATCH /api/v1/sprints/{id}/ — edit a PLANNED sprint's name, goal, or
  // window. The serializer marks state / committed_* / activated_at as
  // read-only so this endpoint cannot transition a sprint by accident.
  const updateSprint = useMutation({
    mutationFn: async ({
      sprintId,
      payload,
    }: {
      sprintId: string;
      payload: UpdateSprintPayload;
    }) => {
      const res = await apiClient.patch<ApiSprint>(`/sprints/${sprintId}/`, payload);
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      // exclude_from_velocity (ADR-0113) changes the velocity average/band and
      // both forecasts, so refresh those cards — not just the sprint list.
      void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'velocity'] });
      void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'forecast'] });
      void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'sprint-forecast'] });
    },
  });

  return { createSprint, closeSprint, activateSprint, updateSprint };
}

// ---------------------------------------------------------------------------
// Close-request watch (#2992)
// ---------------------------------------------------------------------------

/** One guardrail verdict from a sprint close's carry-over (#5401). */
export interface CarryOverWarning {
  task_id: string;
  task_name: string;
  rule: string;
  detail: string;
  /** True when the task stayed in the closed sprint; false when it carried with a warning. */
  blocked: boolean;
}

/** Toast copy for a close's carry-over verdicts, or null when there is nothing to say. */
export function carryOverWarningMessage(
  warnings: readonly CarryOverWarning[] | undefined,
  sprintName: string,
): string | null {
  if (!warnings || warnings.length === 0) return null;
  const blocked = warnings.filter((w) => w.blocked);
  const parts: string[] = [];
  if (blocked.length > 0) {
    parts.push(
      `${String(blocked.length)} ${blocked.length === 1 ? 'task' : 'tasks'} stayed in ${sprintName}: ` +
        blocked.map((w) => `${w.task_name} (${w.detail})`).join('; '),
    );
  }
  const warned = warnings.filter((w) => !w.blocked);
  if (warned.length > 0) {
    parts.push(warned.map((w) => `${w.task_name} carried over: ${w.detail}`).join('; '));
  }
  return parts.join(' ');
}

/** Lifecycle of one queued sprint close, as reported by the read route (#2894). */
export type SprintCloseRequestStatus = 'PENDING' | 'IN_FLIGHT' | 'COMPLETED' | 'FAILED';

/**
 * `GET /api/v1/sprints/{id}/close-request/` — the most recent close attempt.
 *
 * `error_message` is role-gated server-side: project Admins get the raw failure
 * text, everyone else (and every agent token) gets a complete, human-readable
 * summary sentence. Either way it is ready to render verbatim — never build a
 * client-side map from `failure_reason` to copy, or the UI starts disagreeing
 * with the API about what happened.
 */
export interface SprintCloseRequestState {
  id: string;
  sprint: string;
  status: SprintCloseRequestStatus;
  attempt_count: number;
  failure_reason: string;
  error_message: string;
  requested_at: string;
  started_at: string | null;
  completed_at: string | null;
  next_attempt_at: string | null;
  /** ADR-0101 verdicts from the close-time carry-over (#5401); `blocked` tasks stayed behind. */
  carry_over_warnings?: CarryOverWarning[];
  /**
   * Whether this request will never be attempted again — the field to branch
   * on. `status === 'FAILED'` on its own means nothing: the drain re-queues a
   * failed close for up to three attempts, so a FAILED row with a live retry
   * clock is one that is about to run again. Only `terminal` distinguishes
   * "gave up" from "trying again in a minute".
   */
  terminal: boolean;
}

/** How often the fallback poll asks, while a close is still in flight. */
export const CLOSE_WATCH_POLL_MS = 3_000;

/**
 * How many times the fallback poll asks before giving up.
 *
 * A close that neither completes nor fails within this many rounds is stuck in
 * a way no further polling diagnoses, and an unbounded poll on a wedged request
 * would outlive the tab.
 *
 * Counted in attempts rather than wall-clock seconds on purpose. TanStack
 * pauses `refetchInterval` while the tab is hidden, so a deadline of
 * `Date.now() - startedAt > N` expires against a clock that keeps running while
 * the polling that was supposed to fill it does not — background the tab for
 * three minutes and the watch dies having asked zero times. That is the exact
 * pairing this fallback exists for (a client whose socket is down, on a tab
 * they have switched away from), so the budget has to be spent on requests
 * actually made.
 */
export const CLOSE_WATCH_MAX_POLLS = 60;

/**
 * Watch a queued sprint close through to its outcome (#2992).
 *
 * `POST /sprints/{id}/close/` returns 202 and the work happens on a Celery
 * drain, so the close can still fail minutes after the button was pressed. The
 * `sprint_close_failed` WebSocket event is the primary signal — its handler in
 * `useProjectWebSocket` invalidates this exact query key, so the outcome lands
 * as soon as the server knows it. The poll below is the fallback for a client
 * whose socket is down or who missed the frame, which is why it is bounded
 * rather than fast: it is a safety net, not the mechanism.
 *
 * Returns the failure only once it is **terminal**. A close that failed and is
 * scheduled to retry surfaces nothing at all — the drain re-runs it about a
 * minute later and it usually succeeds, so announcing it would alarm the user
 * about something that self-heals before they could act on it.
 *
 * Safe to point at any sprint, not just one this session closed: the route
 * 404s when no close was ever requested and reports a terminal row otherwise,
 * and both outcomes stop the poll after a single request. That is what lets the
 * banner survive a reload and reach a teammate who did not press the button.
 *
 * @param sprintId Sprint whose close to watch, or null to watch nothing.
 */
export function useSprintCloseWatch(sprintId: string | null) {
  const query = useQuery({
    queryKey: ['sprint', sprintId, 'close-request'],
    queryFn: async () => {
      const res = await apiClient.get<SprintCloseRequestState>(
        `/sprints/${sprintId}/close-request/`,
      );
      return res.data;
    },
    enabled: Boolean(sprintId),
    // The row is rewritten by a worker we are not in the request path of, so a
    // cached copy is never trustworthy while the close is live.
    staleTime: 0,
    refetchInterval: (q) => {
      // Settled: the server will not change its mind.
      if (q.state.data?.terminal) return false;
      // A 404 means no close was ever requested for this sprint, which is the
      // common case for a sprint nobody is closing. Stopping on error also
      // keeps the fallback from hammering an unhealthy backend — the moment a
      // close fails is exactly the moment the backend is least able to absorb
      // a request every three seconds from every open tab.
      if (q.state.status === 'error') return false;
      const asked = q.state.dataUpdateCount + q.state.errorUpdateCount;
      if (asked >= CLOSE_WATCH_MAX_POLLS) return false;
      return CLOSE_WATCH_POLL_MS;
    },
  });

  const state = query.data ?? null;
  return {
    state,
    /**
     * The close is over and the sprint did not close. Null in every other
     * situation, including a failure the server still intends to retry.
     */
    terminalFailure: state !== null && state.terminal && state.status === 'FAILED' ? state : null,
  };
}

// ---------------------------------------------------------------------------
// Cadence generator (#2968)
// ---------------------------------------------------------------------------

/** Upper bound the API enforces on one generate call — mirrored for client-side validation. */
export const MAX_GENERATED_SPRINTS = 52;

/** One row the operator may edit before committing a generated cadence. */
export interface SprintCadenceEdit {
  name: string;
  start_date: string;
  finish_date: string;
}

export interface GenerateSprintsPayload {
  /** Required unless `sprints` is supplied. */
  count?: number;
  /** Required unless `sprints` is supplied. Snapped forward to a working day. */
  start_date?: string;
  /** Working days per iteration (min 2), counted against the project calendar. */
  length_days?: number;
  /** Must contain `{n}`. */
  name_pattern?: string;
  first_index?: number;
  /** Compute and return the cadence without writing anything. */
  dry_run?: boolean;
  /**
   * Stored on the FIRST generated iteration only, and only when supplied —
   * generation never sets a capacity on its own. SCHEDULER+ only; the API
   * rejects it below that role.
   */
  first_sprint_capacity_points?: number | null;
  /** The operator's edited preview rows. Wins over count/start_date when present. */
  sprints?: SprintCadenceEdit[];
}

export interface SprintCadenceRow {
  name: string;
  start_date: string;
  finish_date: string;
  working_days: number;
  /** Every non-working day the window spans — weekends included, not holidays only. */
  non_working_days_skipped: number;
  /** `new` in a preview, `created`/`exists` after a commit. */
  status: 'new' | 'exists' | 'created';
  id: string | null;
}

/**
 * A suggested first-iteration points figure — a planning aid, never a cap.
 *
 * `note` is server-owned copy that must be rendered alongside `points`: the
 * whole point of the suggestion is that it does not become a ceiling the tool
 * imposes on the team (ADR-0073 sovereignty rule). `points` is null when the
 * team has no closed iteration to average.
 */
export interface SprintCapacityHint {
  points: number | null;
  basis: 'velocity_average' | 'no_history' | 'suppressed';
  sprints_sampled: number;
  note: string;
}

export interface GenerateSprintsResponse {
  dry_run: boolean;
  sprints: SprintCadenceRow[];
  created_count: number;
  skipped_count: number;
  capacity_hint: SprintCapacityHint;
}

/**
 * Generate a whole sprint cadence in one call (#2968).
 *
 * The same mutation serves preview and commit: pass `dry_run: true` for the
 * editable preview (writes nothing, identical response shape) and omit it to
 * commit. Only the committing call invalidates the caches — a preview has
 * nothing to invalidate, and refetching on it would flicker the page behind the
 * wizard for no reason.
 *
 * Generation is idempotent on name server-side, so a double submit produces one
 * cadence; rows that already existed come back with `status: 'exists'`.
 */
export function useGenerateSprints(projectId: string | null | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: GenerateSprintsPayload) => {
      const res = await apiClient.post<GenerateSprintsResponse>(
        `/projects/${projectId}/sprints/generate/`,
        payload,
      );
      return res.data;
    },
    onSuccess: (data) => {
      if (data.dry_run) return;
      void queryClient.invalidateQueries({ queryKey: ['sprints', projectId] });
      // A new cadence changes the forecast horizon and the sprint-count basis
      // these cards read from, so none may be left showing the old series.
      void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'velocity'] });
      void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'forecast'] });
      void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'sprint-forecast'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Burndown / capacity / velocity reads (issue #228)
// ---------------------------------------------------------------------------

export interface SprintBurnSnapshot {
  id: string;
  snapshot_date: string;
  remaining_points: number;
  remaining_task_count: number;
  completed_points: number;
  completed_task_count: number;
  scope_change_points: number;
  scope_change_task_count: number;
  created_at: string;
}

export interface SprintBurndown {
  sprint: ApiSprint;
  snapshots: SprintBurnSnapshot[];
  /** Current-sprint burn pace vs the ideal line (#984). */
  burn_status?: 'ahead' | 'behind' | 'on_track' | 'no_data';
  /** Why `burn_status` is `no_data` (rule 119, #4778); null when a pace was computed. */
  burn_status_reason?: 'no_commitment' | 'no_snapshots' | null;
  /** Signed: positive = ahead of ideal, negative = behind. Null with no data. */
  trend_points?: number | null;
  projected_finish_date?: string | null;
  /** When the server computed the pace — this endpoint owns the sprint burn figures (ADR-1314). */
  as_of?: string;
  /** The server's definitions for the series and pace; render verbatim. */
  definitions?: MetricDefinitions;
}

/** GET /api/v1/sprints/{id}/burndown/ — sprint metadata + actual burn series. */
export function useSprintBurndown(sprintId: string | null | undefined) {
  return useQuery({
    queryKey: ['sprint', sprintId, 'burndown'],
    queryFn: async () => {
      const res = await apiClient.get<SprintBurndown>(`/sprints/${sprintId}/burndown/`);
      return res.data;
    },
    enabled: !!sprintId,
    // Snapshot-driven (changes daily); sprint close/activate/scope-change
    // invalidate ['sprint', id, 'burndown'] explicitly.
    staleTime: SPRINT_READ_STALE_MS,
  });
}

export interface SprintCapacityMember {
  member_id: string;
  member_name: string;
  initials: string;
  resource_kind?: ResourceKind;
  max_units?: string;
  max_units_source?: CapacitySource;
  /** On the resource's own calendar, or the project's when it has none. */
  working_days?: number;
  hours_per_day?: number;
  committed_hours: number;
  available_hours: number;
  ratio: number;
  is_over: boolean;
}

export interface SprintCapacity {
  members: SprintCapacityMember[];
  totals: {
    committed_hours: number;
    available_hours: number;
    ratio: number;
    buffer_hours: number;
    label: 'on_track' | 'at_risk' | 'over_capacity';
    pto_days: number;
  };
  working_days: number;
  hours_per_day: number;
  /**
   * True when the reader is outside the project's `capacity` signal audience
   * (ADR-0104, #2854): `members` is empty and only `totals` is real.
   */
  capacity_suppressed: boolean;
  /** When the server computed it (ADR-1314, #4777). */
  as_of?: string;
  /** Names sprint capacity as one sprint on one project, not load across projects. */
  definitions?: { ratio: string };
}

/** GET /api/v1/sprints/{id}/capacity/ — per-person + aggregate capacity (#228). */
export function useSprintCapacity(sprintId: string | null | undefined) {
  return useQuery({
    queryKey: ['sprint', sprintId, 'capacity'],
    queryFn: async () => {
      const res = await apiClient.get<SprintCapacity>(`/sprints/${sprintId}/capacity/`);
      return res.data;
    },
    enabled: !!sprintId,
  });
}

/** A prior-sprint unfinished task surfaced in the Planning carryover preview (#865). */
export interface IncomingCarryoverTask {
  /** Live task id, or null when the task was hard-deleted after close. */
  id: string | null;
  short_id: string;
  qualified_id: string;
  name: string;
  story_points: number | null;
  /** Live task type; null when hard-deleted. An epic counts as zero points (#5399). */
  type?: string | null;
  /** True when this task is now committed to the current PLANNED sprint. */
  pulled_in_to_current: boolean;
}

export interface IncomingCarryover {
  prior_sprint: {
    id: string;
    short_id_display: string;
    qualified_id: string;
    name: string;
    start_date: string;
    finish_date: string;
  } | null;
  tasks: IncomingCarryoverTask[];
}

/**
 * GET /api/v1/sprints/{id}/incoming_carryover/ — read-only "what rolled forward
 * from the prior sprint" preview for the Planning surface (#865, ADR-0094 §3).
 * Re-derives the prior closed sprint's unfinished tasks server-side; the sidebar
 * suppresses itself when `tasks` is empty.
 */
export function useIncomingCarryover(sprintId: string | null | undefined) {
  return useQuery({
    queryKey: ['sprint', sprintId, 'incoming-carryover'],
    queryFn: async () => {
      const res = await apiClient.get<IncomingCarryover>(
        `/sprints/${sprintId}/incoming_carryover/`,
      );
      return res.data;
    },
    enabled: !!sprintId,
  });
}

/** A single mid-sprint scope-change audit event (#543/#550). */
export interface ScopeChangeEvent {
  id: string;
  item_name: string;
  story_points: number | null;
  added_by_name: string | null;
  added_at: string;
  goal_impact: boolean;
  /** `recorded`: a notify-only `removal`. `reverted`: a row that no longer applies
   *  (a removal undone, or an injection whose task left before anyone decided). */
  status: 'pending' | 'accepted' | 'rejected' | 'recorded' | 'reverted';
  /** ADR-1485 D1: `slip` rows are proposed date moves on committed work. They are
   *  listed so they stay visible, but the server never counts them in `summary`.
   *  `removal`: a committed task left the sprint (deleted, unassigned or moved). */
  kind?: 'injection' | 'slip' | 'removal';
  /** The task's story points when the row was written; a removal reads its points here. */
  points?: number | null;
  proposed_start?: string | null;
  proposed_finish?: string | null;
  batch_id?: string | null;
  decision_reason?: string;
  task_id?: string;
  /** The task's citable reference (`PLAT-T-10`); null with no task. */
  task_qualified_id?: string | null;
  /** Slips only: the sprint end date, and the task's start / finish as they are now. */
  sprint_finish_date?: string | null;
  current_start?: string | null;
  current_finish?: string | null;
  /** The requester's reason; empty when none was given. */
  reason?: string;
  decided_by_name?: string | null;
  decided_at?: string | null;
  /** The capacity the decider acted in when they decided: `team` (Scrum Master or Product
   *  Owner) or `admin_override` (an Admin or Owner holding neither). Null or absent means
   *  not known (undecided, closed by the system, decided before this was recorded, or
   *  rejected at sprint close by someone who could no longer decide scope); never show it
   *  as either kind. */
  decided_via?: 'team' | 'admin_override' | null;
}

export interface SprintScopeChanges {
  summary: {
    /** Story points still in the sprint (pending + accepted injections). */
    points_added: number;
    /** Story points injected then rejected (removed back out). */
    points_removed: number;
    /** Count of injected tasks still in the sprint — the SprintPanel badge number. */
    added_mid_sprint_count: number;
    /** Commitment slips waiting for a decision (ADR-1485 D1). */
    pending_slip_count: number;
    /** Total scope-change rows (added + removed). */
    total: number;
  };
  events: ScopeChangeEvent[];
}

/**
 * GET /api/v1/sprints/{id}/scope-changes/ — mid-sprint scope-change audit + delta
 * (#543/#550). Drives the persistent "Scope changed" chip, its delta drawer, and
 * the SprintPanel "N added mid-sprint" badge. Aggregated point sums + ids only,
 * no per-assignee data (Morgan VoC guardrail).
 */
export function useSprintScopeChanges(sprintId: string | null | undefined) {
  return useQuery({
    queryKey: ['sprint', sprintId, 'scope-changes'],
    queryFn: async () => {
      const res = await apiClient.get<SprintScopeChanges>(`/sprints/${sprintId}/scope-changes/`);
      return res.data;
    },
    enabled: !!sprintId,
  });
}

/** One mid-sprint duration-change event surfaced on the changes-log (ADR-0151, issue 1254). */
export interface SprintDurationChangeEvent {
  id: string;
  task_id: string;
  task_name: string | null;
  old_duration: number;
  new_duration: number;
  percent_complete_at_change: number;
  /** Non-null only when the policy prorated the % (keep/confirm leave it null). */
  percent_complete_after: number | null;
  policy_applied: 'keep' | 'prorate' | 'confirm';
  /** The acting user's integer id; null for automated events. Compare with `isSameUser`. */
  actor_id: number | null;
  actor_name: string | null;
  created_at: string;
}

export interface SprintDurationChanges {
  events: SprintDurationChangeEvent[];
}

/**
 * GET /api/v1/sprints/{id}/duration-events/ — duration-change events captured
 * against this sprint (ADR-0151, issue 1254). A per-sprint aggregate of the
 * `TaskDurationChangeEvent` rows whose active sprint was recorded at change time,
 * so the sprint changes-log surfaces a mid-sprint duration change without fanning
 * out one request per sprint task. Read-only; team-readable (Viewer+).
 */
export function useSprintDurationChanges(sprintId: string | null | undefined) {
  return useQuery({
    queryKey: ['sprint', sprintId, 'duration-events'],
    queryFn: async () => {
      const res = await apiClient.get<SprintDurationChanges>(
        `/sprints/${sprintId}/duration-events/`,
      );
      return res.data;
    },
    enabled: !!sprintId,
  });
}

export interface VelocitySprintEntry {
  id: string;
  name: string;
  start_date: string;
  finish_date: string;
  committed_points: number | null;
  completed_points: number | null;
  committed_task_count: number | null;
  completed_task_count: number | null;
  /**
   * ADR-0113: this sprint is held out of the velocity average/band and forecast
   * (a setup/ramp-up "Sprint 0"). The bar is rendered muted + hatched and marked,
   * not dropped — and it does not contribute to the rolling-avg line or ± band.
   */
  exclude_from_velocity: boolean;
}

export interface ProjectVelocity {
  sprints: VelocitySprintEntry[];
  rolling_avg_points: number | null;
  rolling_stdev_points: number | null;
  forecast_range_low: number | null;
  forecast_range_high: number | null;
  rolling_avg_tasks: number | null;
  rolling_stdev_tasks: number | null;
  /** Rolling 6-sprint team velocity in points-per-working-day (ADR-0065). */
  team_velocity_per_day: number | null;
  /**
   * ADR-0113: how many of the displayed sprints are excluded from velocity, so
   * the UI can render "N excluded from this forecast" without re-deriving it.
   */
  excluded_count: number;
  /**
   * Set by the server (ADR-0104 §2.1) when the requester's tier is below the
   * velocity signal's audience: the per-sprint series and the point-based
   * rolling/forecast numbers are nulled out. The client renders a "team-private"
   * gated state instead of a misleading "no sprints" empty state. Absent/false
   * for in-audience readers.
   */
  velocity_suppressed?: boolean;
}

/** GET /api/v1/projects/{id}/velocity/ — last-8 closed sprint stats. */
export function useProjectVelocity(projectId: string | null | undefined) {
  return useQuery({
    queryKey: ['project', projectId, 'velocity'],
    queryFn: async () => {
      const res = await apiClient.get<ProjectVelocity>(`/projects/${projectId}/velocity/`);
      return res.data;
    },
    enabled: !!projectId,
  });
}

/** A persisted milestone reforecast row (ADR-0106 §5, #860) — band + dates only. */
export interface ForecastSnapshot {
  id: string;
  milestone_id: string | null;
  milestone_name: string | null;
  basis: string;
  /** ISO date — the deterministic CPM finish. */
  cpm_finish: string | null;
  /**
   * Which edge of `cpm_finish` the milestone sits on (#4178): true = the start of
   * that day, false = its end, null = unknown (a snapshot older than the field).
   * The start of a Monday is the same point in working time as the end of the
   * Friday before it. Optional: absent from servers that predate it.
   */
  cpm_finish_at_day_start?: boolean | null;
  /**
   * Server-computed move of `cpm_finish` since `previous`, in calendar days but
   * measured in working time — 0 when the shown date only hopped a weekend
   * (#4178). Null with no previous snapshot. Prefer this over diffing the dates.
   */
  cpm_finish_shift_days?: number | null;
  /** ISO date — Monte Carlo P50 / P80 finish. */
  p50: string | null;
  p80: string | null;
  velocity_low: number | null;
  velocity_high: number | null;
  confidence: string | null;
  unmodeled_dependency: boolean;
  taken_at: string;
  /**
   * The immediately-prior snapshot for this milestone (#730), for the
   * delta-since-last-close read on the bridge proof card. Null when this is the
   * first forecast. Carries the same shape minus the id/name/unmodeled fields.
   */
  previous: {
    cpm_finish: string | null;
    cpm_finish_at_day_start?: boolean | null;
    p50: string | null;
    p80: string | null;
    velocity_low: number | null;
    velocity_high: number | null;
    basis: string;
    confidence: string | null;
    taken_at: string;
  } | null;
  /**
   * Name of the closed sprint whose reforecast produced THIS snapshot, when it
   * can be attributed to exactly one close (#730); null when the change can't be
   * unambiguously tied to a single sprint close (e.g. an interleaved manual
   * refresh) — the card then reads "since the last forecast".
   */
  previous_sprint_name: string | null;
}

/**
 * Project delivery forecast (ADR-0106 §5, #487/#860). `velocity` is the same
 * payload as {@link useProjectVelocity} (and inherits the ADR-0104 suppression);
 * `sprints_to_complete_*` re-paces the remaining committed backlog into a sprint
 * count range; `milestones` is the latest snapshot per bound milestone.
 */
export interface ProjectForecast {
  velocity: ProjectVelocity;
  /**
   * `null` when the ADR-0104 velocity gate suppressed it — the reader is below
   * the velocity audience, so the basis is withheld along with the band
   * (`views.py`: /forecast/ must not be a side-channel back to the same numbers,
   * #981).
   *
   * Was typed `number`, which was a lie the compiler enforced: the server has
   * always been able to send `null` here, and the only thing standing between a
   * below-audience reader and a wrong render was one call site remembering to
   * pass `enabled: false`. Typed honestly so a second call site cannot forget
   * silently (#2966).
   */
  remaining_committed_points: number | null;
  /** `null` for two different reasons — warm-up, or the velocity gate. */
  sprints_to_complete_low: number | null;
  sprints_to_complete_high: number | null;
  milestones: ForecastSnapshot[];
  /** Which forecast this project headlines for this reader (ADR-1485 D4). */
  headline_forecast_kind?: 'cpm_monte_carlo' | 'team_velocity';
}

/**
 * GET /api/v1/projects/{id}/forecast/ — the bridge delivery forecast read.
 *
 * Safe to call for any project member. For a reader below the velocity audience
 * (ADR-0104) the server withholds the velocity figures, sends `null` for
 * `remaining_committed_points` and `sprints_to_complete_*`, and names the schedule in
 * `headline_forecast_kind`; the milestone rows still arrive. A caller that renders only
 * the velocity half can pass `enabled: false` to save the request, and one that renders
 * any of those fields must handle the nulls.
 */
export function useProjectForecast(
  projectId: string | null | undefined,
  options: { enabled?: boolean } = {},
) {
  const { enabled = true } = options;
  return useQuery({
    queryKey: ['project', projectId, 'forecast'],
    queryFn: async () => {
      const res = await apiClient.get<ProjectForecast>(`/projects/${projectId}/forecast/`);
      return res.data;
    },
    enabled: !!projectId && enabled,
  });
}

/**
 * GET /api/v1/projects/{id}/sprint-forecast/ — backlog delivery forecast (#487).
 *
 * Velocity Monte Carlo: P50/P80 sprint counts + calendar dates to clear the
 * remaining committed backlog.
 *
 * ADR-0130 D3: the forecast has two bases. The discriminator is `forecast_basis`,
 * NOT the legacy `basis` (which is frozen at `"monte_carlo"` for back-compat —
 * never branch on it; web-rule 176). The `velocity` path forecasts in sprints +
 * points (`p50_sprints`/`remaining_points`); the `throughput` path is a continuous-
 * flow team and forecasts in item counts + dates (`remaining_count`, sprint counts
 * null) and can report `"insufficient_flow_history"`. Both are real Monte Carlo, so
 * P50/P80/P95 vocabulary is honest for either (web-rule 166) — only the units and
 * language differ.
 */
export interface SprintForecast {
  status: 'ready' | 'warming_up' | 'insufficient_flow_history';
  remaining_points: number | null;
  /** Throughput-path equivalent of `remaining_points`; null on the velocity path. */
  remaining_count: number | null;
  sample_count: number;
  p50_sprints: number | null;
  p80_sprints: number | null;
  p50_date: string | null;
  p80_date: string | null;
  p95_date: string | null;
  /** Legacy constant — kept for back-compat; do NOT branch on it (web-rule 176). */
  basis: 'monte_carlo';
  /** ADR-0130 D3 discriminator — branch on THIS. */
  forecast_basis: 'velocity' | 'throughput';
  velocity_suppressed: boolean;
  /**
   * Whether any simulated run hit the sampler's horizon clamp (#2469), so the upper
   * percentiles are lower bounds. `null` = unknown: no forecast yet, or the reader is
   * below the velocity audience (ADR-0104). Null is NOT "not saturated" — never
   * render it as the all-clear.
   */
  horizon_saturated: boolean | null;
}

export function useSprintForecast(
  projectId: string | null | undefined,
  options: { enabled?: boolean } = {},
) {
  const { enabled = true } = options;
  return useQuery({
    queryKey: ['project', projectId, 'sprint-forecast'],
    queryFn: async () => {
      const res = await apiClient.get<SprintForecast>(`/projects/${projectId}/sprint-forecast/`);
      return res.data;
    },
    enabled: !!projectId && enabled,
  });
}

/** The five canonical board statuses a CFD row counts, in board order (ADR-0130 D1). */
export interface CfdCounts {
  BACKLOG: number;
  NOT_STARTED: number;
  IN_PROGRESS: number;
  REVIEW: number;
  COMPLETE: number;
}

/** P50/P80/P95 day-count percentiles; all null when nothing completed in the window. */
export interface FlowPercentiles {
  p50: number | null;
  p80: number | null;
  p95: number | null;
}

/**
 * Methodology-neutral flow analytics (ADR-0130 D1): cycle/lead-time percentiles, a
 * daily cumulative-flow diagram, and a weekly throughput series — computed-on-read.
 *
 * The historical distributions (`cycle_time`/`lead_time`/`cfd`/`throughput`) are
 * team-private (ADR-0104 `flow_metrics` signal, TEAM/TEAM). For a below-audience
 * reader the server empties them and sets `flow_metrics_suppressed=true`; the web
 * surface then renders a content-free wall (web-rule 165/176). `data_integrity` is
 * aggregate-only — never per-person — and is zeroed under suppression.
 */
export interface FlowMetrics {
  window_days: number;
  since: string;
  until: string;
  cycle_time: FlowPercentiles;
  lead_time: FlowPercentiles;
  cfd: { date: string; counts: CfdCounts }[];
  throughput: { week_start: string; completed_count: number }[];
  data_integrity: {
    bulk_moved_count: number;
    backdated_count: number;
    missing_transition_count: number;
  };
  flow_metrics_suppressed: boolean;
}

/** GET /api/v1/projects/{id}/flow-metrics/?window= — flow analytics (ADR-0130 D1). */
export function useFlowMetrics(
  projectId: string | null | undefined,
  options: { window?: number; enabled?: boolean } = {},
) {
  const { window, enabled = true } = options;
  return useQuery({
    queryKey: ['project', projectId, 'flow-metrics', window ?? 'default'],
    queryFn: async () => {
      const res = await apiClient.get<FlowMetrics>(
        `/projects/${projectId}/flow-metrics/`,
        window ? { params: { window } } : undefined,
      );
      return res.data;
    },
    enabled: !!projectId && enabled,
  });
}

/** One task that was in the sprint at close but didn't complete (#985). */
export interface DidntShipItem {
  task_id: string | null;
  task_short_id: string;
  /** Citable `PLAT-T-10` form (#3888); render this, falling back to `task_short_id`. */
  task_qualified_id?: string;
  task_title: string;
  /** Null for readers below the velocity audience (ADR-0104 side-channel guard). */
  story_points: number | null;
  final_status: string;
  /** Null on a provisional (not-yet-closed) sprint — decided at close. */
  disposition: 'carried' | 'dropped' | 'completed' | null;
  next_sprint_id: string | null;
  next_sprint_name: string | null;
  was_pending: boolean;
}

/**
 * A shipped (completed) story in the Sprint Review (#924, ADR-0118). Carries its
 * acceptance state (met/total criteria) and whether the team flagged it for the
 * stakeholder demo. `story_points` is null below the velocity audience (ADR-0104).
 * `outcome_id` is the SprintTaskOutcome row PK (the demo-toggle key); null for a
 * provisional sprint, where no snapshot row exists and demo curation is unavailable.
 */
export interface ReviewShippedStory {
  outcome_id: string | null;
  task_id: string | null;
  task_short_id: string;
  /** Citable `PLAT-T-10` form (#3888); render this, falling back to `task_short_id`. */
  task_qualified_id?: string;
  task_title: string;
  story_points: number | null;
  acceptance: { met: number; total: number };
  /** The specific UNMET criteria (names only) for the #1131 click-through; empty
   * when fully accepted or no criteria. */
  unmet_criteria: { id: string; text: string }[];
  /** Optional contributor note left at review (#1131); "" when unset. */
  review_note: string;
  /** True once the story has been carried forward to the backlog (#1132). */
  flagged_to_backlog: boolean;
  demo_ready: boolean;
  /** Dense demo walkthrough order (#1130); 0 when unset. */
  demo_order: number;
  /** Free-text presenter for the demo (#1130); "" when unset. */
  presenter: string;
}

/**
 * Consolidated sprint-review read (#985, ADR-0176 §3). The single server-owned
 * surface for review: commitment, goal verdict (#983), velocity Δ + burn status
 * (#984), the "didn't ship" list (#982), and a retro summary — nothing derived
 * client-side. `velocity` is null when the reader is below the velocity audience
 * (ADR-0104). `provisional` is true for ACTIVE/PLANNED (live, not snapshotted);
 * `outcome_recorded` is false for sprints closed before membership was captured.
 */
export interface SprintOutcome {
  sprint_id: string;
  state: SprintState;
  provisional: boolean;
  outcome_recorded: boolean;
  name: string;
  start_date: string;
  finish_date: string;
  closed_at: string | null;
  goal: string;
  goal_outcome: 'MET' | 'PARTIAL' | 'MISSED' | null;
  commitment: {
    committed_points: number | null;
    committed_task_count: number | null;
    completed_points: number | null;
    completed_task_count: number | null;
    completion_ratio_points: number | null;
    completion_ratio_tasks: number | null;
  };
  velocity: {
    completed_points: number | null;
    velocity_delta_points: number | null;
    rolling_avg_points: number | null;
    burn_status: 'ahead' | 'on_track' | 'behind' | 'no_data';
    /** Why `burn_status` is `no_data` (rule 119, #4778); null when a pace was computed. */
    burn_status_reason?: 'no_commitment' | 'no_snapshots' | null;
    trend_points: number | null;
    projected_finish_date: string | null;
    /** The sprint burndown owner's sentences for the three burn figures (ADR-1314). */
    definitions?: MetricDefinitions;
  } | null;
  didnt_ship: DidntShipItem[];
  didnt_ship_summary: {
    carried_count: number;
    carried_points: number | null;
    dropped_count: number;
    dropped_points: number | null;
  };
  retro_summary: {
    retro_id: string;
    action_item_count: number;
    has_notes: boolean;
  } | null;
  /**
   * Sprint Review breakdown (#924, ADR-0118). Counts always present; `*_points`
   * are null below the velocity audience (ADR-0104). `shipped` are the completed
   * stories (acceptance + demo candidates); `demo_list` is the team's curated
   * walkthrough (short ids; empty on a provisional sprint).
   */
  review: {
    accepted_count: number;
    not_accepted_count: number;
    no_criteria_count: number;
    accepted_points: number | null;
    not_accepted_points: number | null;
    shipped: ReviewShippedStory[];
    demo_list: string[];
    /** Committed-at-planning → shipped COUNT delta (#1129) — ALWAYS visible (never
     * velocity-gated; only points are gated). `carried_count` is null on a
     * provisional sprint (disposition not yet decided). */
    commitment: {
      committed_count: number | null;
      shipped_count: number;
      carried_count: number | null;
    };
  };
  // Realized milestone slip vs baseline (#1098) — schedule fact, not velocity-gated.
  // Present only on a CLOSED sprint bound to a milestone with a baselined finish.
  // slip_days is positive when late; basis is "actual" once the milestone finished.
  milestone_slip: {
    milestone_id: string;
    milestone_name: string;
    milestone_short_id: string;
    /** Citable `PLAT-T-10` form (#3888). */
    milestone_qualified_id?: string;
    slip_days: number;
    baseline_finish: string;
    forecast_finish: string;
    basis: 'actual' | 'forecast';
  } | null;
}

/** GET /api/v1/sprints/{id}/outcome/ — the consolidated sprint-review read (#985). */
export function useSprintOutcome(
  sprintId: string | null | undefined,
  options: { enabled?: boolean } = {},
) {
  const { enabled = true } = options;
  return useQuery({
    queryKey: ['sprint', sprintId, 'outcome'],
    queryFn: async () => {
      const res = await apiClient.get<SprintOutcome>(`/sprints/${sprintId}/outcome/`);
      return res.data;
    },
    enabled: !!sprintId && enabled,
  });
}

/**
 * POST /api/v1/sprint-task-outcomes/{id}/toggle-demo/ — flag/unflag a shipped story
 * for the Sprint Review demo list (#924, ADR-0118). Member+, team-owned. Invalidates
 * the outcome read so the demo grouping refreshes.
 */
export function useToggleDemo(sprintId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ outcomeId, demoReady }: { outcomeId: string; demoReady: boolean }) => {
      const res = await apiClient.post<{ id: string; demo_ready: boolean }>(
        `/sprint-task-outcomes/${outcomeId}/toggle-demo/`,
        { demo_ready: demoReady },
      );
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['sprint', sprintId, 'outcome'] });
    },
  });
}

/**
 * POST /api/v1/sprints/{id}/demo-list/reorder — drag reorder of the Sprint Review
 * demo walkthrough (#1130, ADR-0118 amend). Member+, team-owned. Sends the complete
 * ordered list of demo-flagged outcome ids; invalidates the outcome read so the
 * demo grouping re-sorts.
 */
export function useReorderDemoList(sprintId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ outcomeIds }: { outcomeIds: string[] }) => {
      const res = await apiClient.post<{ updated: number }>(
        `/sprints/${sprintId}/demo-list/reorder/`,
        { outcome_ids: outcomeIds },
      );
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['sprint', sprintId, 'outcome'] });
    },
  });
}

/**
 * POST /api/v1/sprint-task-outcomes/{id}/set-presenter/ — set the per-story demo
 * presenter (#1130). Member+, team-owned.
 */
export function useSetPresenter(sprintId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ outcomeId, presenter }: { outcomeId: string; presenter: string }) => {
      const res = await apiClient.post<{ id: string; presenter: string }>(
        `/sprint-task-outcomes/${outcomeId}/set-presenter/`,
        { presenter },
      );
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['sprint', sprintId, 'outcome'] });
    },
  });
}

/**
 * POST /api/v1/sprint-task-outcomes/{id}/set-note/ — set the optional contributor
 * review note (#1131, ≤200 chars). Member+, team-owned.
 */
export function useSetReviewNote(sprintId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ outcomeId, note }: { outcomeId: string; note: string }) => {
      const res = await apiClient.post<{ id: string; review_note: string }>(
        `/sprint-task-outcomes/${outcomeId}/set-note/`,
        { note },
      );
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['sprint', sprintId, 'outcome'] });
    },
  });
}

/**
 * POST /api/v1/sprint-task-outcomes/{id}/flag-for-backlog/ — one-tap carry-forward
 * of a not-shipped story to the backlog (#1132). Member+, team-owned, idempotent.
 */
export function useFlagForBacklog(sprintId: string | null | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ outcomeId }: { outcomeId: string }) => {
      const res = await apiClient.post<{
        id: string;
        flagged_to_backlog: boolean;
        task_id: string | null;
      }>(`/sprint-task-outcomes/${outcomeId}/flag-for-backlog/`, {});
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['sprint', sprintId, 'outcome'] });
      // The server files the carried-forward story as a new backlog task.
      invalidateGettingStarted(qc);
    },
  });
}

// ---------------------------------------------------------------------------
// Daily standup delta — "what changed since yesterday" (#925, ADR-0121)
// ---------------------------------------------------------------------------

export interface DailyDeltaStatusChange {
  task_id: string;
  task_short_id: string;
  /** Citable `PLAT-T-10` form (#3888); render this, falling back to `task_short_id`. */
  task_qualified_id?: string;
  task_title: string;
  kind: 'status';
  from: string;
  to: string;
  actor_id: number | null;
  actor_username: string | null;
  at: string;
}

export interface DailyDeltaScopeItem {
  task_id: string | null;
  task_short_id: string;
  /** Citable `PLAT-T-10` form (#3888); render this, falling back to `task_short_id`. */
  task_qualified_id?: string;
  task_title: string;
  added_by_username: string | null;
  at: string;
  status: string;
  /** Point cost of the injected task. Null when unknown OR velocity-gated (#1127). */
  story_points: number | null;
  /** The task's epic grouping, or null when ungrouped (#1127). */
  epic: { id: string; name: string } | null;
}

/** Team-total counts — the anti-scoreboard aggregate (#1126). Viewers get only this. */
export interface DailyDeltaActorAggregate {
  moved: number;
  completed: number;
  added: number;
  blocked: number;
}

/**
 * Committed-vs-current point load for the sprint (#1127). Point figures are null
 * for a reader who cannot read the velocity signal (ADR-0104); the keys stay
 * present so the client can render the gated empty-state.
 */
export interface DailyDeltaSprintLoad {
  committed_points: number | null;
  current_points: number | null;
  delta_points: number | null;
  /** current / capacity (or commitment) as a 0–1 ratio; null when no basis. */
  pct_loaded: number | null;
}

export interface DailyDeltaBlocker {
  task_id: string;
  task_short_id: string;
  /** Citable `PLAT-T-10` form (#3888); render this, falling back to `task_short_id`. */
  task_qualified_id?: string;
  task_title: string;
  actor_username: string | null;
  at: string;
  /**
   * ADR-0124 (#1125): the structured blocker type (null when only free text was
   * recorded), the server-computed age in seconds, and the split `kind` the
   * standup renders. The free-text reason is NEVER carried in this payload — the
   * standup is a shared screen and the reason stays contributor-private.
   */
  blocker_type: string | null;
  blocked_age_seconds: number | null;
  kind: 'impediment' | 'paused';
}

/** ADR-0124 (#1125): impediment-vs-paused count headline for the blockers section. */
export interface DailyDeltaBlockerSummary {
  impediment: number;
  paused: number;
}

export interface DailyDeltaActor {
  actor_id: number | null;
  actor_username: string | null;
  moved: number;
  completed: number;
  added: number;
  blocked: number;
}

/**
 * Team standup delta (#925, ADR-0121). Server-computed from history/scope/burndown
 * — status-level only, never hours/keystroke. Team-private by membership.
 */
export interface SprintDailyDelta {
  sprint_id: string;
  since: string;
  until: string;
  task_changes: DailyDeltaStatusChange[];
  scope_added: DailyDeltaScopeItem[];
  new_blockers: DailyDeltaBlocker[];
  /** ADR-0124 (#1125): {impediment, paused} counts for the blockers headline. */
  blocker_summary: DailyDeltaBlockerSummary;
  burndown_delta: {
    prior_date: string;
    prior_remaining: number;
    current_date: string;
    current_remaining: number;
    remaining_delta: number;
    completed_delta: number;
  } | null;
  /** Empty for a Viewer-role reader (#1126); they get actor_aggregate only. */
  per_actor: DailyDeltaActor[];
  actor_aggregate: DailyDeltaActorAggregate;
  sprint_load: DailyDeltaSprintLoad;
}

/** GET /api/v1/sprints/{id}/daily-delta/?since= — the team "what changed since yesterday" read. */
export function useSprintDailyDelta(
  sprintId: string | null | undefined,
  options: { enabled?: boolean; since?: string } = {},
) {
  const { enabled = true, since } = options;
  return useQuery({
    queryKey: ['sprint', sprintId, 'daily-delta', since ?? '24h'],
    queryFn: async () => {
      const res = await apiClient.get<SprintDailyDelta>(`/sprints/${sprintId}/daily-delta/`, {
        params: since ? { since } : undefined,
      });
      return res.data;
    },
    enabled: !!sprintId && enabled,
  });
}

// ---------------------------------------------------------------------------
// Sprint-health signals (issue #988, ADR-0101 §4)
// ---------------------------------------------------------------------------

/**
 * One tripped Tier-3 sprint-health signal (ADR-0101 §4, #988). Server-owned:
 * the count, the show/hide verdict, the tone, and the user-facing `detail`
 * copy are all decided on the API so headless/MCP clients get identical
 * guidance. The web renders `detail` verbatim (web-rule 141 — never re-invent
 * WBS jargon in the browser).
 */
export interface SprintHealthSignal {
  key: string;
  count: number;
  tone: 'info' | 'warn';
  /** User-facing outcome copy, rendered verbatim — never re-synthesized. */
  detail: string;
}

export interface SprintHealth {
  /** Only *tripped* signals — a healthy project yields an empty list. */
  signals: SprintHealthSignal[];
}

/**
 * GET /api/v1/projects/{id}/sprint-health/ — read-only team+coach health
 * signals for the Sprints view (#988). Returns only tripped signals; an empty
 * list means the badge row fades away. Disabled when `projectId` is null.
 */
export function useSprintHealth(projectId: string | null | undefined) {
  return useQuery({
    queryKey: ['project', projectId, 'sprint-health'],
    queryFn: async () => {
      const res = await apiClient.get<SprintHealth>(`/projects/${projectId}/sprint-health/`);
      return res.data;
    },
    enabled: !!projectId,
  });
}

// ---------------------------------------------------------------------------
// Sprint retrospective (issue #231)
// ---------------------------------------------------------------------------

export interface SprintRetroActionItemInput {
  /**
   * Id of the persisted item this entry edits. The POST applies the list as a
   * diff (#4591): an entry with `id` updates that item in place (keeping its
   * `promoted_task_id`), one without creates a new item, and a persisted item the
   * list omits is deleted. Always echo the id back for items loaded from the server.
   */
  id?: string;
  text: string;
  assignee?: string | null;
  story_points?: number | null;
  promote?: boolean;
}

export interface SprintRetroActionItem {
  id: string;
  text: string;
  assignee: string | null;
  assignee_username: string | null;
  story_points: number | null;
  promoted_task_id: string | null;
  created_at: string;
}

export type RetroVisibility = 'team_only' | 'project' | 'org';

export interface SprintRetroPayload {
  kind: 'full';
  id: string;
  sprint: string;
  notes: string;
  team_visibility: RetroVisibility;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  action_items: SprintRetroActionItem[];
}

export interface SprintRetroSummaryPayload {
  kind: 'summary';
  id: string;
  sprint: string;
  team_visibility: RetroVisibility;
  created_at: string;
  updated_at: string;
  action_items_count: number;
  promoted_count: number;
}

export type SprintRetroResponse = SprintRetroPayload | SprintRetroSummaryPayload;

export function isFullRetro(payload: SprintRetroResponse): payload is SprintRetroPayload {
  return payload.kind === 'full';
}

/** GET /api/v1/sprints/{id}/retro/ — current retrospective (404 = not yet written). */
export function useSprintRetro(sprintId: string | null | undefined) {
  return useQuery({
    queryKey: ['sprint', sprintId, 'retro'],
    queryFn: async () => {
      try {
        const res = await apiClient.get<SprintRetroResponse>(`/sprints/${sprintId}/retro/`);
        return res.data;
      } catch (err) {
        // Translate the 404 into a sentinel `null` so consumers can branch
        // on "no retro yet" without inspecting the axios error shape.
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (status === 404) return null;
        throw err;
      }
    },
    enabled: !!sprintId,
  });
}

export interface SaveRetroPayload {
  notes: string;
  action_items: SprintRetroActionItemInput[];
  team_visibility?: RetroVisibility;
}

/** POST /api/v1/sprints/{id}/retro/ — upsert notes + apply the action item list as a diff. */
export function useSaveSprintRetro(sprintId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: SaveRetroPayload) => {
      const res = await apiClient.post<SprintRetroResponse>(`/sprints/${sprintId}/retro/`, payload);
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sprint', sprintId, 'retro'] });
    },
  });
}

/** PATCH /api/v1/sprints/{id}/retro/ — partial update (visibility toggle). */
export function useUpdateRetroVisibility(sprintId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (team_visibility: RetroVisibility) => {
      const res = await apiClient.patch<SprintRetroResponse>(`/sprints/${sprintId}/retro/`, {
        team_visibility,
      });
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sprint', sprintId, 'retro'] });
    },
  });
}

/** GET /api/v1/sprints/{id}/retrospective/prior/ — most recent prior retro. */
export function useSprintRetroPrior(sprintId: string | null | undefined) {
  return useQuery({
    queryKey: ['sprint', sprintId, 'retro', 'prior'],
    queryFn: async () => {
      try {
        const res = await apiClient.get<SprintRetroResponse>(
          `/sprints/${sprintId}/retrospective/prior/`,
        );
        return res.data;
      } catch (err) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (status === 404) return null;
        throw err;
      }
    },
    enabled: !!sprintId,
  });
}

export interface PromotedTaskPayload {
  task: {
    id: string;
    short_id: string;
    name: string;
    status: string;
    sprint: string | null;
    assignee: string | null;
  };
}

/** POST /api/v1/sprints/{sprintId}/retrospective/action-items/{itemId}/promote/ */
export function usePromoteRetroActionItem(sprintId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (itemId: string) => {
      const res = await apiClient.post<PromotedTaskPayload>(
        `/sprints/${sprintId}/retrospective/action-items/${itemId}/promote/`,
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sprint', sprintId, 'retro'] });
      void queryClient.invalidateQueries({ queryKey: ['sprint-backlog'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      invalidateGettingStarted(queryClient);
    },
  });
}

/** POST /api/v1/sprints/{sprintId}/retrospective/action-items/{itemId}/pull-to-sprint/ */
export function usePullCarryoverToSprint(sprintId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ itemId, targetSprintId }: { itemId: string; targetSprintId: string }) => {
      const res = await apiClient.post<PromotedTaskPayload>(
        `/sprints/${sprintId}/retrospective/action-items/${itemId}/pull-to-sprint/`,
        { target_sprint_id: targetSprintId },
      );
      return res.data;
    },
    // The pull answers like a task update (ADR-0101): a WARN rule rides back as
    // `warnings` on the 200, an Owner BLOCK is a 400 `guardrail_blocked`, and a phase
    // is a 400 field error on `sprint`. Same copy source as the task path (#5402).
    onError: (err) => {
      const blocked = parseGuardrailBlockedError(err);
      if (blocked) {
        toast.error(blocked.detail);
        return;
      }
      const data = (err as { response?: { data?: unknown } }).response?.data;
      const sprintErr =
        typeof data === 'object' && data !== null ? (data as { sprint?: unknown }).sprint : null;
      const first: unknown = Array.isArray(sprintErr) ? sprintErr[0] : sprintErr;
      const message =
        typeof first === 'object' && first !== null
          ? (first as { message?: unknown }).message
          : null;
      const text = typeof first === 'string' ? first : message;
      toast.error(typeof text === 'string' && text ? text : "That item couldn't be pulled in.");
    },
    onSuccess: (data) => {
      const warnings = parseGuardrailWarnings(data);
      if (warnings.length > 0) {
        toast.info(warnings.map((w) => w.detail).join(' '));
      }
      void queryClient.invalidateQueries({ queryKey: ['sprint-backlog'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
      // An unpromoted action item is promoted (a task is created) before it is pulled.
      invalidateGettingStarted(queryClient);
    },
  });
}

export interface CarryoverItem {
  action_item_id: string;
  text: string;
  from_retro_id: string;
  from_sprint_id: string;
  from_sprint_short_id: string | null;
  /** Citable `PLAT-SP-4` form (#3888). */
  from_sprint_qualified_id?: string | null;
  promoted_task_id: string | null;
  promoted_task_status: string | null;
  promoted_task_short_id: string | null;
  /** Citable `PLAT-T-10` form (#3888); null when unpromoted. */
  promoted_task_qualified_id?: string | null;
  age_days: number;
  assignee_id: number | null;
  assignee_username: string | null;
  story_points: number | null;
}

/** GET /api/v1/projects/{id}/retrospective/carryover/ */
export function useProjectRetroCarryover(projectId: string | null | undefined) {
  return useQuery({
    queryKey: ['project', projectId, 'retro', 'carryover'],
    queryFn: async () => {
      const res = await apiClient.get<{ items: CarryoverItem[] }>(
        `/projects/${projectId}/retrospective/carryover/`,
      );
      return res.data.items;
    },
    enabled: !!projectId,
  });
}

// ---------------------------------------------------------------------------
// TaskSuggestedAssignee mutations (ADR-0071 §5)
// ---------------------------------------------------------------------------

interface SuggestionMutationResponse {
  id: string;
  state: 'pending' | 'accepted' | 'declined' | 'revoked';
  accepted_at?: string | null;
  declined_at?: string | null;
  /** Accept only: false when the suggestion resolved without assigning (a phase). */
  assigned?: boolean;
  detail?: string;
}

function useSuggestionAction(action: 'accept' | 'decline' | 'revoke') {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ taskId, suggestionId }: { taskId: string; suggestionId: string }) => {
      const res = await apiClient.post<SuggestionMutationResponse>(
        `/tasks/${taskId}/suggestions/${suggestionId}/${action}/`,
      );
      return res.data;
    },
    onSuccess: () => {
      invalidateMyWork(queryClient);
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
    },
  });
}

export function useAcceptSuggestion() {
  return useSuggestionAction('accept');
}

export function useDeclineSuggestion() {
  return useSuggestionAction('decline');
}

export function useRevokeSuggestion() {
  return useSuggestionAction('revoke');
}

/** Helper exposed for tests — keeps the bucketing logic hot-swappable. */
export const __testing = {
  bucketByState(sprints: ApiSprint[]): SprintsByState {
    const sorted = [...sprints].sort((a, b) => a.start_date.localeCompare(b.start_date));
    const closed: ApiSprint[] = [];
    const planned: ApiSprint[] = [];
    let active: ApiSprint | null = null;
    for (const s of sorted) {
      if (s.state === 'ACTIVE') active = s;
      else if (s.state === 'COMPLETED' || s.state === 'CANCELLED') closed.push(s);
      else planned.push(s);
    }
    return { closed, active, planned };
  },
};

export type { SprintState };
