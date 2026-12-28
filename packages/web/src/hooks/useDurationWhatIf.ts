import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { MonteCarloWhatIfResponse } from '@/api/types';

/** The one change the endpoint models: a shift of the task's duration, or a new one. */
export type DurationChange = { duration_delta: number } | { new_duration: number };

/** One press of the run button. A new object is a new request, even for the same change. */
export interface DurationWhatIfRun {
  id: number;
  change: DurationChange;
  /** Omitted: the server runs the most simulations the project's size admits. */
  simulations?: number;
}

function isWhatIfResponse(data: unknown): data is MonteCarloWhatIfResponse {
  const d = data as Partial<MonteCarloWhatIfResponse> | null;
  return Boolean(d?.applied && d.current && d.whatif && d.delta_vs_current);
}

/**
 * Forecast the project with one task's duration changed, without saving anything
 * (`GET /projects/{id}/monte-carlo/whatif/`, #993).
 *
 * The server runs two simulations inside the request and allows about six calls a
 * minute, so this asks only when the user runs it: no retry, no refetch on focus,
 * reconnect or mount. A new run aborts the previous one through `signal`, and no
 * answer outlives its reader (`gcTime: 0`), because it describes a plan that may
 * have moved since.
 *
 * @param projectId - Project the task belongs to.
 * @param taskId - The task whose duration changes.
 * @param run - The change to try; null asks nothing.
 */
export function useDurationWhatIf(
  projectId: string,
  taskId: string,
  run: DurationWhatIfRun | null,
): UseQueryResult<MonteCarloWhatIfResponse> {
  return useQuery({
    queryKey: ['duration-what-if', projectId, taskId, run],
    queryFn: async ({ signal }) => {
      const { data } = await apiClient.get<unknown>(`/projects/${projectId}/monte-carlo/whatif/`, {
        params: {
          task_id: taskId,
          ...run?.change,
          ...(run?.simulations ? { n_simulations: run.simulations } : {}),
        },
        signal,
      });
      if (!isWhatIfResponse(data)) throw new Error('Unexpected what-if response');
      return data;
    },
    enabled: run !== null,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
