import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { RecentTask } from '@/api/types';
import { RECENT_TASKS_KEY } from '@/features/timeentry/timeQueryKeys';

/** The last five tasks the caller logged time to and still can, latest first. */
export function useRecentTasks() {
  return useQuery({
    queryKey: RECENT_TASKS_KEY,
    queryFn: async (): Promise<RecentTask[]> => {
      const { data } = await apiClient.get<{ results?: RecentTask[] }>(
        '/me/time-entries/recent-tasks/',
        { params: { limit: 5 } },
      );
      return Array.isArray(data?.results) ? data.results : [];
    },
  });
}
