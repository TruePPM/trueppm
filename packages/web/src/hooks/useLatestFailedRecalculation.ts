import { useQuery } from '@tanstack/react-query';

import { apiClient } from '@/api/client';
import type { PaginatedResponse } from '@/api/types';

/** The slice of a `/scheduler-runs/` row the stale-schedule banner reads. */
export interface FailedRecalculationRun {
  id: string;
  status: string;
  error_detail: string;
  completed_at: string | null;
}

/**
 * The newest failed `scheduling.recalculate` run's reason, for the Schedule's
 * stale-dates banner (#4831).
 *
 * The FACT that the dates are stale is `Project.schedule_failed_at` (#5186),
 * which every role reads on the project detail. The REASON is the run's
 * `error_detail`, which the server blanks below Admin
 * (`_ErrorDetailAdminOnlyMixin`): the engine's message names tasks and their
 * values. So this hook is enabled only for an Admin+ caller while the marker is
 * set; a lower role is never sent to fetch a field it would get back empty.
 *
 * Keyed under `['project', projectId, …]` so every invalidation of the project
 * (the socket's failure and success handlers, a resync) refreshes it too.
 *
 * @param projectId The project whose runs to read.
 * @param enabled True only while the marker is set and the caller is Admin+.
 * @returns The newest failed run, or `null` when there is none.
 */
export function useLatestFailedRecalculation(
  projectId: string | null | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['project', projectId, 'latest-failed-recalculation'],
    queryFn: async (): Promise<FailedRecalculationRun | null> => {
      const res = await apiClient.get<PaginatedResponse<FailedRecalculationRun>>(
        `/projects/${projectId}/scheduler-runs/`,
        { params: { status: 'failed', ordering: '-created_at' } },
      );
      return res.data.results[0] ?? null;
    },
    enabled: !!projectId && enabled,
  });
}
