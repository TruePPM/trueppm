import { useCallback, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { fetchAllPages } from '@/api/pagination';
import { invalidateCommitmentHealth } from '@/lib/gettingStartedCache';

// ---------------------------------------------------------------------------
// API shapes (matches BaselineSerializer / BaselineDetailSerializer)
// ---------------------------------------------------------------------------

export interface ApiBaseline {
  id: string;
  project: string;
  name: string;
  created_by: number | null;
  created_at: string;
  is_active: boolean;
  has_cpm_dates: boolean;
  task_count: number;
}

export interface ApiBaselineTask {
  task_id: string;
  task_name: string;
  start: string;
  finish: string;
  duration: number;
}

export interface ApiBaselineDetail extends ApiBaseline {
  tasks: ApiBaselineTask[];
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/**
 * Read every baseline of a project. The endpoint is paged oldest first, so the
 * active one is often not on page 1 (#5585). Rejects if any page fails: a partial
 * list must never read as "no active baseline".
 */
function fetchBaselines(projectId: string | null | undefined): Promise<ApiBaseline[]> {
  return fetchAllPages<ApiBaseline>(`/projects/${projectId}/baselines/`);
}

/** List all baselines for a project. */
export function useBaselines(projectId: string | null | undefined) {
  return useQuery<ApiBaseline[], Error>({
    queryKey: ['baselines', projectId],
    queryFn: () => fetchBaselines(projectId),
    enabled: !!projectId,
  });
}

/** Retrieve a single baseline with its full task snapshot. */
export function useBaselineDetail(
  projectId: string | null | undefined,
  baselineId: string | null | undefined,
) {
  return useQuery<ApiBaselineDetail, Error>({
    queryKey: ['baselines', projectId, baselineId],
    queryFn: async () => {
      const res = await apiClient.get<ApiBaselineDetail>(
        `/projects/${projectId}/baselines/${baselineId}/`,
      );
      return res.data;
    },
    enabled: !!projectId && !!baselineId,
  });
}

/** URL search parameter naming the baseline the Schedule draws (ADR-1756 U2). */
export const DRAWN_BASELINE_PARAM = 'baseline';

export interface DrawnBaseline {
  /** The baseline being drawn: the one `?baseline=` names, else the active one. */
  baseline: ApiBaseline | null;
  /** The baseline health is measured against (ADR-1464). Drawing never changes it. */
  activeBaseline: ApiBaseline | null;
  /** True while the drawn baseline is not the active one, so it has to be named. */
  isNonActive: boolean;
  /** `task_id → {start, finish}`; null until the drawn baseline's detail is loaded. */
  dates: ReadonlyMap<string, { start: string; finish: string }> | null;
  isLoading: boolean;
  isError: boolean;
  retry: () => void;
  /** A `?baseline=` id the loaded list does not hold (deleted, or a bad link). */
  unknownId: string | null;
}

/**
 * The baseline whose ghost bars the Gantt draws (#3821, #5609).
 *
 * One resolver for the host and the canvas, so the two can never name one
 * baseline and draw another. A requested baseline that is still loading, or
 * failed to load, yields no dates: the active bars are never drawn under the
 * other baseline's name. Only an id the loaded list does not hold falls back to
 * the active baseline; the host removes the parameter and says so.
 *
 * Built once per baseline-detail change (react-query returns a stable `data`
 * reference), never per paint or per zoom. One list read (every page) plus one
 * detail read, shared with the baseline manager's cache keys.
 */
export function useDrawnBaseline(projectId: string | null | undefined): DrawnBaseline {
  const [searchParams] = usePageSearchParams();
  const requestedId = searchParams.get(DRAWN_BASELINE_PARAM);
  const list = useBaselines(projectId);
  const activeBaseline = list.data?.find((b) => b.is_active) ?? null;
  const requested = list.data?.find((b) => b.id === requestedId) ?? null;
  // With a request and no list yet, which baseline to draw is not known.
  const baseline = requestedId && !list.data ? null : (requested ?? activeBaseline);
  const detail = useBaselineDetail(projectId, baseline?.id ?? null);
  const dates = useMemo(() => buildBaselineDateMap(detail.data?.tasks), [detail.data]);
  const refetchList = list.refetch;
  const refetchDetail = detail.refetch;
  const retry = useCallback(() => {
    void refetchList();
    void refetchDetail();
  }, [refetchList, refetchDetail]);
  return {
    baseline,
    activeBaseline,
    isNonActive: baseline !== null && !baseline.is_active,
    dates,
    isLoading: detail.isLoading,
    isError: detail.isError && !detail.data,
    retry,
    unknownId: requestedId && list.data && !requested ? requestedId : null,
  };
}

/** Pure join used by {@link useDrawnBaseline}; exported for unit tests. */
export function buildBaselineDateMap(
  tasks: readonly ApiBaselineTask[] | undefined,
): ReadonlyMap<string, { start: string; finish: string }> | null {
  if (!tasks) return null;
  const map = new Map<string, { start: string; finish: string }>();
  for (const t of tasks) {
    if (t.start && t.finish) map.set(t.task_id, { start: t.start, finish: t.finish });
  }
  return map;
}

/**
 * Create a new baseline snapshot (POST — optionally pass { name }).
 *
 * Auto-activates the FIRST baseline (#2215). Server-side board-card readiness
 * (`TaskSerializer.get_readiness`) only resolves to `baselined` under the
 * project's ACTIVE baseline, but capture saves `is_active=false`, so a first
 * capture would otherwise leave every card at `estimated` until a separate
 * "Set active" step — contradicting the confirm dialog's promise that the
 * snapshot becomes the active baseline. When the project has no active baseline
 * yet, this chains the activate call and refreshes `['tasks']` so the cards flip
 * with no extra step. Capturing an ADDITIONAL baseline while one is already
 * active must NOT silently reactivate — "Set active" stays the explicit path —
 * so the activate is skipped in that case.
 */
export function useCreateBaseline(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation<ApiBaseline, Error, { name?: string } | void>({
    mutationFn: async (body) => {
      const res = await apiClient.post<ApiBaseline>(
        `/projects/${projectId}/baselines/`,
        body ?? {},
      );
      const created = res.data;
      // Decide auto-activation from the authoritative list rather than the
      // possibly-cold ['baselines'] cache (the quick-capture path in
      // ScheduleView never mounts the manager that populates it). The
      // just-created row is always inactive, so exclude it before checking.
      const list = await fetchBaselines(projectId);
      const hasActiveBaseline = list.some((b) => b.is_active && b.id !== created.id);
      if (hasActiveBaseline) return created;
      try {
        const activated = await apiClient.post<ApiBaseline>(
          `/projects/${projectId}/baselines/${created.id}/activate/`,
        );
        return activated.data;
      } catch (err) {
        // A committed plan refuses activate (ADR-1477, `use_baseline_decision`):
        // the capture still stands as a named comparison baseline.
        if (isUseBaselineDecision(err)) return created;
        throw err;
      }
    },
    onSuccess: (baseline) => {
      void queryClient.invalidateQueries({ queryKey: ['baselines', projectId] });
      // An auto-activated first baseline becomes the overlay applied to tasks,
      // so readiness/board cards must refresh, and its finish becomes the commitment.
      // A non-activating capture (an additional baseline) leaves both unchanged.
      if (baseline.is_active) {
        void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
        invalidateCommitmentHealth(queryClient, projectId);
      }
    },
  });
}

/** True when the server refused an activate because the plan is committed (ADR-1477). */
export function isUseBaselineDecision(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const response = (err as { response?: { status?: number; data?: unknown } }).response;
  const data = response?.data;
  return (
    response?.status === 409 &&
    typeof data === 'object' &&
    data !== null &&
    (data as { code?: unknown }).code === 'use_baseline_decision'
  );
}

/** Activate an existing baseline. */
export function useActivateBaseline(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation<ApiBaseline, Error, string>({
    mutationFn: async (baselineId) => {
      const res = await apiClient.post<ApiBaseline>(
        `/projects/${projectId}/baselines/${baselineId}/activate/`,
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['baselines', projectId] });
      // Active baseline changes which overlay is applied to tasks.
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
      invalidateCommitmentHealth(queryClient, projectId);
    },
  });
}

/**
 * Rename a baseline (PATCH `{ name }`, #1906). The name is the only editable
 * field; activation and the snapshot are untouched, so only the list is
 * invalidated (the detail key shares the `['baselines', projectId]` prefix).
 */
export function useRenameBaseline(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation<ApiBaseline, Error, { baselineId: string; name: string }>({
    mutationFn: async ({ baselineId, name }) => {
      const res = await apiClient.patch<ApiBaseline>(
        `/projects/${projectId}/baselines/${baselineId}/`,
        { name },
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['baselines', projectId] });
      // The name is echoed by the changeset (active_baseline_name) and the
      // per-task baseline read (baseline_name); refresh both or they show the old name.
      void queryClient.invalidateQueries({ queryKey: ['changeset', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['task-baseline', projectId] });
    },
  });
}

/** Soft-delete a baseline. */
export function useDeleteBaseline(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: async (baselineId) => {
      await apiClient.delete(`/projects/${projectId}/baselines/${baselineId}/`);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['baselines', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
      // Deleting a draft's active baseline takes its commitment away.
      invalidateCommitmentHealth(queryClient, projectId);
    },
  });
}

// ---------------------------------------------------------------------------
// Baseline variance (ADR-1485 D3) — only the rollup is read here
// ---------------------------------------------------------------------------

export interface ApiDerivationRef {
  task_id: string;
  quantity: 'early_finish';
}

export interface ApiBaselineTopSlip {
  task_id: string;
  task_qualified_id: string;
  task_name: string;
  baseline_finish: string | null;
  current_finish: string | null;
  finish_delta_working_days: number;
  cause: string | null;
  derivation_ref: ApiDerivationRef | null;
}

/** One task's movement against the baseline. Positive deltas are later. */
export interface ApiBaselineVarianceRow {
  task_id: string;
  task_qualified_id: string;
  task_name: string;
  baseline_finish: string | null;
  current_finish: string | null;
  start_delta_working_days?: number | null;
  finish_delta_working_days: number | null;
  cause: string | null;
}

/** The server's "what moved" rollup over every variance row, the same on every page. */
export interface ApiBaselineVarianceSummary {
  tasks_moved: number;
  tasks_finishing_later: number;
  tasks_finishing_earlier: number;
  finish_slip_working_days_total: number;
  top_slip: ApiBaselineTopSlip | null;
  project_finish: {
    baseline_finish: string | null;
    current_finish: string | null;
    delta_working_days: number | null;
  };
}

export interface ApiBaselineVariance {
  count: number;
  baseline_id: string;
  baseline_name: string;
  has_cpm_dates: boolean;
  min_days: number;
  added: number;
  removed: number;
  summary: ApiBaselineVarianceSummary;
  as_of: string;
  next?: string | null;
  results?: ApiBaselineVarianceRow[];
  causes_unavailable?: boolean;
}

/**
 * The variance read against one baseline, for its `summary` rollup.
 *
 * The read runs a CPM pass server-side to explain each finish (`cpm_on_read`
 * throttle), so it is not polled: a minute's staleness is fine for a summary, and
 * a failure is not retried automatically (rule 452 — the caller offers Retry).
 * Page 1 only; the summary is identical on every page.
 */
export function useBaselineVariance(
  projectId: string | null | undefined,
  baselineId: string | null | undefined,
) {
  return useQuery<ApiBaselineVariance, Error>({
    queryKey: ['baselines', projectId, baselineId, 'variance'],
    queryFn: async () => {
      const res = await apiClient.get<ApiBaselineVariance>(
        `/projects/${projectId}/baselines/${baselineId}/variance/`,
      );
      return res.data;
    },
    enabled: !!projectId && !!baselineId,
    staleTime: 60_000,
    retry: false,
  });
}
