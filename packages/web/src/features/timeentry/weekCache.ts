/**
 * Optimistic writes to the cached timesheet weeks.
 *
 * Each undoes itself by entry id, never by restoring a whole earlier week: two writes can
 * be in flight at once, and one failing must not take the other's hours with it.
 */
import type { QueryClient } from '@tanstack/react-query';
import { weekTimesheetKey } from './timeQueryKeys';
import {
  computeTotals,
  localTodayIso,
  type WeeklyEntry,
  type WeeklyResponse,
} from '@/features/timesheet/weekModel';

/** Rewrite a cached week's entries and recompute its totals. No-op when not loaded. */
export function writeWeek(
  queryClient: QueryClient,
  mondayIso: string,
  mutate: (results: WeeklyEntry[]) => WeeklyEntry[],
): void {
  queryClient.setQueryData<WeeklyResponse>(weekTimesheetKey(mondayIso), (week) => {
    if (!week) return week;
    const results = mutate(week.results);
    return { ...week, results, totals: computeTotals(results, localTodayIso()) };
  });
}

/** One entry as the cached week holds it now. */
export function cachedEntry(
  queryClient: QueryClient,
  mondayIso: string,
  entryId: string,
): WeeklyEntry | undefined {
  return queryClient
    .getQueryData<WeeklyResponse>(weekTimesheetKey(mondayIso))
    ?.results.find((e) => e.id === entryId);
}

/** Put one entry back to what it was; `before` undefined means it was not there. */
export function restoreEntry(
  queryClient: QueryClient,
  mondayIso: string,
  entryId: string,
  before: WeeklyEntry | undefined,
): void {
  writeWeek(queryClient, mondayIso, (results) => {
    if (!before) return results.filter((e) => e.id !== entryId);
    return results.some((e) => e.id === entryId)
      ? results.map((e) => (e.id === entryId ? before : e))
      : [...results, before];
  });
}
