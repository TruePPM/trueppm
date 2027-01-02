/**
 * Data hooks for the weekly cross-project timesheet grid (#1435, ADR-0224).
 *
 * The grid **read** reuses the shipped `GET /me/time-entries/?start=&end=` (ADR-0185 §4):
 * the caller's entries across every accessible project plus precomputed `totals` and the
 * week's `submission` marker. Per-cell **writes** map onto the existing entry endpoints —
 * a typed cell holds 0 or 1 entry (create / PATCH / DELETE). A cell with several entries,
 * or one read from elsewhere, is not typed into and never reaches `useTimesheetCell`: it
 * opens its list of entries instead (`cellOpensList`, ADR-1810 §1). The `submit` action
 * toggles the per-user-per-week marker.
 *
 * Cell writes are optimistic against the weekly cache with rollback: `totals` are
 * recomputed locally from the mutated `results` (`computeTotals`) so the row/day/week
 * numbers move immediately, then `onSettled` invalidates to reconcile against the server's
 * authoritative fold.
 *
 * Offline (ADR-1810 §6): each week the server answers is saved on the device, and read
 * back when the server is out of reach. Hours typed without a connection go to the
 * persistent outbox and are drawn over whichever copy is showing (`applyQueuedTime`).
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { toast } from '@/components/Toast';
import { isClientRejection } from '@/lib/apiError';
import type { TimeEntryCategory } from '@/api/types';
import {
  computeTotals,
  localTodayIso,
  type WeeklyEntry,
  type WeeklyResponse,
} from '@/features/timesheet/weekModel';
import { addDaysIso } from '@/features/timesheet/weekModel';
import { applyQueuedTime, entryFromPayload } from '@/features/timesheet/queuedTime';
import { invalidateTime, weekTimesheetKey } from '@/features/timeentry/timeQueryKeys';
import { cachedEntry, restoreEntry } from '@/features/timeentry/weekCache';
import { fetchCurrentUser } from '@/hooks/useCurrentUser';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { isSameUser } from '@/lib/userId';
import { mintIdempotencyKey, useOutboxStore } from '@/lib/pwa/outbox';
import { createTime, deleteTime, editTime } from '@/lib/pwa/offlineWrites';
import {
  idbAvailable,
  isNetworkFailure,
  loadDeviceOwner,
  loadTimesheetWeek,
  pwaPurgeGeneration,
  saveTimesheetWeek,
  type SavedTimesheetWeek,
} from '@/lib/pwa/pwaStore';

export { weekTimesheetKey };

async function fetchWeek(mondayIso: string): Promise<WeeklyResponse> {
  const to = addDaysIso(mondayIso, 6);
  const { data } = await apiClient.get<WeeklyResponse>('/me/time-entries/', {
    params: { start: mondayIso, end: to },
  });
  return data;
}

/** Keep what the server answered on this device, for the person it answered. */
async function rememberWeek(
  qc: QueryClient,
  mondayIso: string,
  week: WeeklyResponse,
  generation: number,
): Promise<void> {
  if (!idbAvailable()) return;
  try {
    // A cold load asks for the week and for who is signed in at once; this joins that request.
    const user = await qc.ensureQueryData({
      queryKey: ['current-user'],
      queryFn: fetchCurrentUser,
    });
    await saveTimesheetWeek(String(user.id), mondayIso, week, generation);
  } catch {
    // Nobody confirmed: a copy with no owner is never kept.
  }
}

async function fetchAndRememberWeek(qc: QueryClient, mondayIso: string): Promise<WeeklyResponse> {
  const generation = pwaPurgeGeneration();
  const week = await fetchWeek(mondayIso);
  void rememberWeek(qc, mondayIso, week, generation);
  return week;
}

function confirmedId(qc: QueryClient): string | null {
  const user = qc.getQueryData<{ id: number | string }>(['current-user']);
  return user ? String(user.id) : null;
}

/** This device's copy of a week, read while `wanted`. `checked` once storage has answered. */
function useSavedWeek(mondayIso: string, wanted: boolean) {
  const qc = useQueryClient();
  const [read, setRead] = useState<{ monday: string; week: SavedTimesheetWeek | null } | null>(
    null,
  );
  useEffect(() => {
    if (!wanted) return undefined;
    let cancelled = false;
    void (async () => {
      const owner = confirmedId(qc) ?? (await loadDeviceOwner());
      const week = owner ? await loadTimesheetWeek(owner, mondayIso) : null;
      if (!cancelled) setRead({ monday: mondayIso, week });
    })();
    return () => {
      cancelled = true;
    };
  }, [wanted, mondayIso, qc]);

  const current = wanted && read?.monday === mondayIso ? read : null;
  const signedIn = confirmedId(qc);
  const foreign = !!signedIn && !!current?.week && !isSameUser(current.week.userId, signedIn);
  return { saved: foreign ? null : (current?.week ?? null), checked: current !== null };
}

function emptyWeek(mondayIso: string): WeeklyResponse {
  return {
    results: [],
    totals: computeTotals([], localTodayIso()),
    submission: { week_start: mondayIso, submitted: false, submitted_at: null },
  };
}

/** A week, and where it came from when the server is out of reach. */
export interface WeekTimesheet {
  data: WeeklyResponse | undefined;
  isLoading: boolean;
  isError: boolean;
  refetch: () => Promise<unknown>;
  /** Showing this device's copy: when it was saved. */
  savedAt: number | null;
  /** Out of reach with no copy here: the week holds only what is queued on this device. */
  offlineWithoutCopy: boolean;
}

/**
 * The week's entries + totals + submission marker for the week starting `mondayIso`, with
 * this device's queued time drawn in. `unsent: false` leaves out changes that were refused
 * or never sent; `queued: false` leaves out all of them, for what the server holds.
 */
export function useWeekTimesheet(
  mondayIso: string,
  { unsent = true, queued = true }: { unsent?: boolean; queued?: boolean } = {},
): WeekTimesheet {
  const qc = useQueryClient();
  const online = useOnlineStatus();
  const query = useQuery({
    queryKey: weekTimesheetKey(mondayIso),
    queryFn: () => fetchAndRememberWeek(qc, mondayIso),
    // A contributor logs from multiple surfaces (inline, timer, this grid) and devices;
    // refetch on focus reconciles entries logged elsewhere (ADR-0185 §4).
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const { data: live, error, refetch } = query;
  const unreachable = !live && (!online || isNetworkFailure(error));
  const { saved, checked } = useSavedWeek(mondayIso, unreachable);

  // TanStack assumes it started online, so after a cold offline launch the `online` event
  // is no change to it and it does not refetch.
  useEffect(() => {
    if (live) return undefined;
    const again = () => void refetch();
    window.addEventListener('online', again);
    return () => window.removeEventListener('online', again);
  }, [live, refetch]);

  const offlineWithoutCopy = unreachable && checked && !saved;
  const base = useMemo(
    () => live ?? saved?.payload ?? (offlineWithoutCopy ? emptyWeek(mondayIso) : undefined),
    [live, saved, offlineWithoutCopy, mondayIso],
  );
  const entries = useOutboxStore((s) => s.entries);
  const data = useMemo(
    () => (base && queued ? applyQueuedTime(base, entries, mondayIso, { unsent }) : base),
    [base, entries, mondayIso, queued, unsent],
  );
  return {
    data,
    isLoading: base ? false : unreachable ? !checked : query.isLoading,
    isError: !base && !unreachable && query.isError,
    refetch,
    savedAt: live ? null : (saved?.savedAt ?? null),
    offlineWithoutCopy,
  };
}

/** Denormalized task labels needed to synthesize an optimistic created entry. */
export interface CellTaskMeta {
  taskId: string;
  taskShortId: string;
  taskName: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  /** Non-project time keeps its category on a create; absent is project work. */
  category?: TimeEntryCategory;
}

export interface CellEditVars {
  meta: CellTaskMeta;
  date: string;
  /** New total minutes for the cell (0 clears it). */
  minutes: number;
  /** The existing entry id when the cell holds exactly one entry, else null. */
  entryId: string | null;
  /** That entry's minutes before this change, 0 for a new one: what a delete removed. */
  previousMinutes: number;
  /** That entry's `server_version` as shown, so a change sent late cannot undo a newer one. */
  baseVersion?: number | null;
}

/**
 * The entry id each save writes, by its variables object. An empty cell's new entry needs
 * its id in `onMutate` and again in `mutationFn`, and a second edit typed before the first
 * lands reads the same id from the cell.
 */
const cellEntryIds = new WeakMap<CellEditVars, string>();

function cellEntryId(vars: CellEditVars): string {
  if (vars.entryId !== null) return vars.entryId;
  const id = cellEntryIds.get(vars) ?? mintIdempotencyKey();
  cellEntryIds.set(vars, id);
  return id;
}

function cellPayload(vars: CellEditVars) {
  const { meta, date, minutes } = vars;
  return {
    entryId: cellEntryId(vars),
    taskId: meta.taskId,
    taskName: meta.taskName,
    category: meta.category,
    labels: {
      taskShortId: meta.taskShortId,
      projectId: meta.projectId,
      projectCode: meta.projectCode,
      projectName: meta.projectName,
    },
    minutes,
    entryDate: date,
  };
}

/** Send one cell's new value; `queued` when it waits in the outbox. */
async function saveCell(qc: QueryClient, vars: CellEditVars): Promise<{ queued: boolean }> {
  const { minutes, entryId } = vars;
  const payload = cellPayload(vars);
  if (entryId === null) {
    if (minutes === 0) return { queued: false };
    const idempotencyKey = mintIdempotencyKey();
    return createTime(qc, { ...payload, note: '', idempotencyKey });
  }
  if (minutes === 0) return deleteTime(qc, { ...payload, minutes: vars.previousMinutes });
  // Version 0 is an entry the server has not returned yet: nothing to compare with.
  const shown = vars.baseVersion ?? null;
  const baseVersion = shown === 0 ? null : shown;
  return editTime(qc, { ...payload, changes: { minutes }, baseVersion }, mintIdempotencyKey());
}

/**
 * Create / update / clear a single `(task, date)` grid cell (ADR-0224 mapping):
 *   - `entryId != null`, `minutes > 0`  → PATCH the entry's minutes
 *   - `entryId != null`, `minutes == 0` → DELETE (soft) the entry
 *   - `entryId == null`, `minutes > 0`  → POST a new entry, on the task or, for
 *     non-project time with no task, on the caller's own collection (ADR-1495 §4)
 *   - `entryId == null`, `minutes == 0` → no-op
 * Optimistic against the week cache with rollback. Offline, each goes to the persistent
 * outbox, which is what then draws it in the cell.
 */
export function useTimesheetCell(mondayIso: string) {
  const qc = useQueryClient();
  const key = weekTimesheetKey(mondayIso);

  return useMutation({
    networkMode: 'always',
    mutationFn: (vars: CellEditVars) => saveCell(qc, vars),
    onMutate: async (vars: CellEditVars) => {
      const id = cellEntryId(vars);
      await qc.cancelQueries({ queryKey: key });
      const before = cachedEntry(qc, mondayIso, id);
      qc.setQueryData<WeeklyResponse>(key, (week) => week && applyCellEdit(week, vars));
      return { before };
    },
    onSuccess: ({ queued }, vars, context) => {
      if (queued) restoreEntry(qc, mondayIso, cellEntryId(vars), context.before);
    },
    onError: (err, vars, context) => {
      if (context) restoreEntry(qc, mondayIso, cellEntryId(vars), context.before);
      // A 4xx validation rejection is shown inline on the offending cell by the
      // page (#1945); a generic "try again" toast on top would be redundant and
      // misleading — retrying the same value won't help. Only surface a toast
      // for non-validation failures (5xx, or a device that cannot store the change).
      if (!isClientRejection(err)) {
        toast.error('Could not save that time. Please try again.');
      }
    },
    // Reconcile against the server's authoritative fold (exact totals).
    onSettled: () => invalidateTime(qc),
  });
}

/**
 * Apply a cell edit to a cached weekly response (pure) so the optimistic update and its
 * unit test share one implementation. A patch updates the entry's minutes; a clear removes
 * it; a create appends the entry under the id it is sent with. `totals` are recomputed from
 * the mutated results.
 */
export function applyCellEdit(prev: WeeklyResponse, vars: CellEditVars): WeeklyResponse {
  const { minutes } = vars;
  const id = cellEntryId(vars);
  let results: WeeklyEntry[] = prev.results;
  if (minutes === 0) {
    results = results.filter((e) => e.id !== id);
  } else if (vars.entryId !== null) {
    results = results.map((e) => (e.id === id ? { ...e, minutes } : e));
  } else {
    const payload = { ...cellPayload(vars), note: '', idempotencyKey: '' };
    results = [...results, entryFromPayload(id, payload)];
  }
  return { ...prev, results, totals: computeTotals(results, localTodayIso()) };
}

/**
 * Copy for a refused submit / withdraw. An approved week (ADR-1495) answers 409 for both, and
 * no retry can succeed, so it must not be reported as a transient failure.
 */
function submitErrorMessage(error: unknown, submit: boolean): string {
  const code = axios.isAxiosError<{ code?: string }>(error)
    ? error.response?.data?.code
    : undefined;
  if (code === 'time_week_locked' || code === 'timesheet_state_conflict') {
    return submit
      ? 'This week is approved, so it cannot be submitted again.'
      : 'This week is approved. An approved week cannot be withdrawn.';
  }
  return 'Could not update the week. Please try again.';
}

/**
 * Submit ("mark done") or un-submit the week's timesheet (ADR-0224). Optimistically flips
 * the cached `submission` and reconciles on settle. Submission does not lock entries — it
 * is a signal the 0.5 approval epic (#100) reads.
 */
export function useSubmitWeek(mondayIso: string) {
  const qc = useQueryClient();
  const key = weekTimesheetKey(mondayIso);

  return useMutation({
    mutationFn: async (submit: boolean): Promise<void> => {
      const url = `/me/timesheets/${mondayIso}/submit/`;
      if (submit) {
        await apiClient.post(url);
      } else {
        await apiClient.delete(url);
      }
    },
    onMutate: async (submit: boolean) => {
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<WeeklyResponse>(key);
      if (previous) {
        qc.setQueryData<WeeklyResponse>(key, {
          ...previous,
          submission: {
            ...previous.submission,
            submitted: submit,
            submitted_at: submit ? new Date().toISOString() : null,
            status: submit ? 'submitted' : 'draft',
            return_reason: '',
          },
        });
      }
      return { previous };
    },
    onError: (err, submit, context) => {
      if (context?.previous) qc.setQueryData(key, context.previous);
      toast.error(submitErrorMessage(err, submit));
    },
    onSuccess: (_data, submit) => {
      toast.info(submit ? 'Week submitted.' : 'Week withdrawn.');
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

/**
 * Imperative read of any week (#1950, copy-last-week). Goes through the query cache so a
 * previous week the user already stepped to is not refetched, and reuses the existing
 * `GET /me/time-entries/?start=&end=` read — no dedicated endpoint.
 */
export function useFetchWeek() {
  const qc = useQueryClient();
  return (mondayIso: string) =>
    qc.fetchQuery({
      queryKey: weekTimesheetKey(mondayIso),
      queryFn: () => fetchAndRememberWeek(qc, mondayIso),
      staleTime: 30_000,
    });
}
