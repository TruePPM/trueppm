import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { CriticalDownstream, CriticalDownstreamDetail } from '@/api/types';
import { useAfterRecalculation } from './useAfterRecalculation';

const ROOT = 'critical-downstream';
const STALE_MS = 60_000;

/**
 * Per open critical task, how many open critical tasks come after it (#610).
 *
 * The server refuses this to a caller whose project answers `shows_planning_detail:
 * false`, so pass that fact as `enabled`. Refetches after each recalculation, the only
 * thing that changes the answer.
 *
 * @param projectId - Project to read.
 * @param enabled - Whether the caller reads planning detail.
 */
export function useCriticalDownstream(projectId: string | null, enabled: boolean) {
  const queryClient = useQueryClient();
  useAfterRecalculation(() => {
    void queryClient.invalidateQueries({ queryKey: [ROOT, projectId] });
  });
  return useQuery({
    queryKey: [ROOT, projectId, 'counts'],
    queryFn: async ({ signal }) => {
      const { data } = await apiClient.get<CriticalDownstream>(
        `/projects/${projectId}/critical-downstream/`,
        { signal },
      );
      return data;
    },
    enabled: enabled && projectId !== null,
    staleTime: STALE_MS,
  });
}

/** The critical tasks after one task, read when its list opens. */
export function useCriticalDownstreamTasks(projectId: string, taskId: string) {
  return useQuery({
    queryKey: [ROOT, projectId, 'task', taskId],
    queryFn: async ({ signal }) => {
      const { data } = await apiClient.get<CriticalDownstreamDetail>(
        `/projects/${projectId}/critical-downstream/${taskId}/`,
        { signal },
      );
      return data;
    },
    staleTime: STALE_MS,
  });
}
