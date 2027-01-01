import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWbsStore } from '@/stores/wbsStore';
import type { Task } from '@/types';
import { ancestorIdsOf } from '../unscheduledSelection';
import { openingPhaseIds } from './scheduleV2Opening';
import { useScheduleV2OpeningStore } from './scheduleV2OpeningStore';

/**
 * Applies the shell v2 opening state once per project, then leaves the folds to the reader:
 * today's phase open and the others folded or, above 1,000 tasks, only the branches that
 * hold critical work open.
 *
 * Re-applying it whenever the row count moved folded every phase the reader had opened as
 * soon as anyone added or deleted a task, and took the row just added off the list.
 *
 * Every row but the folded phases counts as open, tasks included, so a task that gains its
 * first child (an insert under it, an indent) shows that child. A row that arrives later
 * counts as open too, which is what keeps a new group's rows on screen. A plan with no
 * phases has nothing to open until the first one appears, as in the previous layout.
 *
 * Call it above anything that opens phases for a deep link: the opening replaces the set.
 *
 * @param active - Shell v2. The previous layout keeps its own rule.
 */
export function useOpeningFolds(active: boolean, projectId: string | null, tasks: Task[]): void {
  const expand = useWbsStore((s) => s.expand);
  const expandAll = useWbsStore((s) => s.expandAll);
  /** The rows already given a fold state, for the project and row count they were read at. */
  const seen = useRef<{ projectId: string | null; count: number; ids: ReadonlySet<string> }>({
    projectId: null,
    count: 0,
    ids: new Set(),
  });

  useEffect(() => {
    if (!active) return;
    const last = seen.current;
    const sameProject = last.projectId === projectId;
    if (sameProject && last.count === tasks.length) return;
    const phases = tasks.some((t) => t.isSummary);
    const ids = new Set(phases ? tasks.map((t) => t.id) : []);
    // An empty plan opens afresh when its rows arrive (a template, an import).
    if (tasks.length > 0 && phases) {
      if (!sameProject || last.count === 0) {
        const open = openingPhaseIds(tasks, new Date().toISOString().slice(0, 10));
        expandAll([...open, ...tasks.filter((t) => !t.isSummary).map((t) => t.id)]);
      } else {
        expand([...ids].filter((id) => !last.ids.has(id)));
      }
    }
    seen.current = { projectId, count: tasks.length, ids };
  }, [active, projectId, tasks, expand, expandAll]);
}

/**
 * Keeps the row the author is working on in the list: when the cursor lands on a row (a new
 * one, usually), or that row moves into a phase, the phases above it open and the ten-child
 * cap over it is lifted. Folding a phase afterwards is not undone.
 *
 * @returns `reveal(id)`, for a row created without taking the cursor (the create forms).
 */
export function useRevealRow({
  active,
  rowId,
  tasks,
  visibleTasks,
  hiddenByCap,
}: {
  active: boolean;
  /** The outline cursor's row. */
  rowId: string | null;
  tasks: Task[];
  visibleTasks: Task[];
  /** Rows the ten-child cap is hiding, per phase, in the same render as `visibleTasks`. */
  hiddenByCap: ReadonlyMap<string, number>;
}): (id: string) => void {
  const expandedIds = useWbsStore((s) => s.expandedIds);
  const expand = useWbsStore((s) => s.expand);
  const revealAll = useScheduleV2OpeningStore((s) => s.revealAll);
  const [requested, setRequested] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const place = useMemo(() => {
    if (!rowId) return null;
    // Only a phase that already holds rows: one the move itself has just made is announced
    // by ConversionNotice instead.
    const phase = tasks.find((t) => t.id === rowId)?.parentId;
    const holdsOthers = !!phase && tasks.some((t) => t.parentId === phase && t.id !== rowId);
    return holdsOthers ? `${rowId}|${phase}` : rowId;
  }, [rowId, tasks]);
  const lastPlace = useRef(place);

  useEffect(() => {
    if (!active) return;
    if (place !== lastPlace.current) {
      lastPlace.current = place;
      pending.current = rowId;
    }
    const id = requested ?? pending.current;
    // Not in the plan yet: the refetch that brings it runs this again.
    if (!id || !tasks.some((t) => t.id === id)) return;
    if (!visibleTasks.some((t) => t.id === id)) {
      const ancestors = ancestorIdsOf(tasks, [id]);
      const folded = ancestors.filter((a) => !expandedIds.has(a));
      if (folded.length > 0) {
        // The cap can only be read once the phases are open, so finish on the next run.
        expand(folded);
        return;
      }
      for (const a of ancestors) if (hiddenByCap.has(a)) revealAll(a);
    }
    if (requested) setRequested(null);
    else pending.current = null;
  }, [
    active,
    place,
    rowId,
    requested,
    tasks,
    visibleTasks,
    expandedIds,
    hiddenByCap,
    expand,
    revealAll,
  ]);

  return useCallback((id: string) => setRequested(id), []);
}
