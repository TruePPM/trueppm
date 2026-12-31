import type { ResourceKind } from '@/api/types';
import { useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import type { TaskAssignment } from '@/types';

interface ApiTaskResource {
  id: string;
  resource: string;
  resource_name: string;
  resource_kind?: ResourceKind;
  /** DRF serializes the decimal column as a string ("1.00"). */
  units: string;
}

function mapAssignment(a: ApiTaskResource): TaskAssignment {
  return {
    id: a.id,
    resourceId: a.resource,
    resourceName: a.resource_name,
    resourceKind: a.resource_kind,
    units: Number(a.units),
  };
}

/** GET /api/v1/task-resources/?task={id} — fetch resource assignments for a single task. */
export function useTaskAssignments(taskId: string) {
  return useQuery({
    queryKey: ['task-assignments', taskId],
    queryFn: async () => {
      const rows = await fetchAllPages<ApiTaskResource>('/task-resources/', { task: taskId });
      return rows.map(mapAssignment);
    },
    enabled: !!taskId,
    staleTime: 0,
  });
}
