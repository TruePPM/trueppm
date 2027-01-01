import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { refetchAfterRefusal } from '@/lib/optimisticWrites';
import { apiClient } from '@/api';
import { invalidateCommitmentHealth } from '@/lib/gettingStartedCache';

/** One structural act, or batched group of acts, on a committed plan (ADR-1477). */
export interface ApiChangesetEntry {
  id: string;
  kind: 'add' | 'move' | 'delete';
  surface: string;
  author: number | null;
  author_name: string | null;
  task_ids: string[];
  task_names: string[];
  reason: string | null;
  reason_state: 'unreasoned' | 'reasoned';
  reason_by_name: string | null;
  finish_before: string | null;
  finish_after: string | null;
  opened_at: string;
  last_act_at: string;
  closed_at: string | null;
  resolved_decision: string | null;
}

/** `GET /projects/{id}/changeset/`. Entries arrive unreasoned first. */
export interface ApiChangeset {
  project_id: string;
  open_count: number;
  unreasoned_count: number;
  reasoned_count: number;
  active_baseline: string | null;
  active_baseline_name: string | null;
  finish_baseline: string | null;
  finish_current: string | null;
  net_delta_days: number | null;
  /** Working-day bitmask and hours frozen with the active baseline; null if not captured. */
  active_baseline_working_days?: number | null;
  active_baseline_hours_per_day?: number | null;
  last_kept_at: string | null;
  entries_since_kept: number;
  entries: ApiChangesetEntry[];
  /** When the read was computed: the phone card's as-of stamp (Pass 5 4A-a). */
  _provenance?: { computed_at?: string };
}

export type RebaselineReasonCode =
  | 'approved_scope_change'
  | 'sponsor_moved_commitment'
  | 'external_delay'
  | 'estimate_correction'
  | 'team_change'
  | 'calendar_change';

export interface BaselineDecisionBody {
  kind: 'taken' | 'kept';
  expected_open_count: number;
  reason_code?: RebaselineReasonCode;
  reason?: string;
  note?: string;
  /** Also write the project's commitment date. Off unless the user ticks it. */
  commitment_moved?: boolean;
  /** An optional program decision this re-baseline follows from. */
  decision?: string;
}

/** Where the commitment health is measured against comes from (ADR-1464 §1). */
export type ApiCommitmentSource = 'baseline' | 'project_target' | 'program_target' | 'none';

/** `GET /projects/{id}/baseline-decisions/preview/`: what a `taken` would do. */
export interface ApiBaselineDecisionPreview {
  finish_from: string | null;
  finish_to: string | null;
  /** Calendar days between the two finishes shown. */
  delta_days: number | null;
  milestones_moved: { id: string; name: string; from: string | null; to: string | null }[];
  tasks_with_new_dates: { count: number; of: number };
  commitment_moves: boolean;
  commitment_date_from: string | null;
  commitment_date_to: string | null;
  measured_against: {
    date_from: string | null;
    source_from: ApiCommitmentSource;
    date_to: string | null;
    source_to: ApiCommitmentSource;
  };
}

/** One append-only trail row, `GET /projects/{id}/baseline-decisions/`. */
export interface ApiBaselineDecision {
  id: string;
  kind: 'taken' | 'kept';
  from_baseline: string | null;
  from_baseline_name: string | null;
  from_baseline_finish: string | null;
  to_baseline: string | null;
  to_baseline_name: string | null;
  reason_code: RebaselineReasonCode | '';
  reason: string;
  note: string;
  commitment_moved: boolean;
  decision: string | null;
  /** Null when nothing is linked, or the reader may not see the decision. */
  decision_title: string | null;
  entry_ids: string[];
  finish_at_decision: string | null;
  actor_id: number | null;
  actor_name: string | null;
  created_at: string;
}

/** The change-control trail, newest first. */
export function useBaselineDecisions(projectId: string | null | undefined) {
  return useQuery<ApiBaselineDecision[]>({
    queryKey: ['baselineDecisions', projectId],
    queryFn: async () => {
      const res = await apiClient.get<ApiBaselineDecision[]>(
        `/projects/${projectId}/baseline-decisions/`,
      );
      return res.data;
    },
    enabled: !!projectId,
  });
}

/**
 * What taking a new baseline would do, from the same server code the decision runs.
 * Keyed under `['changeset', projectId]` so whatever refetches the changeset refetches
 * this too. The previous answer stays up while the tick's own answer loads.
 */
export function useBaselineDecisionPreview(
  projectId: string | null | undefined,
  commitmentMoved: boolean,
) {
  return useQuery<ApiBaselineDecisionPreview>({
    queryKey: ['changeset', projectId, 'preview', commitmentMoved],
    queryFn: async () => {
      const res = await apiClient.get<ApiBaselineDecisionPreview>(
        `/projects/${projectId}/baseline-decisions/preview/`,
        { params: commitmentMoved ? { commitment_moved: true } : {} },
      );
      return res.data;
    },
    enabled: !!projectId,
    placeholderData: keepPreviousData,
  });
}

/**
 * The open changeset for a committed plan. Keyed `['changeset', projectId]`,
 * which the `changeset_updated` board event invalidates (useProjectWebSocket).
 */
export function useChangeset(projectId: string | null | undefined, enabled = true) {
  return useQuery<ApiChangeset>({
    queryKey: ['changeset', projectId],
    queryFn: async () => {
      const res = await apiClient.get<ApiChangeset>(`/projects/${projectId}/changeset/`);
      return res.data;
    },
    enabled: !!projectId && enabled,
  });
}

/** Answer one entry's reason. Set once: the server answers a second write with 409. */
export function useAnswerChangesetReason(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation<ApiChangesetEntry, Error, { entryId: string; reason: string }>({
    mutationFn: async ({ entryId, reason }) => {
      const res = await apiClient.patch<ApiChangesetEntry>(
        `/projects/${projectId}/changeset/entries/${entryId}/`,
        { reason },
      );
      return res.data;
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['changeset', projectId] });
    },
  });
}

/** Take a new baseline or keep this one. Both exits share one endpoint and one role floor. */
export function useBaselineDecision(projectId: string | null | undefined) {
  const queryClient = useQueryClient();
  return useMutation<unknown, Error, BaselineDecisionBody>({
    mutationFn: async (body) => {
      const res = await apiClient.post<unknown>(`/projects/${projectId}/baseline-decisions/`, body);
      return res.data;
    },
    onSettled: (_data, error) => {
      void queryClient.invalidateQueries({ queryKey: ['changeset', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['baselineDecisions', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['baselines', projectId] });
      if (error) refetchAfterRefusal(queryClient, ['tasks', projectId]);
      else void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
      // A new active baseline changes what health is measured against, the tick writes the
      // project's own date, and a linked decision now names the baseline it led to.
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      invalidateCommitmentHealth(queryClient, projectId);
      void queryClient.invalidateQueries({ queryKey: ['program-decisions'] });
    },
  });
}

/** The server's refusal code on a 409/400, when there is one. */
export function refusalCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const data = (err as { response?: { data?: unknown } }).response?.data;
  if (typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}
