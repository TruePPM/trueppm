import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type {
  ScheduleCpmDerivation,
  ScheduleCpmQuantity,
  ScheduleMonteCarloDerivation,
} from '@/api/types';

/** Percentiles whose derivation the server serves from the last saved forecast. */
type ForecastQuantity = ScheduleMonteCarloDerivation['quantity'];

function isForecastDerivation(data: unknown): data is ScheduleMonteCarloDerivation {
  const d = data as Partial<ScheduleMonteCarloDerivation> | null;
  return d?.pass === 'monte_carlo' && Array.isArray(d.drivers);
}

/**
 * The server's reason behind one forecast percentile
 * (`GET /projects/{id}/schedule/derivation/?quantity=`, ADR-0218).
 *
 * It explains the last saved forecast, so a surface showing any other forecast beside
 * it must say so. A 404 means no forecast has been saved yet.
 *
 * @param projectId - Project whose forecast is explained.
 * @param quantity - The percentile to explain.
 * @param enabled - Fetch only while the explanation is on screen.
 */
export function useScheduleDerivation(
  projectId: string,
  quantity: ForecastQuantity,
  enabled: boolean,
): UseQueryResult<ScheduleMonteCarloDerivation> {
  return useQuery({
    queryKey: ['schedule-derivation', projectId, quantity],
    queryFn: async ({ signal }) => {
      const { data } = await apiClient.get<unknown>(`/projects/${projectId}/schedule/derivation/`, {
        params: { quantity },
        signal,
      });
      if (!isForecastDerivation(data)) throw new Error('Unexpected derivation response');
      return data;
    },
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

function isDateDerivation(data: unknown): data is ScheduleCpmDerivation {
  const d = data as Partial<ScheduleCpmDerivation> | null;
  return d?.pass !== undefined && Array.isArray(d.contributions);
}

/**
 * The server's reason behind one computed date or float of one task
 * (`GET /projects/{id}/schedule/derivation/?task_id=&quantity=`, ADR-0218).
 *
 * The server runs a full CPM pass per call under a shared rate limit, so nothing is
 * fetched until a quantity is chosen, nothing retries or refetches by itself, and the
 * answer is dropped as soon as it leaves the screen.
 *
 * @param projectId - Project the task belongs to.
 * @param taskId - Task whose value is explained.
 * @param quantity - The value the user asked about, or `null` before they ask.
 */
export function useDateDerivation(
  projectId: string,
  taskId: string,
  quantity: ScheduleCpmQuantity | null,
): UseQueryResult<ScheduleCpmDerivation> {
  return useQuery({
    queryKey: ['schedule-derivation', projectId, taskId, quantity],
    queryFn: async ({ signal }) => {
      const { data } = await apiClient.get<unknown>(`/projects/${projectId}/schedule/derivation/`, {
        params: { task_id: taskId, quantity },
        signal,
      });
      if (!isDateDerivation(data)) throw new Error('Unexpected derivation response');
      return data;
    },
    enabled: quantity !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}
