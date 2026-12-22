/**
 * Sprint blast-radius hint (#480): how many sprint-committed tasks sit downstream
 * of a task whose dependencies are about to be edited. Read-only ambient
 * awareness — it never gates an action (the gate is #372).
 */
import type { SprintState, Task } from '@/types';

/** A sprint still in flight. COMPLETED and CANCELLED commitments are history. */
const LIVE_SPRINT_STATES: ReadonlySet<string> = new Set<SprintState>(['PLANNED', 'ACTIVE']);

export type SprintStates = ReadonlyMap<string, { state: string }>;

/**
 * In a PLANNED or ACTIVE sprint AND part of its commitment. A `sprintPending`
 * task was injected mid-sprint and is excluded from the commitment until
 * accepted (ADR-0102), so it is not "sprint-committed".
 */
export function isSprintCommitted(
  task: Pick<Task, 'sprintId' | 'sprintPending'>,
  sprints: SprintStates,
): boolean {
  if (!task.sprintId || task.sprintPending) return false;
  const state = sprints.get(task.sprintId)?.state;
  return state !== undefined && LIVE_SPRINT_STATES.has(state);
}

/** Number of sprint-committed tasks among `ids` (a chain's `successors`). */
export function countSprintCommitted(
  ids: ReadonlySet<string>,
  tasks: readonly Task[],
  sprints: SprintStates,
): number {
  if (ids.size === 0 || sprints.size === 0) return 0;
  return tasks.filter((t) => ids.has(t.id) && isSprintCommitted(t, sprints)).length;
}

export function sprintBlastLabel(count: number): string {
  return `${count} sprint-committed downstream`;
}
