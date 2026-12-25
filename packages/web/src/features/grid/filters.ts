import type { TaskMatchStatus } from '@/components/filters/shared/useTaskMatch';
import type { Task } from '@/types';

/**
 * What the Grid's modes need from the shared filter: the ids the server matched, or
 * null when nothing narrows the rows. The Grid never evaluates a filter itself.
 */
export type GridMatch = ReadonlySet<string> | null;

/** Rows to show. `null` keeps every row. */
export function keepMatching(tasks: readonly Task[], match: GridMatch): Task[] {
  return match === null ? [...tasks] : tasks.filter((t) => match.has(t.id));
}

/** The filter came with the page and has no answer yet, so any row shown would be a guess. */
export const awaitingFirstMatch = (status: TaskMatchStatus): boolean => status === 'first-load';
