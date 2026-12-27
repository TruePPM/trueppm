import type { Task } from '@/types';

/**
 * Every ancestor id of `targetIds`, walking `parentId` to the root.
 *
 * A selection resolves against `visibleTasks`, the WBS tree flattened through
 * `expandedIds`, so a row inside a collapsed phase is not in it and would silently
 * resolve to nothing. Expand these first.
 *
 * Cycle-guarded: a corrupt parent chain must not hang the click handler. A
 * self-parent or a loop terminates instead of spinning.
 */
export function ancestorIdsOf(allTasks: Task[], targetIds: string[]): string[] {
  const parentById = new Map<string, string | null>();
  for (const t of allTasks) parentById.set(t.id, t.parentId);

  const out = new Set<string>();
  for (const id of targetIds) {
    let cursor = parentById.get(id) ?? null;
    const seen = new Set<string>([id]);
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      out.add(cursor);
      cursor = parentById.get(cursor) ?? null;
    }
  }
  return [...out];
}
