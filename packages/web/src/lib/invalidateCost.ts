import type { QueryClient } from '@tanstack/react-query';

/**
 * Refetch every cost figure a write can move. Program cost KPIs derive from project
 * cost, so `program-rollup` is always refetched with `project-cost`; going through
 * here keeps a write site from refreshing one and leaving the other stale. Omit
 * `projectId` when the write does not know which project it touched.
 */
export function invalidateCost(queryClient: QueryClient, projectId?: string | null): void {
  void queryClient.invalidateQueries({
    queryKey: projectId === undefined ? ['project-cost'] : ['project-cost', projectId],
  });
  void queryClient.invalidateQueries({ queryKey: ['program-rollup'] });
}
