import type { ResourceKind } from '@/api/types';
import { useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import type { TaskStatus, TaskType } from '@/types';

export interface SprintBacklogAssignee {
  resource_id: string;
  resource_name: string;
  resource_kind?: ResourceKind;
  units: number;
}

export interface SprintBacklogTask {
  id: string;
  short_id: string;
  /** Citable reference, e.g. ``PLAT-T-10`` (ADR-1237). */
  qualified_id?: string;
  name: string;
  wbs_path: string | null;
  status: TaskStatus;
  /** Work-item type; an epic's points are its stories' points (see `sprintPoints`). */
  type?: TaskType;
  story_points: number | null;
  is_critical: boolean;
  assignments: SprintBacklogAssignee[];
}

/** The wire shape: `units` arrives as a decimal string. */
type ApiSprintAssignee = Omit<SprintBacklogAssignee, 'units'> & { units: string };

interface ApiSprintTask {
  id: string;
  short_id?: string;
  short_id_display?: string;
  qualified_id?: string;
  name: string;
  wbs_path: string | null;
  status: TaskStatus;
  type?: TaskType;
  story_points: number | null;
  is_critical: boolean | null;
  assignments?: ApiSprintAssignee[];
}

/**
 * GET /api/v1/tasks/?project={projectId}&sprint={sprintId} — fetch every task
 * assigned to the given sprint.
 *
 * The TaskSerializer already returns ``story_points`` and ``sprint`` (added
 * in #234) plus ``is_critical``. The hook trims that payload to the subset
 * the SprintBacklogTable consumes so the table can stay independent of the
 * heavy global ``Task`` view-model.
 */
export function useSprintBacklog(
  projectId: string | null | undefined,
  sprintId: string | null | undefined,
) {
  return useQuery({
    queryKey: ['sprint-backlog', projectId, sprintId],
    queryFn: async () => {
      const tasks = await fetchAllPages<ApiSprintTask>(
        `/tasks/?project=${projectId}&sprint=${sprintId}`,
      );
      const rows: SprintBacklogTask[] = tasks.map((t) => ({
        id: t.id,
        short_id: t.short_id_display ?? (t.short_id ? `T-${t.short_id}` : '—'),
        qualified_id: t.qualified_id,
        name: t.name,
        wbs_path: t.wbs_path,
        status: t.status,
        type: t.type,
        story_points: t.story_points,
        is_critical: t.is_critical ?? false,
        assignments: (t.assignments ?? []).map((a) => ({ ...a, units: Number(a.units) })),
      }));
      return rows;
    },
    enabled: !!projectId && !!sprintId,
  });
}
