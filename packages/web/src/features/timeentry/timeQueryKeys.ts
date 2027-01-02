/**
 * The query keys time is read under, and the one place that refetches all of them after
 * a write (ADR-1810 §1): the My Work total, the timesheet and every form's totals.
 */
import type { QueryClient } from '@tanstack/react-query';
import { MY_WORK_KEY } from '@/hooks/myWorkQueryKeys';
import { invalidateCost } from '@/lib/invalidateCost';

/** Everything the timesheet reads: each week, and the assigned tasks that get a row. */
export const TIMESHEET_KEY = ['timesheet'] as const;

/** Query key for a week's timesheet, keyed by its Monday ISO date. */
export const weekTimesheetKey = (mondayIso: string) => ['timesheet', 'week', mondayIso] as const;

/** The task picker's recent tasks. Under the timesheet key, so a new entry refreshes them. */
export const RECENT_TASKS_KEY = [...TIMESHEET_KEY, 'recent-tasks'] as const;

/** Refetch everything that shows logged time. */
export function invalidateTime(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: TIMESHEET_KEY });
  void queryClient.invalidateQueries({ queryKey: MY_WORK_KEY });
  // Actual cost is computed from time entries, so an open cost summary is stale.
  invalidateCost(queryClient);
}
