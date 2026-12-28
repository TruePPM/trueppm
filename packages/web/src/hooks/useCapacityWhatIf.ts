import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { CapacityWhatIfResponse } from '@/api/types';

/**
 * The query parameters of `GET /me/capacity-what-if/`, which are also the page's own
 * URL parameters: the address is the only place the inputs are kept.
 */
export const WHAT_IF_PARAMS = [
  'role',
  'start',
  'ramp_weeks',
  'ramp_from',
  'capacity',
  'projects',
] as const;
export type WhatIfParam = (typeof WHAT_IF_PARAMS)[number];
export type WhatIfQuery = Partial<Record<WhatIfParam, string>>;

/**
 * GET /api/v1/me/capacity-what-if/ — 13 weeks of load before and after one modeled hire.
 * The server models it and stores nothing. The last answer stays on screen while the
 * next one loads, so stepping an input does not blank the grids.
 */
export function useCapacityWhatIf(query: WhatIfQuery) {
  return useQuery({
    queryKey: ['capacity-what-if', query],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<CapacityWhatIfResponse>('/me/capacity-what-if/', {
        params: query,
        signal,
      });
      return res.data;
    },
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}
