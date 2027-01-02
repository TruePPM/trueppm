/**
 * Pure helpers for the manager's approval queue (ADR-1495, ADR-1810 §8): a report's day
 * totals, the over-10h check flag, and the words for time against plan, for a line of the
 * by-project split and for a change made after the week was first submitted.
 *
 * Time read from Jira (ADR-1813) is inside every total and never called "logged here".
 */
import type {
  TimesheetReportChange,
  TimesheetReportEntry,
  TimesheetReportExternalTime,
  TimesheetReportProject,
  TimesheetReportRow,
} from '@/api/types';
import { formatMinutesAsHm as hm } from '@/lib/parseHours';
import { addDaysIso, isOverFlag, mondayOf, NON_PROJECT_LABEL } from './weekModel';

/** The most weeks one export may span; the server refuses more (`range_too_long`). */
export const EXPORT_MAX_WEEKS = 13;

/** Minutes per day for the seven days from `weekIso`, keyed by ISO date. */
export function reportDayTotals(
  items: ReadonlyArray<{ entry_date: string; minutes: number }>,
  weekIso: string,
): Record<string, number> {
  const totals: Record<string, number> = {};
  for (let i = 0; i < 7; i += 1) totals[addDaysIso(weekIso, i)] = 0;
  for (const e of items) {
    if (e.entry_date in totals) totals[e.entry_date] += e.minutes;
  }
  return totals;
}

/** Minutes that are not costed to a project (PTO, Admin, Training). */
export function nonProjectMinutes(entries: TimesheetReportEntry[]): number {
  return entries.reduce((sum, e) => sum + (e.category === 'task' ? 0 : e.minutes), 0);
}

/** The dates whose total is over the 10h check flag. */
export function flaggedDays(totals: Record<string, number>): string[] {
  return Object.entries(totals)
    .filter(([, m]) => isOverFlag(m))
    .map(([d]) => d);
}

/**
 * A row's time against its plan. Null for a draft, which shows no figures. With Jira time
 * the total is not called "logged": the part logged here and the part in Jira are named.
 * A null plan means nothing could be planned (no linked resource), which is not zero.
 */
export function timeAgainstPlan(row: TimesheetReportRow): string | null {
  if (row.week_minutes === null) return null;
  const total = hm(row.week_minutes);
  const jira = row.external_minutes ?? 0;
  const planned =
    row.planned_minutes === null
      ? null
      : `${hm(row.planned_minutes)} planned${row.planned_includes_estimate ? ' (includes an estimate)' : ''}`;
  const noPlan = 'planned hours not available';
  if (jira === 0) {
    return planned === null ? `${total} logged · ${noPlan}` : `${total} logged of ${planned}`;
  }
  const split = `${hm(row.logged_minutes ?? 0)} logged here · ${hm(jira)} in Jira`;
  return planned === null
    ? `${total} in all · ${split} · ${noPlan}`
    : `${total} of ${planned} · ${split}`;
}

/** The name of one line of a week's by-project split. The kinds are an open list. */
export function reportLineLabel(line: TimesheetReportProject): string {
  switch (line.kind) {
    case 'project':
      return line.name ?? 'Project';
    case 'other_projects':
      return 'Other projects';
    case 'non_project':
      return 'Non-project';
    case 'external_unmatched':
      return 'Jira, no matching task';
    default:
      return 'Other time';
  }
}

function taskAndProject(task: string | null, project: string | null): string {
  return [task, project].filter(Boolean).join(' · ');
}

/** What a day's Jira row stands for, as far as this reviewer may see it. */
export function externalLabel(item: TimesheetReportExternalTime): string {
  if (item.restricted) return 'Projects you can’t open';
  return taskAndProject(item.task_name, item.project_name) || 'No matching task';
}

/** What a change was made to: the task, or the kind of time when there is none to name. */
export function changeSubject(change: TimesheetReportChange): string {
  if (change.restricted) return 'A project you can’t open';
  const named = taskAndProject(change.task_name, change.project_name);
  if (named) return named;
  const category = (change.new ?? change.old)?.category;
  return category && category !== 'task' ? NON_PROJECT_LABEL[category] : 'Non-project time';
}

/** One change in words. `formatDay` renders a calendar date in the reader's format. */
export function describeChange(
  change: TimesheetReportChange,
  formatDay: (iso: string) => string,
): string {
  const { old, new: now, moved, kind } = change;
  const side = (s: { minutes: number; entry_date: string }) =>
    `${hm(s.minutes)} on ${formatDay(s.entry_date)}`;
  if (moved === 'in') return now ? `Moved into this week: ${side(now)}` : 'Moved into this week';
  if (moved === 'out')
    return old ? `Moved out of this week: was ${side(old)}` : 'Moved out of this week';
  if (kind === 'deleted') return old ? `Deleted: ${side(old)}` : 'Deleted';
  if (kind !== 'edited' || !old || !now) return 'Changed';
  const parts: string[] = [];
  if (old.minutes !== now.minutes) parts.push(`Time ${hm(old.minutes)} → ${hm(now.minutes)}`);
  if (old.entry_date !== now.entry_date) {
    parts.push(`Date ${formatDay(old.entry_date)} → ${formatDay(now.entry_date)}`);
  }
  // A withheld note is null on both sides; the line under the change says it is not shown.
  if (old.note !== null && now.note !== null && old.note !== now.note) {
    parts.push(`Note “${old.note}” → “${now.note}”`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Edited';
}

/** Who made a change, when it was not the person in the app. An open list: say nothing else. */
export function changeWriter(writtenBy: TimesheetReportChange['written_by']): string {
  if (writtenBy === 'token') return 'by an API or agent token';
  if (writtenBy === 'system') return 'by TruePPM';
  return '';
}

/** How many whole weeks an export from `start` to `end` covers (both days included). */
export function weeksCovered(start: string, end: string): number {
  const span =
    Date.parse(`${mondayOf(end)}T00:00:00Z`) - Date.parse(`${mondayOf(start)}T00:00:00Z`);
  return Math.round(span / (7 * 86_400_000)) + 1;
}
