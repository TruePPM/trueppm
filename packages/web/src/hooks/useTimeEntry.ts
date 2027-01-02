/**
 * Time-entry delete + rollup hooks for the My Work contributor surface (#1234, ADR-0185 §4).
 * Creating an entry is `useCreateTimeEntry`, for every surface.
 *
 * Reads reuse the weekly rollup `GET /me/time-entries/?start=&end=` via `useWeekTimesheet`
 * (one shared query — React Query dedupes the many row subscribers to a single request),
 * so a logged-today chip and the header "N logged today · HH:MM this week" both read the
 * server's authoritative fold without a second endpoint.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ExternalTimeSummary } from '@/api/types';
import { toast } from '@/components/Toast';
import { localTodayIso, mondayOf, type WeeklyEntry } from '@/features/timesheet/weekModel';
import { invalidateTime, weekTimesheetKey } from '@/features/timeentry/timeQueryKeys';
import { cachedEntry, restoreEntry, writeWeek } from '@/features/timeentry/weekCache';
import { useOutboxStore, entryIdFromPlaceholder } from '@/lib/pwa/outbox';
import { deleteTime } from '@/lib/pwa/offlineWrites';
import { useWeekTimesheet } from './useWeekTimesheet';

/**
 * Browser-local today as an ISO `YYYY-MM-DD` (the grid's optimistic-total boundary and the
 * quick-log default date). Delegates to the shared {@link localTodayIso} so every time-entry
 * surface agrees on "today"; must be local, not UTC, or a west-of-UTC evening log defaults to
 * a future date the server rejects with 400 (#1926).
 */
export function todayIso(): string {
  return localTodayIso();
}

/** Preset chip → minutes mapping (design: 15m / 30m / 1h / 2h / 4h). */
export const TIME_PRESETS: { label: string; minutes: number }[] = [
  { label: '15m', minutes: 15 },
  { label: '30m', minutes: 30 },
  { label: '1h', minutes: 60 },
  { label: '2h', minutes: 120 },
  { label: '4h', minutes: 240 },
];

export interface DeleteTimeEntryVars {
  /** The entry's id, or the placeholder id a queued entry was returned under. */
  entryId: string;
  /** Entry's date — locates the week cache to update optimistically. */
  entryDate: string;
}

interface DeleteCtx {
  mondayIso: string;
  before: WeeklyEntry | undefined;
}

/** What the queue says about an entry no loaded week holds, so a queued delete can be named. */
function queuedTarget(entryId: string) {
  const row = useOutboxStore
    .getState()
    .entries.find((e) => e.kind === 'log_time' && e.payload.entryId === entryId);
  return row?.kind === 'log_time' ? row.payload : undefined;
}

/**
 * Delete a time entry (the undo affordance and author-only removal). Author-only is
 * enforced server-side (the `/me/time-entries/` queryset is scoped to the caller — a
 * foreign id 404s). Optimistic removal from the week cache with rollback. One that is
 * still queued is dropped on the device, or deleted after it lands if it was already sent.
 */
export function useDeleteTimeEntry() {
  const queryClient = useQueryClient();

  return useMutation<void, unknown, DeleteTimeEntryVars, DeleteCtx>({
    // Offline, the default would pause this in memory, where a reload loses it; the
    // delete goes to the persistent outbox instead (rule 482).
    networkMode: 'always',
    mutationFn: async ({ entryId, entryDate }) => {
      const id = entryIdFromPlaceholder(entryId);
      const queued = queuedTarget(id);
      const { missing } = await deleteTime(queryClient, {
        entryId: id,
        taskId: queued?.taskId ?? '',
        taskName: queued?.taskName ?? '',
        category: queued?.category,
        minutes: queued?.minutes ?? 0,
        entryDate,
      });
      // The entry was already gone, so retrying could never succeed. It is removed,
      // which is what the user asked for.
      if (missing) toast.info('Time entry removed.');
    },
    onMutate: async ({ entryId, entryDate }) => {
      const id = entryIdFromPlaceholder(entryId);
      const mondayIso = mondayOf(entryDate);
      await queryClient.cancelQueries({ queryKey: weekTimesheetKey(mondayIso) });
      const before = cachedEntry(queryClient, mondayIso, id);
      writeWeek(queryClient, mondayIso, (results) => results.filter((e) => e.id !== id));
      return { mondayIso, before };
    },
    onError: (_err, { entryId }, ctx) => {
      if (ctx?.before) {
        restoreEntry(queryClient, ctx.mondayIso, entryIdFromPlaceholder(entryId), ctx.before);
      }
      // Every caller is an Undo button: without a message the entry reappears and
      // the user cannot tell why.
      toast.error('Could not remove the entry. Please try again.');
    },
    onSettled: () => invalidateTime(queryClient),
  });
}

export interface TimeRollup {
  /** Minutes logged across all tasks today. */
  todayMinutes: number;
  /** Minutes logged this ISO week. */
  weekMinutes: number;
  /** Minutes this user logged on one task today (drives the per-row chip). */
  loggedTodayForTask: (taskId: string) => number;
  /** Time read from Jira, which the totals include; null when it was never turned on. */
  external: ExternalTimeSummary | null;
}

/**
 * The current week's logged-time rollup for the My Work header and per-row chips.
 *
 * Reads the shared `useWeekTimesheet` query for the current ISO week; `by_cell` (keyed
 * `"<taskId>|<iso>"`) gives per-row "logged today" with no extra request. Returns zeros
 * until the read resolves, so callers render an honest empty state rather than a spinner.
 */
export function useTimeRollup(): TimeRollup {
  const monday = mondayOf(todayIso());
  // Time that was refused or not sent is not logged, so it is not in these totals.
  const { data } = useWeekTimesheet(monday, { unsent: false });
  const totals = data?.totals;
  const today = todayIso();
  return {
    todayMinutes: totals?.today_minutes ?? 0,
    weekMinutes: totals?.week_minutes ?? 0,
    loggedTodayForTask: (taskId: string) => totals?.by_cell[`${taskId}|${today}`] ?? 0,
    external: data?.external ?? null,
  };
}
