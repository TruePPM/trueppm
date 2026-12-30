import type { Task } from '@/types';

/**
 * Narrow a WBS list to the rows assigned to `resourceIds`, keeping the phases above them
 * so each row still says where it sits. A phase holding none of them is dropped.
 */
export function keepMyTasks(rows: Task[], resourceIds: ReadonlySet<string>): Task[] {
  const keep = new Set<string>();
  const byId = new Map(rows.map((t) => [t.id, t]));
  for (const task of rows) {
    if (!task.assignees.some((a) => resourceIds.has(a.resourceId))) continue;
    let cur: Task | undefined = task;
    while (cur && !keep.has(cur.id)) {
      keep.add(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }
  return rows.filter((t) => keep.has(t.id));
}
