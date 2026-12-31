import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useWbsStore } from '@/stores/wbsStore';
import type { Task } from '@/types';
import { useRecurringRowsStore } from './recurringRowsStore';
import type { RecurringGroup } from './recurringRows';
import type { FoldAllControl } from './TaskListHeader';
import { ancestorIdsOf } from './unscheduledSelection';
import { useScheduleV2OpeningStore } from './v2/scheduleV2OpeningStore';
import { COLLAPSE_ALL_ANNOUNCEMENT, EXPAND_ALL_ANNOUNCEMENT } from './wbsAnnouncement';

interface FoldAllOptions {
  allTasks: Task[];
  visibleTasks: Task[];
  summaryIds: ReadonlySet<string>;
  hiddenByCap: ReadonlyMap<string, number>;
  recurringGroups: ReadonlyMap<string, RecurringGroup>;
  /** False while the loading skeleton stands in for the rows. */
  rowsReady: boolean;
  shellV2: boolean;
  /** Shell v2's no-committed-start filter, which ignores folds. */
  noStartOnly: boolean;
  rowHeight: number;
  listRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLDivElement | null>;
  liveRef: RefObject<HTMLDivElement | null>;
}

/**
 * Folds or opens the whole Schedule outline (#5658): the header toggle and both More items.
 *
 * Never `wbsStore.collapseAll()`: non-summary rows stay in the set, so a task that gains its
 * first child afterwards still shows it. The top visible row, or its nearest listed
 * ancestor, stays at the top.
 */
export function useFoldAll({
  allTasks,
  visibleTasks,
  summaryIds,
  hiddenByCap,
  recurringGroups,
  rowsReady,
  shellV2,
  noStartOnly,
  rowHeight,
  listRef,
  canvasRef,
  liveRef,
}: FoldAllOptions) {
  const expandedIds = useWbsStore((s) => s.expandedIds);
  const expandAll = useWbsStore((s) => s.expandAll);
  const [foldSeq, setFoldSeq] = useState(0);
  /** The top visible row, then its ancestors, as they stood before the fold. */
  const anchorRef = useRef<string[]>([]);

  const setAllFolds = useCallback(
    (open: boolean) => {
      const scrolled = listRef.current?.scrollTop ?? 0;
      const top = visibleTasks[Math.floor(scrolled / rowHeight)]?.id;
      anchorRef.current = top ? [top, ...ancestorIdsOf(allTasks, [top])] : [];
      const { revealMany, clearRevealed } = useScheduleV2OpeningStore.getState();
      const series = useRecurringRowsStore.getState();
      if (open) {
        expandAll(allTasks.map((t) => t.id));
        revealMany([...summaryIds, ...hiddenByCap.keys()]);
        series.open(allTasks.flatMap((t) => t.recurrenceTemplateId ?? []));
      } else {
        expandAll(allTasks.filter((t) => !t.isSummary).map((t) => t.id));
        clearRevealed();
        series.closeAll();
      }
      setFoldSeq((n) => n + 1);
      if (liveRef.current) {
        liveRef.current.textContent = open ? EXPAND_ALL_ANNOUNCEMENT : COLLAPSE_ALL_ANNOUNCEMENT;
      }
    },
    [visibleTasks, allTasks, summaryIds, hiddenByCap, rowHeight, expandAll, listRef, liveRef],
  );

  // Both panes are written: a canvas clamped by the shorter plan would otherwise scroll
  // the list back.
  useLayoutEffect(() => {
    const chain = anchorRef.current;
    anchorRef.current = [];
    const id = chain.find((c) => visibleTasks.some((t) => t.id === c));
    if (!id) return;
    const top = visibleTasks.findIndex((t) => t.id === id) * rowHeight;
    if (listRef.current) listRef.current.scrollTop = top;
    if (canvasRef.current) canvasRef.current.scrollTop = top;
    // Once per fold: a later change to the rows must not move the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foldSeq]);

  const foldingOff = shellV2 && noStartOnly;
  const nothingToFold = !rowsReady || summaryIds.size === 0;
  const allOpen =
    hiddenByCap.size === 0 &&
    [...recurringGroups.values()].every((g) => g.isOpen) &&
    [...summaryIds].every((id) => expandedIds.has(id));
  const foldAll: FoldAllControl | undefined =
    nothingToFold
      ? undefined
      : { allOpen, disabled: foldingOff, onToggle: () => setAllFolds(!allOpen) };

  return {
    /** The header button; absent when there is nothing to fold. */
    foldAll,
    /** Both More rows are listed, and disabled. */
    foldDisabled: nothingToFold || foldingOff,
    setAllFolds,
  };
}
