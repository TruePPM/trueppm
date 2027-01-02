import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { RecentTask } from '@/api/types';
import { RECENT_TASKS_KEY } from '@/features/timeentry/timeQueryKeys';

/** The last tasks the caller logged time to and still can, latest first: five by default. */
export function useRecentTasks({ limit = 5 }: { limit?: number } = {}) {
  return useQuery({
    queryKey: [...RECENT_TASKS_KEY, limit],
    queryFn: async (): Promise<RecentTask[]> => {
      const { data } = await apiClient.get<{ results?: RecentTask[] }>(
        '/me/time-entries/recent-tasks/',
        { params: { limit } },
      );
      return Array.isArray(data?.results) ? data.results : [];
    },
  });
}
