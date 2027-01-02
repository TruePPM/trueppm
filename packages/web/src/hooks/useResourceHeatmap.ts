import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { AxiosError } from 'axios';
import type { CapacitySource } from '@/features/resource/resourceUtils';
import type { ResourceKind } from '@/api/types';

export interface HeatmapResource {
  resource_kind?: ResourceKind;
  id: string;
  name: string;
  initials: string;
  job_role: string;
  color: string;
  calendar_differs_from_project: boolean;
  /** Capacity on this project, decimal string. Optional with the three below: older servers omit them. */
  max_units?: string;
  max_units_source?: CapacitySource;
  util: number[]; // integer percent per week, same length as `weeks`
  /** Assigned task hours per week, and the capacity hours `util` divides them by. */
  util_hours?: number[];
  util_capacity_hours?: number[];
  /** The server's verdict per week: over 100%, or assigned with no capacity (`util` reads 0). */
  util_overallocated?: boolean[];
  /** Per week, whether `util` includes a full-time estimate for an open task whose assignee has no resource assignment of theirs (#4936). Optional: older servers omit it. */
  util_includes_estimate?: boolean[];
}

export interface HeatmapResponse {
  weeks: string[]; // ISO week labels e.g. "2026-W18"
  resources: HeatmapResource[];
  // The grouping the server ACTUALLY applied, which is not always the one asked
  // for: `project` is a deprecated no-op that is served as `none` (#2907). Optional
  // because a client may be talking to an older server that does not send it.
  group_by?: 'role' | 'none';
}

export type HeatmapStatus = 'idle' | 'loading' | 'success' | 'schedule-not-run' | 'error';

export interface UseResourceHeatmapResult {
  data: HeatmapResponse | undefined;
  status: HeatmapStatus;
  error: Error | null;
}

/**
 * GET /api/v1/projects/{id}/resources/heatmap/
 * Weekly utilization heatmap for the team page (issue #217, ADR-0042).
 */
export function useResourceHeatmap(
  projectId: string | undefined,
  startIsoDate: string,
  weeks: 4 | 8 | 12 | 16,
  groupBy: 'role' | 'project' | 'none',
): UseResourceHeatmapResult {
  const query = useQuery<HeatmapResponse, AxiosError>({
    queryKey: ['resources-heatmap', projectId, startIsoDate, weeks, groupBy],
    queryFn: async () => {
      const res = await apiClient.get<HeatmapResponse>(
        `/projects/${projectId}/resources/heatmap/`,
        { params: { start: startIsoDate, weeks, group_by: groupBy } },
      );
      return res.data;
    },
    enabled: !!projectId,
    retry: (failureCount, error) => {
      if (error.response?.status === 409 || error.response?.status === 403) return false;
      return failureCount < 2;
    },
  });

  if (!projectId) return { data: undefined, status: 'idle', error: null };
  if (query.isPending) return { data: undefined, status: 'loading', error: null };
  if (query.isError) {
    if (query.error.response?.status === 409)
      return { data: undefined, status: 'schedule-not-run', error: null };
    return { data: undefined, status: 'error', error: query.error };
  }
  return { data: query.data, status: 'success', error: null };
}
