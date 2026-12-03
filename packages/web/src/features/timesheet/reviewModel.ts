/**
 * Pure helpers for the manager's approval queue: a report's day totals, non-project time and
 * the over-10h check flag, folded from the week detail the server returns (ADR-1495).
 */
import type { TimesheetReportEntry } from '@/api/types';
import { addDaysIso, isOverFlag } from './weekModel';

/** Minutes per day for the seven days from `weekIso`, keyed by ISO date. */
export function reportDayTotals(entries: TimesheetReportEntry[], weekIso: string): Record<string, number> {
  const totals: Record<string, number> = {};
  for (let i = 0; i < 7; i += 1) totals[addDaysIso(weekIso, i)] = 0;
  for (const e of entries) {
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
