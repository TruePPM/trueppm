/**
 * Data hooks for the manager's timesheet approval queue (ADR-1495, #4811).
 *
 * The queue is `GET /me/reports/?week=` (the caller's direct reports and each one's review
 * state); a report's week detail is `GET /me/reports/{id}/timesheets/{week}/`, which answers
 * 404 for a draft week, so the detail is only read for a row that has been submitted. Approve
 * and return answer with the updated week, which replaces the cached detail, and the queue
 * is invalidated so the row's chip follows.
 *
 * The two CSV exports are built by the server; they are fetched through the API client as
 * blobs because a plain link would arrive unauthenticated.
 */
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  queryOptions,
} from '@tanstack/react-query';
import axios from 'axios';
import { apiClient } from '@/api/client';
import type { TimesheetReportRow, TimesheetReportWeek } from '@/api/types';
import { saveBlob } from '@/utils/exportCsv';

export const reportsKey = (weekIso: string) => ['timesheet', 'reports', weekIso] as const;
export const reportWeekKey = (userId: number, weekIso: string) =>
  ['timesheet', 'report-week', userId, weekIso] as const;

/**
 * The read behind {@link useMyReports}.
 * Shared by the page's hook and the intent prefetch so the key and params cannot
 * drift apart: a prefetch under another key adds a request and saves nothing.
 */
export function myReportsQueryOptions(weekIso: string) {
  return queryOptions({
    queryKey: reportsKey(weekIso),
    queryFn: async () => {
      const { data } = await apiClient.get<{ results: TimesheetReportRow[] }>('/me/reports/', {
        params: { week: weekIso },
      });
      return data.results;
    },
  });
}

/** The caller's direct reports and their week's review state. */
export function useMyReports(weekIso: string) {
  return useQuery(myReportsQueryOptions(weekIso));
}

async function fetchReportWeek(userId: number, weekIso: string): Promise<TimesheetReportWeek> {
  const { data } = await apiClient.get<TimesheetReportWeek>(
    `/me/reports/${userId}/timesheets/${weekIso}/`,
  );
  return data;
}

/**
 * Every visible (non-draft) report's week, one read each, so a queue row can show its
 * non-project time and whether a day needs a check. A manager has a handful of direct
 * reports, so this is a few small reads rather than a per-row field the queue endpoint
 * does not carry.
 */
export function useReportWeeks(rows: TimesheetReportRow[] | undefined, weekIso: string) {
  const visible = (rows ?? []).filter((r) => r.status !== 'draft');
  return useQueries({
    queries: visible.map((r) => ({
      queryKey: reportWeekKey(r.user.id, weekIso),
      queryFn: () => fetchReportWeek(r.user.id, weekIso),
    })),
    combine: (results) => {
      const byUser = new Map<
        number,
        { data?: TimesheetReportWeek; isLoading: boolean; isError: boolean }
      >();
      visible.forEach((r, i) => {
        byUser.set(r.user.id, {
          data: results[i]?.data,
          isLoading: results[i]?.isLoading ?? false,
          isError: results[i]?.isError ?? false,
        });
      });
      return byUser;
    },
  });
}

/** Approve (no body) or return (with a required reason) a report's submitted week. */
export function useReviewWeek(weekIso: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { userId: number; reason?: string }): Promise<TimesheetReportWeek> => {
      const base = `/me/reports/${vars.userId}/timesheets/${weekIso}`;
      const { data } =
        vars.reason === undefined
          ? await apiClient.post<TimesheetReportWeek>(`${base}/approve/`)
          : await apiClient.post<TimesheetReportWeek>(`${base}/return/`, { reason: vars.reason });
      return data;
    },
    onSuccess: (week, vars) => {
      qc.setQueryData(reportWeekKey(vars.userId, weekIso), week);
      void qc.invalidateQueries({ queryKey: reportsKey(weekIso) });
    },
    onError: (err, vars) => {
      // A 409 means the week is no longer what the row said (changed, withdrawn, or already
      // decided): re-read the queue and the detail so the chip is true and Approve is not
      // offered on a week that cannot be approved.
      if (axios.isAxiosError(err) && err.response?.status === 409) {
        void qc.invalidateQueries({ queryKey: reportsKey(weekIso) });
        void qc.invalidateQueries({ queryKey: reportWeekKey(vars.userId, weekIso) });
      }
    },
  });
}

interface ReportExport {
  path: string;
  filename: string;
  params?: { start: string; end: string };
}

async function downloadReportCsv({ path, filename, params }: ReportExport): Promise<void> {
  try {
    const { data } = await apiClient.get<Blob>(path, { params, responseType: 'blob', timeout: 0 });
    saveBlob(data, filename);
  } catch (error) {
    // A refusal arrives as a blob too: read its JSON back so its sentence can be shown.
    if (axios.isAxiosError(error) && error.response?.data instanceof Blob) {
      try {
        error.response.data = JSON.parse(await error.response.data.text()) as unknown;
      } catch {
        // Not JSON (a proxy's error page): the caller's own wording applies.
      }
    }
    throw error;
  }
}

/** Download one of the reviewer's CSV exports: a range of weeks, or one report's week. */
export function useReportExport() {
  return useMutation({ mutationFn: downloadReportCsv });
}
