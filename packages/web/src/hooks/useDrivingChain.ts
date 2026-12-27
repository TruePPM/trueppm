import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { ScheduleDrivingChain } from '@/api/types';
import { refusedPollInterval, useWsConnectionStore } from '@/stores/wsConnectionStore';
import { isDrivingChain } from '@/features/schedule/whyCritical/whyCriticalModel';

/** TanStack Query key for one task's driving chain (#4892). */
export function drivingChainKey(projectId: string, taskId: string) {
  return ['schedule', 'driving-chain', projectId, taskId] as const;
}

/**
 * Fetch the server's bounded driving chain for one task
 * (`GET /projects/{id}/schedule/driving-chain/?task_id=`, ADR-1381).
 *
 * The read is compute-heavy and throttled, so it never refetches on its own:
 * `staleTime: Infinity`, no interval, no window-focus refetch and no automatic
 * retry (a 429 shows a countdown and waits for the user). Only a schedule
 * recompute (the caller runs `useAfterRecalculation`; the socket marks unshown
 * chains stale) or an explicit Refresh fetches again. The exception is a
 * caller whose role gets no live socket (a Viewer): nothing tells them of a recompute,
 * so they poll at the relaxed read-only interval, unless the last read failed. Opening
 * another task changes the key, and TanStack aborts the previous request
 * through `signal`.
 *
 * @param projectId - Project the task belongs to.
 * @param taskId - The task to explain.
 * @param enabled - Mount-time gate; the section fetches only while it renders.
 */
export function useDrivingChain(
  projectId: string,
  taskId: string,
  enabled: boolean,
): UseQueryResult<ScheduleDrivingChain> {
  const pollInterval = useWsConnectionStore((s) => refusedPollInterval(s.state));
  return useQuery({
    queryKey: drivingChainKey(projectId, taskId),
    queryFn: async ({ signal }) => {
      const { data } = await apiClient.get<unknown>(
        `/projects/${projectId}/schedule/driving-chain/`,
        { params: { task_id: taskId }, signal },
      );
      // A response of another shape (a proxy page, a catch-all mock) is an
      // error state, never a crash inside the drawer.
      if (!isDrivingChain(data)) throw new Error('Unexpected driving-chain response');
      return data;
    },
    enabled,
    staleTime: pollInterval || Infinity,
    refetchInterval: (query) => (query.state.error ? false : pollInterval),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}
