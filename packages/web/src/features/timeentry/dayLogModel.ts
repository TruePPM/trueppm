/**
 * Pure model for the phone's whole-day list (ADR-1810 §1, #3358): which tasks it lists and
 * why, what a stepper press does to a typed field, and what one Save posts.
 */
import { addDaysIso } from '@/features/timesheet/weekModel';
import { parseTypedTime } from '@/lib/parseHours';
import { needsAttention, type OutboxEntry } from '@/lib/pwa/outbox';
import { isTimeRow } from '@/lib/pwa/timeQueue';

/** One stepper press: half an hour. */
const STEP_MINUTES = 30;

const MAX_MINUTES = 24 * 60;

/** The day the list logs on. */
export type DayChoice = 'today' | 'yesterday';

interface ListedTask {
  group: string;
  status: string;
  is_phase: boolean;
  due: string | null;
}

/**
 * The tasks the list offers, in the order they came: those the server puts in today's group
 * (due today or earlier) and those in progress, whatever their due date. Never a phase.
 */
export function loggableTasks<T extends ListedTask>(tasks: readonly T[]): T[] {
  return tasks.filter(
    (t) =>
      !t.is_phase && t.status !== 'COMPLETE' && (t.group === 'today' || t.status === 'IN_PROGRESS'),
  );
}

/** Why a task is on the list. Overdue wins over in progress. */
export function whyListed(
  task: ListedTask,
  today: string,
): 'Overdue' | 'Due today' | 'In progress' {
  if (task.group !== 'today') return 'In progress';
  return task.due !== null && task.due < today ? 'Overdue' : 'Due today';
}

/** The minutes a field holds, 0 when empty; null while it can't be saved as typed. */
export function fieldMinutes(text: string): number | null {
  const typed = parseTypedTime(text);
  if (typed.kind === 'empty') return 0;
  return typed.kind === 'minutes' ? typed.minutes : null;
}

/**
 * The field's minutes after a stepper press, or null when the press does nothing: at a
 * bound, and while the text waits for "hours or minutes" or can't be read, so a press
 * never throws away what was typed.
 */
export function stepMinutes(text: string, direction: 1 | -1): number | null {
  const from = fieldMinutes(text);
  if (from === null) return null;
  const next = Math.min(MAX_MINUTES, Math.max(0, from + direction * STEP_MINUTES));
  return next === from ? null : next;
}

export interface DayEntry {
  taskId: string;
  minutes: number;
}

/** What Save posts: every listed task whose field holds more than 0:00, in list order. */
export function buildEntries(taskIds: string[], texts: Record<string, string>): DayEntry[] {
  return taskIds.flatMap((taskId) => {
    const minutes = fieldMinutes(texts[taskId] ?? '');
    return minutes ? [{ taskId, minutes }] : [];
  });
}

/** The first listed task whose field can't be saved yet. Save waits for it. */
export function firstUnreadable(
  taskIds: string[],
  texts: Record<string, string>,
): string | undefined {
  return taskIds.find((taskId) => fieldMinutes(texts[taskId] ?? '') === null);
}

/** The tasks with time for `date` that is on this device and still to be sent. */
export function waitingTaskIds(rows: OutboxEntry[], date: string): ReadonlySet<string> {
  return new Set(
    rows
      .filter(isTimeRow)
      .filter((e) => e.state !== 'synced' && !needsAttention(e) && e.payload.entryDate === date)
      .map((e) => e.payload.taskId),
  );
}

/**
 * Whether the week that starts on `mondayIso` has reached its last working day, from which
 * the list offers to submit it. Friday: nobody's working week is on record, and the
 * timesheet's week runs Monday to Sunday.
 */
export function lastWorkingDayReached(mondayIso: string, today: string): boolean {
  return today >= addDaysIso(mondayIso, 4);
}
