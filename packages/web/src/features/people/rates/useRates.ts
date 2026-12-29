import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';
import { invalidateCost } from '../../../lib/invalidateCost';

/** The part of a catalog resource the Rates tab reads. */
export interface RateRow {
  id: string;
  name: string;
  job_role: string;
  is_deleted?: boolean;
  /** Decimal string, or null when unrated. Omitted for a caller who may not see rates. */
  cost_rate?: string | null;
}

/** `GET /resources/rate-coverage/` */
export interface RateCoverage {
  currency: string;
  as_of: string;
  resource_count: number;
  missing_rate_count: number;
  logged_hours: string;
  priced_hours: string;
  unpriced_hours: string;
  definitions: Record<string, string>;
}

/** `POST /resources/{id}/rate/`: the same shape for a preview and a save. */
export interface RateChange {
  resource_id: string;
  currency: string;
  cost_rate_before: string | null;
  cost_rate_after: string | null;
  dry_run: boolean;
  as_of: string;
  total_hours: string;
  total_delta: string;
  missing_rate_count_after: number;
}

/** `GET /grants/rate-editor/` row. */
export interface RateEditorGrantRow {
  id: string;
  user: number;
  username: string;
  user_name: string;
  scope_all: boolean;
  granted_by: number | null;
  granted_by_name: string | null;
  granted_at: string;
}

const ROWS = 'resource-rates';
const COVERAGE = 'rate-coverage';
const GRANTS = 'rate-editor-grants';

/**
 * Every catalog resource with its rate. `includeDeactivated` works for workspace admins only.
 * Also the source of job role suggestions, which is why `enabled` exists.
 */
export function useRateRows(includeDeactivated: boolean, enabled = true) {
  return useQuery({
    enabled,
    queryKey: [ROWS, { includeDeactivated }],
    queryFn: () =>
      fetchAllPages<RateRow>('/resources/', {
        page_size: 200,
        // A non-human resource is not costed, so it has no row to rate.
        resource_kind: 'person',
        ...(includeDeactivated ? { include_deleted: 'true' } : {}),
      }),
  });
}

/** Priced against logged hours across the workspace, and its currency. */
export function useRateCoverage() {
  return useQuery({
    queryKey: [COVERAGE],
    queryFn: async () => (await apiClient.get<RateCoverage>('/resources/rate-coverage/')).data,
  });
}

function postRate(id: string, costRate: string | null, dryRun: boolean) {
  return apiClient
    .post<RateChange>(`/resources/${id}/rate/`, { cost_rate: costRate, dry_run: dryRun })
    .then((r) => r.data);
}

/**
 * What saving `costRate` would do, from the endpoint that saves it (`dry_run: true`).
 *
 * A query, not a mutation, because a dry run writes nothing: a superseded answer is
 * dropped by its key, so the consequence shown always belongs to the amount typed.
 * Never cached past use, since time logged a minute ago changes it.
 */
export function useRatePreview(id: string, costRate: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['rate-preview', id, costRate],
    queryFn: () => postRate(id, costRate, true),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** Save a rate. Every cost figure is recomputed on read, so cost queries are refetched. */
export function useSaveRate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, costRate }: { id: string; costRate: string | null }) =>
      postRate(id, costRate, false),
    onSuccess: () => {
      // The Directory record shows the rate too (#5590).
      for (const key of [ROWS, COVERAGE, 'org-resources', 'org-resource']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
      invalidateCost(queryClient);
    },
  });
}

/** Rate editor grants. Workspace admins only. */
export function useRateEditorGrants(enabled: boolean) {
  return useQuery({
    queryKey: [GRANTS],
    queryFn: () => fetchAllPages<RateEditorGrantRow>('/grants/rate-editor/'),
    enabled,
  });
}

export function useGrantRateEditor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (userId: number) => {
      await apiClient.post('/grants/rate-editor/', { user: userId });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [GRANTS] }),
  });
}

export function useRevokeRateEditor() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (grantId: string) => {
      await apiClient.delete(`/grants/rate-editor/${grantId}/`);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [GRANTS] }),
  });
}
