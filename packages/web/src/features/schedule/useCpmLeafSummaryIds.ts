import { useMemo } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import type { Task } from '@/types';

const NONE: ReadonlySet<string> = new Set();

// The server puts no cap on `id__in`, but the request line does: a proxy's usual
// 8 KB buffer holds about 200 UUIDs, so stay at half that.
const ID_CHUNK = 100;

/**
 * The critical rows that have WBS children but that CPM scheduled as leaves
 * (#5225) — e.g. a task whose only children are epics or recurring rows.
 *
 * `isSummary` is true for any WBS child, so on its own it drops those rows from a
 * critical count. The server owns the CPM leaf set (`is_cpm_rollup=false`), so
 * this asks it rather than re-deriving the set. Its structural children leave out
 * drawer subtasks, which keeps a count from reading each chain twice; `isCpmSummary`
 * (`lib/task.ts`) is the client test for whether one row can be asked about on demand,
 * where subtasks do roll up.
 *
 * Critical phases are summary rows too, so most schedules have candidates. The
 * request is limited to their ids (`id__in`) rather than paging every critical
 * leaf in the project, and is skipped when there are none. The key covers the
 * candidates and their direct children, so a child added, retyped or made recurring refetches the answer.
 */
export function useCpmLeafSummaryIds(
  projectId: string | undefined,
  tasks: Task[],
): ReadonlySet<string> {
  const { candidateIds, signature } = useMemo(() => {
    const candidates = new Set(
      tasks.filter((t) => t.isCritical && t.isSummary && !t.isSubtask).map((t) => t.id),
    );
    if (candidates.size === 0) return { candidateIds: [], signature: '' };
    const children = tasks
      .filter((t) => t.parentId != null && candidates.has(t.parentId))
      // Everything on the row that decides whether it counts as a CPM child.
      .map(
        (t) =>
          `${t.id}:${t.status}:${t.taskType ?? ''}:${String(t.hasRecurrence)}:${String(t.isSubtask)}`,
      );
    // Sorted so the request chunks and the query key ignore the row order.
    const byId = (a: string, b: string) => a.localeCompare(b);
    return {
      candidateIds: [...candidates].sort(byId),
      signature: [...candidates, ...children].sort(byId).join('|'),
    };
  }, [tasks]);

  const { data } = useQuery({
    queryKey: ['cpm-leaf-critical', projectId, signature],
    queryFn: async () => {
      const chunks: string[][] = [];
      for (let i = 0; i < candidateIds.length; i += ID_CHUNK) {
        chunks.push(candidateIds.slice(i, i + ID_CHUNK));
      }
      const pages = await Promise.all(
        chunks.map((ids) =>
          fetchAllPages<{ id: string }>('/tasks/', {
            project: projectId,
            is_critical: true,
            is_cpm_rollup: false,
            id__in: ids.join(','),
          }),
        ),
      );
      const rows = pages.flat();
      return new Set(rows.map((r) => r.id));
    },
    enabled: !!projectId && signature !== '',
    placeholderData: keepPreviousData,
  });

  return data ?? NONE;
}
