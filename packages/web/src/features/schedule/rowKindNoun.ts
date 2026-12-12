import type { Task } from '@/types';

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
export function rowKindOf(task: Pick<Task, 'isMilestone' | 'isPhase' | 'structureRole'> | null): RowKind {
  if (task?.isMilestone === true || task?.structureRole === 'milestone') return 'milestone';
  if (task?.isPhase === true || task?.structureRole === 'container') return 'phase';
  return 'task';
}

/** Lowercase noun for the row kind: `milestone`, `phase` or `task`. */
export function rowKindNoun(task: Parameters<typeof rowKindOf>[0]): RowKind {
  return rowKindOf(task);
}

/** Capitalized noun for labels and the clipboard-rescue prefix. */
export function rowKindLabel(task: Parameters<typeof rowKindOf>[0]): string {
  const noun = rowKindOf(task);
  return noun.charAt(0).toUpperCase() + noun.slice(1);
}
