import { useQuery, queryOptions } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { PeopleLoadResponse, PeopleLoadWeek } from '@/api/types';

/** Default range of the load heat map, in weeks. Matches the server default. */
export const PEOPLE_LOAD_WEEKS = 8;

/**
 * The read behind {@link usePeopleLoad}.
 * Shared by the page's hook and the intent prefetch so the key and params cannot
 * drift apart: a prefetch under another key adds a request and saves nothing.
 */
export function peopleLoadQueryOptions(weeks: number = PEOPLE_LOAD_WEEKS, programId?: string) {
  return queryOptions({
    queryKey: programId ? ['people-load', weeks, programId] : ['people-load', weeks],
    queryFn: async () => {
      const res = await apiClient.get<PeopleLoadResponse>('/me/people-load/', {
        params: programId ? { weeks, program: programId } : { weeks },
      });
      return res.data;
    },
    staleTime: 60_000,
  });
}

/**
 * GET /api/v1/me/people-load/ — each person's weekly load across the viewer's
 * projects (#4777). The People destination and the Resource Manager home share
 * this one query key, so the two surfaces read one payload and cannot disagree.
 * `programId` narrows the server's scope to one program (`?program=`, #4799); it is
 * part of the key only when set, so the unscoped key is unchanged.
 */
export function usePeopleLoad(weeks: number = PEOPLE_LOAD_WEEKS, programId?: string) {
  return useQuery(peopleLoadQueryOptions(weeks, programId));
}

/**
 * GET /api/v1/me/people-load/{resource_id}/ — the projects and tasks behind one cell of
 * {@link usePeopleLoad}. `programId` must be the one the grid was read with
 * (`scope.program_id`), or the list explains another number.
 */
export function usePeopleLoadWeek(resourceId: string, weekStart: string, programId: string | null) {
  return useQuery({
    queryKey: ['people-load', 'week', resourceId, weekStart, programId],
    queryFn: async () => {
      const res = await apiClient.get<PeopleLoadWeek>(`/me/people-load/${resourceId}/`, {
        params: programId
          ? { week_start: weekStart, program: programId }
          : { week_start: weekStart },
      });
      return res.data;
    },
    staleTime: 60_000,
  });
}
