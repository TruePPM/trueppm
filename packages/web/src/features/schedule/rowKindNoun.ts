import type { Task } from '@/types';
import { isPhaseTask } from '@/lib/isPhaseTask';

/** What kind of row the detail drawer is showing (#3051). */
export type RowKind = 'milestone' | 'phase' | 'task';

/**
 * The row's DECLARED kind, for the detail drawer's type nouns.
 *
 * Unlike the outline's pre-declaration surfaces (`rowVocabulary.ts`, where the
 * neutral noun "item" is required because no type exists yet), the drawer opens
 * on one existing row whose `structure_role` is known (ADR-0843), so the correct
 * noun is the declared one. A leaf that only carries drawer-added subtasks is a
 * task, not a phase, hence `isPhase` rather than `isSummary`.
 */
export function rowKindOf(
  task: Pick<Task, 'id' | 'isMilestone' | 'isPhase' | 'isSubtask' | 'structureRole'> | null,
  allTasks: readonly Task[] = [],
): RowKind {
  if (task === null) return 'task';
  if (task.isMilestone === true || task.structureRole === 'milestone') return 'milestone';
  // `isPhaseTask` prefers the server's `isPhase` and derives it from the loaded
  // tasks when a payload omits it, so phase detection matches the rest of the app.
  if (task.structureRole === 'container' || isPhaseTask(task as Task, allTasks)) return 'phase';
  return 'task';
}

/** Lowercase noun for the row kind: `milestone`, `phase` or `task`. */
export function rowKindNoun(task: Parameters<typeof rowKindOf>[0], allTasks?: readonly Task[]): RowKind {
  return rowKindOf(task, allTasks);
}

/** Capitalized noun for labels and the clipboard-rescue prefix. */
export function rowKindLabel(task: Parameters<typeof rowKindOf>[0], allTasks?: readonly Task[]): string {
  const noun = rowKindOf(task, allTasks);
  return noun.charAt(0).toUpperCase() + noun.slice(1);
}
