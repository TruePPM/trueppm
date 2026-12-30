import { createContext, useContext } from 'react';

export interface CriticalDownstreamValue {
  projectId: string;
  counts: ReadonlyMap<string, number>;
}

/**
 * The project's critical-downstream counts, by context for the reason `LaneCrumbContext`
 * is: the cards and every layer above them are memoized, and this changes only when the
 * schedule does. Null outside a board, so a card in a drag overlay or a test draws none.
 */
export const CriticalDownstreamContext = createContext<CriticalDownstreamValue | null>(null);

/** How many critical tasks come after `taskId`, or null when there is nothing to say. */
export function useCriticalDownstreamCount(
  taskId: string,
): { projectId: string; count: number } | null {
  const value = useContext(CriticalDownstreamContext);
  const count = value?.counts.get(taskId) ?? 0;
  return value && count > 0 ? { projectId: value.projectId, count } : null;
}
