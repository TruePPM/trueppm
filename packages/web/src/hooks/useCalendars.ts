/**
 * Hook for the org-level working-calendar list (#968).
 *
 * Calendars are shared org resources (not project-scoped) — GET /api/v1/calendars/
 * returns every calendar any authenticated user may pick from. Used by the Project
 * General "Working calendar" override picker to offer a project-specific calendar
 * in place of the inherited workspace default.
 */

import { useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';

export interface WorkingCalendar {
  id: string;
  name: string;
  /** Single integer bitmask (Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32, Sun=64) —
   *  the wire shape `describeWorkingDays` expects, not a per-day array. */
  working_days: number;
  hours_per_day: number;
  /** Holidays and shutdowns; empty when there are none. */
  exceptions?: unknown[];
}

/** Every day of the week in the `working_days` bitmask. */
const EVERY_WEEKDAY = 127;

/** Whether this is the calendar the server's `always_on` preset would hand back. */
export function isAlwaysOnCalendar(c: WorkingCalendar): boolean {
  return (
    c.name === 'Always on' &&
    c.working_days === EVERY_WEEKDAY &&
    c.hours_per_day === 8 &&
    c.exceptions?.length === 0
  );
}

/** GET /api/v1/calendars/ — org-level working calendars available for override. */
export function useCalendars() {
  const query = useQuery({
    queryKey: ['calendars'],
    queryFn: async () => {
      return fetchAllPages<WorkingCalendar>('/calendars/');
    },
    // Calendars change rarely; a 5-min cache keeps the picker snappy and mirrors
    // the other settings roster hooks (useProjectMembers).
    staleTime: 5 * 60 * 1000,
  });

  return {
    calendars: query.data ?? [],
    isLoading: query.isLoading,
    error: query.error,
  };
}
