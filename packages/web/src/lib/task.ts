import type { Task } from '@/types';

/**
 * "Is this task scheduled?" — the canonical gate for any UI that should treat
 * a task as committed to dates (CP/float chips, board rollups, Gantt bars,
 * CP-only filters).
 *
 * A task is scheduled when the PM has committed to a date (`plannedStart`)
 * OR the task is assigned to a sprint and is not `BACKLOG` (sprint membership is
 * itself a commitment; the sprint is the container). A sprint-targeted `BACKLOG`
 * row is not: the server leaves every BACKLOG row out of CPM and clears its CPM
 * output (ADR-1152), so it has no live date or float to commit to, and the
 * Unscheduled gutter (`useUnscheduledTasks`) already lists it as unscheduled (#2985).
 *
 * `task.start` / `earlyStart` are NOT acceptable substitutes — CPM auto-fills
 * `early_start` for every task with a duration, so they are non-null even for
 * uncommitted backlog work. Reading them gates UI on "does CPM have a value"
 * rather than "did the PM commit", which is the bug behind issues 317 and 332.
 */
export function isTaskScheduled(
  task: Pick<Task, 'plannedStart' | 'sprintId'> & Partial<Pick<Task, 'status'>>,
): boolean {
  return taskScheduleState(task) === 'scheduled';
}

/**
 * The scheduling state of a task as a discriminant string, for UI that needs to
 * branch on the named state (badges, gutter sections, filters) rather than a
 * bare boolean.
 *
 * This is the single source of truth that `isTaskScheduled` is derived from, so
 * the two can never disagree. A task is `'scheduled'` when the PM has committed
 * to a date (`plannedStart`) OR the task is assigned to a sprint while not
 * `BACKLOG`; otherwise it is `'unscheduled'`. A sprint-assigned `BACKLOG` row is
 * `'unscheduled'`, matching `useUnscheduledTasks` (#2985).
 *
 * Args:
 *   task: The task's `plannedStart` and `sprintId` fields — the only inputs that
 *     express a scheduling commitment (see `isTaskScheduled` for why `start` /
 *     `earlyStart` are not acceptable substitutes) — and `status`, which decides
 *     whether sprint membership counts. Omitting `status` treats the row as
 *     committed work.
 *
 * Returns:
 *   `'scheduled'` if the task is committed to a date or (outside BACKLOG) to a
 *   sprint, otherwise `'unscheduled'`.
 */
export function taskScheduleState(
  task: Pick<Task, 'plannedStart' | 'sprintId'> & Partial<Pick<Task, 'status'>>,
): 'unscheduled' | 'scheduled' {
  if (task.plannedStart != null) return 'scheduled';
  return task.sprintId != null && task.status !== 'BACKLOG' ? 'scheduled' : 'unscheduled';
}

/** Whether the engine reads a cached task as complete: 100%, or a recorded finish. */
export function isDoneTask(task: Pick<Task, 'isComplete' | 'actualFinish'>): boolean {
  return task.isComplete || Boolean(task.actualFinish);
}

/**
 * Whether the server rolls this row up from children rather than scheduling it on its own.
 * `isSummary` is true for any WBS child, but the server builds its summary set from
 * committed rows only, so a parent of nothing but backlog, epic or recurring rows is
 * scheduled as a leaf. Drawer subtasks do count: the engine rolls them up.
 */
export function isCpmSummary(
  task: Pick<Task, 'id' | 'isSummary'>,
  tasks: readonly Pick<
    Task,
    'parentId' | 'status' | 'taskType' | 'hasRecurrence' | 'recurrenceTemplateId'
  >[],
): boolean {
  return task.isSummary && tasks.some((t) => t.parentId === task.id && isCommittedTask(t));
}

/**
 * Whether a row can be in the network the server schedules on demand (`Task.committed`):
 * the duration what-if and the date derivation refuse everything else. Backlog items,
 * epics, recurring tasks and the occurrences they generate are outside it (ADR-0090,
 * ADR-0105). Summary rows are a separate test (`isCpmSummary`): they roll up rather than
 * being left out.
 */
export function isCommittedTask(
  task: Pick<Task, 'status' | 'taskType' | 'hasRecurrence' | 'recurrenceTemplateId'>,
): boolean {
  return (
    task.status !== 'BACKLOG' &&
    task.taskType !== 'epic' &&
    !task.hasRecurrence &&
    !task.recurrenceTemplateId
  );
}
