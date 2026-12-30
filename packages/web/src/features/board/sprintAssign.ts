import type { ApiSprint, Task } from '@/types';

/**
 * The sprint a dropped/promoted card should be assigned to, or undefined when
 * the drop assigns nothing (#429). A COMPLETED sprint view is read-only for
 * assignment — we never back-date scope into a closed sprint. Shared by the v1
 * board and the shell v2 board so both assign identically.
 *
 * A card still waiting for sprint acceptance keeps its link: only accept or reject
 * may change it (ADR-0102 §3), and the server refuses the whole PATCH otherwise.
 */
export function sprintAssignTarget(sprint: ApiSprint | null, task: Task): string | undefined {
  if (!sprint) return undefined;
  if (sprint.state !== 'ACTIVE' && sprint.state !== 'PLANNED') return undefined;
  if (task.sprintPending || task.sprintId === sprint.id) return undefined;
  return sprint.id;
}

/** {@link sprintAssignTarget} with what the "Schedule…" dialog says about the sprint. */
export function promoteSprintTarget(sprint: ApiSprint | null, task: Task) {
  const id = sprintAssignTarget(sprint, task);
  return sprint && id ? { id, name: sprint.name, pending: sprint.state === 'ACTIVE' } : null;
}
