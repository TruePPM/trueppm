/**
 * Derivation payload → words for the "Why these dates" drawer section (#3460, #1778).
 *
 * Every sentence restates one field of the server's payload (web rule 446): nothing
 * here walks the dependency graph or works out a date. Lag and calendar movement are
 * calendar days, slack and duration are working days, and each number says which.
 */
import type {
  ScheduleCpmDerivation,
  ScheduleCpmQuantity,
  ScheduleDerivationContribution,
} from '@/api/types';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { isCommittedTask, isCpmSummary } from '@/lib/task';
import type { Task } from '@/types';

export interface DateQuestion {
  quantity: ScheduleCpmQuantity;
  label: string;
}

/**
 * The questions offered for one task. A task under way shows the start of its whole
 * span (`scheduled_start`), which `early_start` (the remaining work) is not.
 *
 * A summary scheduled as a leaf reports its children's rollup as `progress`, while the
 * server schedules it from its own stored value. So its progress cannot choose: ask
 * `scheduled_start`, which the server also answers for work not yet started.
 */
export function dateQuestions(
  task: Pick<Task, 'progress' | 'isComplete' | 'isSummary'>,
): DateQuestion[] {
  const spanStart = task.isSummary || (task.progress > 0 && !task.isComplete);
  return [
    { quantity: spanStart ? 'scheduled_start' : 'early_start', label: 'Start' },
    { quantity: 'early_finish', label: 'Finish' },
    { quantity: 'late_start', label: 'Latest start' },
    { quantity: 'late_finish', label: 'Latest finish' },
    { quantity: 'total_float', label: 'Float' },
  ];
}

/**
 * Whether the server schedules this row on its own. A summary rolls up, and a row outside
 * the committed set (`isCommittedTask`) is in no network, so the derivation answers 404.
 */
export function canExplainDates(
  task: Pick<
    Task,
    'id' | 'isSummary' | 'status' | 'taskType' | 'hasRecurrence' | 'recurrenceTemplateId'
  >,
  tasks: Parameters<typeof isCpmSummary>[1],
): boolean {
  return !isCpmSummary(task, tasks) && isCommittedTask(task);
}

const KIND_TEXT: Record<string, string> = {
  project_start: 'The project start date',
  data_date: 'The status date: remaining work cannot be planned before it',
  planned_start_snet: 'The planned start set on this task (start no earlier than)',
  actual_start: 'The recorded actual start',
  actual_finish: 'The recorded actual finish',
  project_finish: 'The project finish',
  deadline: 'The deadline set on this task or its phase',
  early_start: 'This task’s early start',
  early_finish: 'This task’s early finish',
  late_start: 'This task’s latest start',
  successor_free_slack: 'Room before a following task is pushed',
  total_float: 'This task’s total float',
  duration_from_early_start: 'Counted forward from the start by the duration',
  early_finish_pullback: 'A finish constraint pulled the start back',
  duration_from_late_finish: 'Counted back from the latest finish by the duration',
  duration_from_late_start: 'Counted forward from the latest start by the duration',
  late_window_floor: 'The latest date cannot be earlier than the early date',
  full_duration_backoff: 'Counted back from the finish by the whole duration',
};

/** Kinds whose `slack_days` is a length of work, not spare time. */
const DURATION_KINDS = new Set([
  'duration_from_early_start',
  'duration_from_late_finish',
  'duration_from_late_start',
  'full_duration_backoff',
  'early_finish_pullback',
]);

const DEP_TYPE: Record<string, string> = {
  FS: 'finish-to-start',
  SS: 'start-to-start',
  FF: 'finish-to-finish',
  SF: 'start-to-finish',
};

/**
 * What one term is. A link names the other task separately (so it can be opened), and
 * an unknown kind is shown as the engine's own word rather than guessed at.
 */
export function contributionLabel(c: ScheduleDerivationContribution): string {
  const link = /^(predecessor|successor)_(fs|ss|ff|sf)$/.exec(c.kind);
  if (link) {
    const side = link[1] === 'predecessor' ? 'Link from' : 'Link to';
    const type = DEP_TYPE[c.dep_type ?? link[2].toUpperCase()] ?? link[2].toUpperCase();
    return `${side} another task (${type})`;
  }
  return KIND_TEXT[c.kind] ?? c.kind.replace(/_/g, ' ');
}

/** The other task's name, or `null` for a term that is not a link. */
export function contributionSource(c: ScheduleDerivationContribution): string | null {
  if (!c.source_task_name) return null;
  return c.source_qualified_id
    ? `${c.source_qualified_id} ${c.source_task_name}`
    : c.source_task_name;
}

function days(n: number, unit: 'working' | 'calendar'): string {
  const abs = Math.abs(n);
  return `${abs} ${unit} ${abs === 1 ? 'day' : 'days'}`;
}

/** The dates and counts a term carries, each with its unit. */
export function contributionFacts(c: ScheduleDerivationContribution): string[] {
  const facts: string[] = [];
  if (c.imposed_date) facts.push(`Gives ${fmtUtcMedium(c.imposed_date)}`);
  if (c.lag_days) {
    facts.push(`${c.lag_days > 0 ? 'Lag' : 'Lead'} ${days(c.lag_days, 'calendar')}`);
  }
  if (c.calendar_days_added) {
    const way = c.calendar_days_added > 0 ? 'later' : 'earlier';
    facts.push(`Working calendar moved it ${days(c.calendar_days_added, 'calendar')} ${way}`);
  }
  if (c.slack_days !== null) {
    facts.push(
      DURATION_KINDS.has(c.kind)
        ? `Duration ${days(c.slack_days, 'working')}`
        : `Slack ${days(c.slack_days, 'working')}`,
    );
  }
  return facts;
}

/** The computed value in words. */
export function derivationValue(d: ScheduleCpmDerivation): string {
  if (d.value === null) return 'not set';
  return typeof d.value === 'number' ? days(d.value, 'working') : fmtUtcMedium(d.value);
}

/** Which direction the engine worked. */
export function passText(pass: ScheduleCpmDerivation['pass']): string {
  if (pass === 'forward') return 'Worked forwards from the start of the plan.';
  if (pass === 'backward') return 'Worked backwards from the project finish.';
  return 'The room between this task’s early and latest dates.';
}
