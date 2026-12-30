import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { apiClient } from '@/api';
import type { BaselineComparison } from '@/api/types';

/**
 * Compare two baselines of a project, one server page (50 rows) at a time.
 *
 * Every figure the page prints comes from this response: the summary is computed
 * over all rows and repeats on each page. The key sits under `['baselines',
 * projectId]`, so a rename or delete refreshes it.
 */
export function useBaselineComparison(
  projectId: string | null | undefined,
  fromId: string | null,
  toId: string | null,
  minDays: number,
) {
  return useInfiniteQuery({
    queryKey: ['baselines', projectId, 'compare', fromId, toId, minDays],
    queryFn: async ({ pageParam }) => {
      const res = await apiClient.get<BaselineComparison>(
        `/projects/${projectId}/baselines/${fromId}/compare/${toId}/`,
        { params: { min_days: minDays, page: pageParam } },
      );
      return res.data;
    },
    initialPageParam: 1,
    getNextPageParam: (last, pages) => (last.next ? pages.length + 1 : undefined),
    // A new pair or filter keeps the old rows up until it answers, so the control
    // that changed the key never unmounts under the reader's focus.
    placeholderData: keepPreviousData,
    enabled: !!projectId && !!fromId && !!toId,
    retry: false,
  });
}
