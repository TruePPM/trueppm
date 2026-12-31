/**
 * useCalendarTasks — fetch tasks for a date window from the API.
 *
 * Uses start__gte / finish__lte filters added in issue #40 to return only
 * tasks that overlap the requested calendar window.  Mirrors the Task shape
 * used by useScheduleTasks so CalendarView and ResourceView share one type.
 */

import type { ResourceKind } from '@/api/types';
import { useQuery } from '@tanstack/react-query';
import { useProjectId } from '@/hooks/useProjectId';
import { fetchAllPages } from '@/api/pagination';
import type { Task, TaskAssignee, TaskStatus } from '@/types';

interface ApiTask {
  id: string;
  wbs_path: string | null;
  name: string;
  early_start: string | null;
  /** The task span start (ADR-0752): earlier than early_start for an in-progress task. */
  scheduled_start?: string | null;
  early_finish: string | null;
  planned_start: string | null;
  duration: number;
  percent_complete: number;
  // Null for a task outside the committed set (ADR-1152): no CPM output exists for it.
  is_critical: boolean | null;
  status: TaskStatus;
  status_source?: 'derived' | 'none' | 'committed';
  status_rollup_count?: number;
  is_milestone: boolean;
  is_summary: boolean;
  parent_id: string | null;
  actual_start: string | null;
  actual_finish: string | null;
  notes?: string;
  assignments?: Array<{
    resource_id: string;
    resource_name: string;
    resource_kind?: ResourceKind;
    /** A decimal string on the wire; {@link mapTask} reads it as a number. */
    units: string;
  }>;
}

function mapTask(t: ApiTask): Task {
  // Render the task SPAN (scheduled_start), not early_start: for an in-progress task
  // early_start is the remaining-work window and narrows as percent_complete rises
  // (ADR-0752). For not-started/complete tasks the two are identical.
  // The windowed fetch filters on the span start (scheduled_start, falling back to
  // early_start) and early_finish server-side, so a task with
  // null CPM dates (e.g. backlog items outside the committed schedule) is never returned
  // and the planned_start fallback is only reachable on an unwindowed request.
  const start = t.scheduled_start ?? t.early_start ?? t.planned_start ?? '';
  const assignees: TaskAssignee[] = (t.assignments ?? []).map((a) => ({
    resourceId: a.resource_id,
    name: a.resource_name,
    kind: a.resource_kind,
    units: Number(a.units),
  }));
  return {
    id: t.id,
    wbs: t.wbs_path ?? '',
    name: t.name,
    start,
    finish: t.early_finish ?? start,
    duration: t.duration,
    progress: t.percent_complete,
    parentId: t.parent_id,
    isCritical: t.is_critical ?? false,
    isComplete: t.status === 'COMPLETE',
    isSummary: t.is_summary,
    isMilestone: t.is_milestone,
    status: t.status,
    statusSource: t.status_source,
    statusRollupCount: t.status_rollup_count,
    assignees,
    notes: t.notes ?? '',
  };
}

interface UseCalendarTasksOptions {
  /** ISO date (inclusive) — keeps tasks whose finish is on or after it (overlap, not containment). */
  startGte?: string;
  /** ISO date (inclusive) — keeps tasks whose start is on or before it (overlap, not containment). */
  finishLte?: string;
}

interface UseCalendarTasksReturn {
  tasks: Task[];
  isLoading: boolean;
  error: Error | null;
  /** Re-run just the calendar-tasks query (for the QueryErrorState Retry). */
  refetch: () => void;
}

export function useCalendarTasks(options: UseCalendarTasksOptions = {}): UseCalendarTasksReturn {
  const projectId = useProjectId();
  const { startGte, finishLte } = options;

  const query = useQuery({
    queryKey: ['calendarTasks', projectId, startGte, finishLte],
    enabled: !!projectId,
    queryFn: async () => {
      const params: Record<string, string> = {};
      if (projectId) params['project'] = projectId;
      if (startGte) params['start__gte'] = startGte;
      if (finishLte) params['finish__lte'] = finishLte;

      // Fetch all pages via the shared helper. DRF emits an ABSOLUTE `next`
      // whose path already begins with `/api/v1`, and apiClient's baseURL is
      // `/api/v1` — so handing axios `pathname + search` produced
      // `/api/v1/api/v1/tasks/?page=2` and 404'd page 2 for every project whose
      // window spans more than one page (#3467). `fetchAllPages` strips the
      // prefix; the window params keep the page count small, so callers must pass them.
      const allTasks = await fetchAllPages<ApiTask>('/tasks/', params);

      return allTasks.map(mapTask);
    },
  });

  return {
    tasks: query.data ?? [],
    isLoading: query.isLoading,
    error: query.error,
    refetch: () => {
      void query.refetch();
    },
  };
}
