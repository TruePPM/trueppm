import { useMemo } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import type { Task } from '@/types';

const NONE: ReadonlySet<string> = new Set();

/**
 * The critical rows that have WBS children but that CPM scheduled as leaves
 * (#5225) — e.g. a task whose only children are epics or recurring rows.
 *
 * `isSummary` is true for any WBS child, so on its own it drops those rows from a
 * critical count. The server owns the CPM leaf set (`is_cpm_rollup=false`), and
 * the task payload does not carry enough to re-derive it (recurring occurrences
 * are not marked), so this asks rather than guesses.
 *
 * Asks only when a critical summary row exists. The key covers those rows and
 * their direct children, so a child added, retyped or made recurring refetches the answer.
 */
export function useCpmLeafSummaryIds(
  projectId: string | undefined,
  tasks: Task[],
): ReadonlySet<string> {
  const signature = useMemo(() => {
    const candidates = new Set(
      tasks.filter((t) => t.isCritical && t.isSummary && !t.isSubtask).map((t) => t.id),
    );
    if (candidates.size === 0) return '';
    const children = tasks
      .filter((t) => t.parentId != null && candidates.has(t.parentId))
      // Everything on the row that decides whether it counts as a CPM child.
      .map(
        (t) =>
          `${t.id}:${t.status}:${t.taskType ?? ''}:${String(t.hasRecurrence)}:${String(t.isSubtask)}`,
      );
    return [...candidates, ...children].sort().join('|');
  }, [tasks]);

  const { data } = useQuery({
    queryKey: ['cpm-leaf-critical', projectId, signature],
    queryFn: async () => {
      const rows = await fetchAllPages<{ id: string }>('/tasks/', {
        project: projectId,
        is_critical: true,
        is_cpm_rollup: false,
      });
      return new Set(rows.map((r) => r.id));
    },
    enabled: !!projectId && signature !== '',
    placeholderData: keepPreviousData,
  });

  return data ?? NONE;
}
