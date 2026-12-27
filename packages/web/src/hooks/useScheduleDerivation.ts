import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { ScheduleMonteCarloDerivation } from '@/api/types';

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
