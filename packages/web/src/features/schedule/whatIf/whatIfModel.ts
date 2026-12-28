import type { ExternalInputs, MonteCarloWhatIfResponse } from '@/api/types';
import type { DurationChange } from '@/hooks/useDurationWhatIf';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { isCommittedTask, isCpmSummary, isDoneTask } from '@/lib/task';
import type { Task } from '@/types';

/** How the user states the change: by an amount either way, or as a new duration. */
export type ChangeKind = 'longer' | 'shorter' | 'exactly';

/** One working week: a change big enough to show, small enough to be a real question. */
export const DEFAULT_SHIFT_DAYS = 5;

/**
 * Whether a what-if can be asked about this task.
 *
 * Mirrors what the server refuses: a phase's duration rolls up from its children, a
 * milestone has none, completed work is pinned by its actuals, and a row outside the
 * committed set (`isCommittedTask`) is not scheduled. The server still has the last
 * word, and its refusal is shown. That covers a summary scheduled as a leaf whose own
 * stored progress is 100%: the `progress` here is its children's rollup, so the question
 * is offered and the server's 400 message is what the user reads.
 */
export function canAskWhatIf(
  task: Pick<
    Task,
    | 'id'
    | 'isSummary'
    | 'isMilestone'
    | 'isComplete'
    | 'actualFinish'
    | 'status'
    | 'taskType'
    | 'hasRecurrence'
    | 'recurrenceTemplateId'
  >,
  tasks: Parameters<typeof isCpmSummary>[1],
): boolean {
  return (
    !isCpmSummary(task, tasks) && !task.isMilestone && !isDoneTask(task) && isCommittedTask(task)
  );
}

/** The change to send, or the sentence that says why the entry is not one. */
export function parseChange(
  kind: ChangeKind,
  raw: string,
): { change: DurationChange } | { error: string } {
  const text = raw.trim();
  const days = /^\d{1,5}$/.test(text) ? Number(text) : null;
  if (kind === 'exactly') {
    if (days === null) return { error: 'Enter a whole number of working days, 0 or more.' };
    return { change: { new_duration: days } };
  }
  if (days === null || days === 0) {
    return { error: 'Enter a whole number of working days, 1 or more.' };
  }
  return { change: { duration_delta: kind === 'longer' ? days : -days } };
}

export function workingDays(n: number): string {
  return `${n} working ${n === 1 ? 'day' : 'days'}`;
}

/** A server delta in words, so its direction never rests on a sign or a color. */
export function shiftWords(days: number | null): string {
  if (days === null) return 'Not available';
  if (days === 0) return 'No change';
  const n = Math.abs(days);
  return `${n} cal d ${days > 0 ? 'later' : 'earlier'}`;
}

/** The lead sentences: what the change does to the P80 finish and the critical path. */
export function whatIfSentence(taskName: string, r: MonteCarloWhatIfResponse): string {
  const { base_duration_days: base, new_duration_days: next } = r.applied;
  const premise =
    next === 0
      ? `If ${taskName} had no work left`
      : `If ${taskName} takes ${workingDays(next)} instead of ${base}`;
  const p80 = r.delta_vs_current.p80;
  const finish = fmtUtcMedium(r.whatif.p80);
  let effect: string;
  if (p80 === null) {
    effect = `the finish you can be 80% sure of (P80) is ${finish}`;
  } else if (p80 === 0) {
    effect = "the finish you can be 80% sure of (P80) doesn't move";
  } else {
    const n = Math.abs(p80);
    effect =
      `the finish you can be 80% sure of (P80) moves ${n} calendar ${n === 1 ? 'day' : 'days'} ` +
      `${p80 > 0 ? 'later' : 'earlier'}, to ${finish}`;
  }
  const path = r.critical_path_changed
    ? 'The critical path changes: a different set of tasks now drives the finish.'
    : "The critical path doesn't change.";
  return `${premise}, ${effect}. ${path}`;
}

export interface WhatIfRow {
  key: 'p50' | 'p80' | 'p95' | 'cpm_finish';
  label: string;
  meaning: string;
  now: string | null;
  whatIf: string | null;
  shift: string;
}

const ROWS: Pick<WhatIfRow, 'key' | 'label' | 'meaning'>[] = [
  { key: 'p50', label: 'P50', meaning: 'half of runs finish by' },
  { key: 'p80', label: 'P80', meaning: '4 in 5 runs finish by' },
  { key: 'p95', label: 'P95', meaning: '19 in 20 runs finish by' },
  { key: 'cpm_finish', label: 'Calculated finish', meaning: 'if nothing slips' },
];

export function whatIfRows(r: MonteCarloWhatIfResponse): WhatIfRow[] {
  return ROWS.map((row) => ({
    ...row,
    now: r.current[row.key] ? fmtUtcMedium(r.current[row.key] as string) : null,
    whatIf: r.whatif[row.key] ? fmtUtcMedium(r.whatif[row.key] as string) : null,
    shift: shiftWords(r.delta_vs_current[row.key]),
  }));
}

/**
 * Whether some row shows two dates but "No change". The server measures the shift in
 * working time, where the start of a Monday is the end of the Friday before it.
 */
export function hasUnmovedDateChange(r: MonteCarloWhatIfResponse): boolean {
  return ROWS.some(({ key }) => r.delta_vs_current[key] === 0 && r.current[key] !== r.whatif[key]);
}

/** The caveat on an answer that rests on another project's dates, or null. */
export function externalInputsCaveat(external: ExternalInputs | null | undefined): string | null {
  if (!external || external.uncertainty_modeled) return null;
  const undated = external.links_without_dates;
  return (
    'This project waits on other projects. Their scheduled dates are held fixed, so their ' +
    'uncertainty is not in these dates.' +
    (undated > 0
      ? ` ${undated} of those links ${undated === 1 ? 'has' : 'have'} no date yet, so these dates can be too early.`
      : '')
  );
}
