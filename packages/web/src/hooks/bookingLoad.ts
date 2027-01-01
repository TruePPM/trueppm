import type { QueryClient } from '@tanstack/react-query';

/**
 * Refetch the load figures that count bookings, after a booking or a roster row changes:
 * People load (the grid and its week panels), the hire what-if, and the project Overview's
 * over-allocated count. The first two span projects, so they are not keyed by one.
 */
export function invalidateBookingLoad(queryClient: QueryClient, projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: ['people-load'] });
  void queryClient.invalidateQueries({ queryKey: ['capacity-what-if'] });
  void queryClient.invalidateQueries({ queryKey: ['project-overview', projectId] });
}
