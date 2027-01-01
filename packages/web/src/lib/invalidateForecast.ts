import type { QueryClient } from '@tanstack/react-query';
import { invalidateCost } from './invalidateCost';

/**
 * Refetch everything a finished simulation of `projectId` changes, whoever started it:
 * the run made here (`useRunMonteCarlo`) or one reported over the socket.
 */
export function invalidateForecast(queryClient: QueryClient, projectId?: string | null): void {
  void queryClient.invalidateQueries({ queryKey: ['monte-carlo-latest', projectId] });
  void queryClient.invalidateQueries({ queryKey: ['monte-carlo-history', projectId] });
  // The band reads this run's P80. Left alone, the badge keeps saying there is no
  // forecast until some other write happens to refresh it.
  void queryClient.invalidateQueries({ queryKey: ['shellStats', projectId] });
  void queryClient.invalidateQueries({ queryKey: ['projectsHealthSummary'] });
  // The same run prices the P50 and P80 cost, which the Overview shows beside the P80
  // date. Refreshing only the date would pair it with the previous run's cost.
  invalidateCost(queryClient, projectId);
}
