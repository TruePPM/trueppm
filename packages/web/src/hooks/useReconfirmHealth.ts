import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';

export type ReconfirmStatus =
  | 'reconfirmed'
  | 'no_report'
  | 'forbidden'
  | 'archived'
  | 'not_found';

export interface ReconfirmResult {
  project_id: string;
  status: ReconfirmStatus;
  health_reported_at: string | null;
}

/**
 * POST /projects/reconfirm-health/ — say that these health reports still stand (ADR-1464).
 *
 * The server judges each project by itself and answers 200 with one result per id, so a
 * resolved promise does NOT mean every report was confirmed: read `status`.
 */
export function useReconfirmHealth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (projectIds: string[]) => {
      const res = await apiClient.post<{ results: ReconfirmResult[] }>(
        '/projects/reconfirm-health/',
        { project_ids: projectIds },
      );
      return res.data.results;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['shellStats'] });
      void queryClient.invalidateQueries({ queryKey: ['projectsHealthSummary'] });
      void queryClient.invalidateQueries({ queryKey: ['project'] });
    },
  });
}
