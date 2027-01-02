/**
 * Time read from Jira, as the web shows it (ADR-1813 §4). It is a read-only copy beside the
 * person's own entries, already counted in every total by the server, so nothing here adds
 * it up again. This says which part of a figure is from Jira, what to say about the copy's
 * age and state, and when to ask for a fresher one.
 */
import { useEffect } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { ExternalTimeSummary, TimesheetStatus } from '@/api/types';
import type { WeeklyEntry } from '@/features/timesheet/weekModel';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { formatRelative } from '@/lib/formatRelative';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { invalidateTime } from './timeQueryKeys';

export function isJiraEntry(entry: Pick<WeeklyEntry, 'source'>): boolean {
  return entry.source === 'jira';
}

/** How much of these entries is from Jira. */
export function jiraMinutes(entries: readonly WeeklyEntry[]): number {
  return entries.reduce((sum, e) => (isJiraEntry(e) ? sum + e.minutes : sum), 0);
}

/** "in Jira" when all of `total` is from Jira, "1:30 in Jira" when part of it is. */
export function jiraShare(jira: number, total: number): string {
  return jira >= total ? 'in Jira' : `${formatMinutesAsHm(jira)} in Jira`;
}

/**
 * Time for one task and day both from Jira and entered here, or null. Two real sessions look
 * like one entered twice, so it is pointed out and nothing is subtracted (ADR-1813 §4).
 * `entries` is one task's project time on one day.
 */
export function inBothPlaces(
  entries: readonly WeeklyEntry[],
): { here: number; jira: number } | null {
  const jira = jiraMinutes(entries);
  const here = entries.reduce((sum, e) => (isJiraEntry(e) ? sum : sum + e.minutes), 0);
  return jira > 0 && here > 0 ? { here, jira } : null;
}

export interface JiraLine {
  key: string;
  label: string;
  minutes: number;
}

/** The day's Jira time that no task in `listed` already shows, one line per task or issue. */
export function jiraLines(
  entries: readonly WeeklyEntry[],
  date: string,
  listed: ReadonlySet<string>,
): JiraLine[] {
  const lines = new Map<string, JiraLine>();
  for (const e of entries) {
    if (!isJiraEntry(e) || e.entry_date !== date) continue;
    if (e.task !== null && listed.has(e.task)) continue;
    const key = e.task ?? `jira:${e.external?.key ?? e.id}`;
    const line = lines.get(key);
    if (line) line.minutes += e.minutes;
    else {
      const issue = [e.external?.key, e.external?.title].filter(Boolean).join(' ');
      lines.set(key, { key, label: e.task_name ?? issue, minutes: e.minutes });
    }
  }
  return [...lines.values()];
}

/** What is wrong with the last read, in the person's words; null when nothing is. */
export function jiraReadProblem(status: string | null | undefined): string | null {
  switch (status) {
    case null:
    case undefined:
    case 'ok':
      return null;
    case 'auth_failed':
      return 'Jira refused your token, so your Jira time is not being read.';
    case 'rate_limited':
      return 'Jira asked TruePPM to slow down. Your Jira time is from the last read.';
    case 'unavailable':
      return 'Jira couldn’t be reached. Your Jira time is from the last read.';
    case 'partial':
      return 'Some of your Jira time couldn’t be read yet, so totals may be short.';
    case 'tracking_off':
      return 'Time tracking is switched off in Jira, so no new time is read.';
    default:
      // `status` is an open list: an unknown value is a problem, never "fine".
      return 'Your Jira time couldn’t be read. Totals may be short.';
  }
}

/** How old the copy is, or why there is none; null when there is nothing to say. */
export function jiraAgeLine(external: ExternalTimeSummary): string | null {
  if (!external.enabled) {
    return external.range_minutes > 0
      ? 'Reading Jira time is off. This week keeps the Jira time you submitted.'
      : null;
  }
  if (external.as_of) return `Jira time read ${formatRelative(new Date(external.as_of))}.`;
  return jiraReadProblem(external.status)
    ? 'No Jira time has been read yet.'
    : 'Reading your Jira time for the first time.';
}

/** Jira no longer matches a week whose hours are fixed (ADR-1813 §5). */
export function jiraChangedLine(status: TimesheetStatus): string {
  if (status === 'approved') {
    return 'Jira no longer matches this approved week. The approved hours did not change.';
  }
  return 'Jira changed after you submitted this week. The week keeps what you submitted; withdraw and submit again to take the change.';
}

/**
 * For a header that shows logged totals, which include Jira time: asks for a fresh read when
 * due, and answers how old that part is ("5m ago"), or null when there is none to age.
 */
export function useJiraTimeAge(external: ExternalTimeSummary | null | undefined): string | null {
  useExternalTimeRefresh(external);
  return external?.enabled && external.as_of ? formatRelative(new Date(external.as_of)) : null;
}

/** A copy older than this is asked to be read again (ADR-1813 §4). */
const STALE_MS = 5 * 60_000;
/** The pull is only queued when the request answers, so the weeks are read again after this. */
const LOOK_AGAIN_MS = 15_000;

/** When each app instance last asked, so several surfaces do not each ask. */
const askedAt = new WeakMap<QueryClient, number>();

/**
 * Asks for a fresh read when a surface showing Jira time opens on a copy over five minutes
 * old. Reading a week never starts a pull, so without this the copy waits for the poll.
 */
export function useExternalTimeRefresh(external: ExternalTimeSummary | null | undefined): void {
  const queryClient = useQueryClient();
  const online = useOnlineStatus();
  const source = external?.source;
  const asOf = external?.as_of ?? null;
  // A refused token stops every pull until the person reconnects.
  const wanted = !!external?.enabled && external.status !== 'auth_failed' && online;

  useEffect(() => {
    if (!wanted) return;
    if (asOf !== null && Date.now() - Date.parse(asOf) <= STALE_MS) return;
    if (Date.now() - (askedAt.get(queryClient) ?? 0) <= STALE_MS) return;
    askedAt.set(queryClient, Date.now());
    apiClient.post(`/me/connections/${source}/sync/`).then(
      () => window.setTimeout(() => invalidateTime(queryClient), LOOK_AGAIN_MS),
      // A cooldown, or no connection any more: the copy's age is on screen either way.
      () => undefined,
    );
  }, [wanted, asOf, source, queryClient]);
}
