import { TASKS_LOADING_REFUSAL } from '@/features/schedule/linksState';
import { ScheduleLoadingNotice } from '@/features/schedule/ScheduleLoadingNotice';
import { commitTaskName } from '@/lib/fieldWrites';
import { useEffect, useCallback, useState, useMemo, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
  sortableKeyboardCoordinates,
} from '@dnd-kit/sortable';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useUpdateTask, useReorderTasks, useIndentTask, useOutdentTask, useReparentTask } from '@/hooks/useTaskMutations';
import { useWbsStore } from '@/stores/wbsStore';
import { useProjectId } from '@/hooks/useProjectId';
import { buildWbsTree, flattenVisible, collectAllIds } from './buildWbsTree';
import { OutlineRow } from './OutlineRow';
import { formatPredecessors } from './formatPredecessor';
import { GridFilteredEmptyState } from './GridEmptyState';
import { taskDndAnnouncements } from '@/lib/dndAnnouncements';
import { linkRefusalMessage } from '@/hooks/restoreRefusal';
import type { Task } from '@/types';
import type { GridMatch } from './filters';

interface OutlineModeProps {
  /** Ids that survive the shared filter; null when nothing is filtering. */
  match: GridMatch;
  onClearFilters: () => void;
  /** Overrides the default filtered-empty state — the Grid supplies one
   *  carrying the multi-facet diagnosis (#2387). */
  filteredEmptyState?: ReactNode;
  /** Imperative trigger for "Expand all" — increments to force expand. */
  expandAllCounter: number;
  /** Imperative trigger for "Collapse all". */
  collapseAllCounter: number;
  /** Delete one row and everything under it. Absent when the viewer may not author. */
  onDelete?: (task: Task) => void;
}

/**
 * Order sibling tasks by their dotted WBS code, comparing segment by segment
 * numerically ("1.2" before "1.10"). Shared by drag-reorder and keyboard-move
 * so both produce the identical sibling ordering.
 */
function compareTasksByWbs(a: Task, b: Task): number {
  const aParts = (a.wbs || '0').split('.').map(Number);
  const bParts = (b.wbs || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
    const diff = (aParts[i] ?? 0) - (bParts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Outline mode adapter — tree view with drag-to-reparent, indent/outdent,
 * and predecessors column. Mirrors the legacy `WbsView` body without its
 * toolbar (the shell now owns toolbar chrome).
 *
 * Filters applied: a task is visible if it matches OR has a matching
 * descendant. Ancestors of matches stay visible to preserve tree integrity.
 */
export function OutlineMode({
  match, onClearFilters, expandAllCounter, collapseAllCounter, filteredEmptyState, onDelete,
}: OutlineModeProps) {
  const projectId = useProjectId() ?? null;
  const { tasks, links, linksStatus, retryLinks, isSlim } = useScheduleTasks(undefined, { bootstrap: true });

  const predecessorTextById = useMemo(() => {
    if (!tasks || !links) return new Map<string, string>();
    const wbsById = new Map(tasks.map((t) => [t.id, t.wbs]));
    const bySuccessor = new Map<string, typeof links>();
    for (const link of links) {
      const list = bySuccessor.get(link.targetId) ?? [];
      list.push(link);
      bySuccessor.set(link.targetId, list);
    }
    const result = new Map<string, string>();
    for (const task of tasks) {
      const incoming = bySuccessor.get(task.id) ?? [];
      const preds = incoming.map((l) => ({
        wbs: wbsById.get(l.sourceId) ?? '?',
        type: l.type,
        lagDays: l.lag,
      }));
      result.set(task.id, formatPredecessors(preds));
    }
    return result;
  }, [tasks, links]);

  const { expandedIds, toggle, expandAll, collapseAll, selectedTaskId, setSelectedTaskId } = useWbsStore();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const updateTask = useUpdateTask();
  const reorderTasks = useReorderTasks(projectId);
  const indentTask = useIndentTask(projectId);
  const outdentTask = useOutdentTask(projectId);
  const reparentTask = useReparentTask(projectId);
  // Slim rows (#3382) carry no edit verdict: every write waits for the full rows.
  const refuseWhileSlim = useCallback(() => {
    if (isSlim) setLiveAnnouncement(TASKS_LOADING_REFUSAL);
    return isSlim;
  }, [isSlim]);
  const [reparentTargetId, setReparentTargetId] = useState<string | null>(null);

  // Name the dragged task on pickup/cancel instead of dnd-kit's raw-UUID
  // default (#2203); the semantic move outcome is announced via liveAnnouncement.
  const dndAnnouncements = useMemo(() => taskDndAnnouncements(tasks), [tasks]);

  // Filter tasks down to matches + their ancestors so the tree stays valid
  // even when a leaf matches but its parent doesn't.
  const visibleTasks = useMemo(() => {
    const base = tasks ?? [];
    if (match === null) return base;
    const byId = new Map(base.map((t) => [t.id, t]));
    const keep = new Set<string>();
    for (const task of base) {
      if (match.has(task.id)) {
        let current: Task | undefined = task;
        while (current) {
          if (keep.has(current.id)) break;
          keep.add(current.id);
          current = current.parentId ? byId.get(current.parentId) : undefined;
        }
      }
    }
    return base.filter((t) => keep.has(t.id));
  }, [tasks, match]);

  // Expand all root-level summaries on first load.
  useEffect(() => {
    if (!tasks) return;
    const tree = buildWbsTree(tasks);
    const summaryIds = tree.filter((n) => n.task.isSummary).map((n) => n.task.id);
    if (summaryIds.length > 0) expandAll(summaryIds);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks?.length]);

  // Imperative expand-all / collapse-all from the toolbar.
  useEffect(() => {
    if (!tasks || expandAllCounter === 0) return;
    const tree = buildWbsTree(tasks);
    expandAll(collectAllIds(tree));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandAllCounter]);
  useEffect(() => {
    if (collapseAllCounter === 0) return;
    collapseAll();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapseAllCounter]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      const { active, over } = event;
      if (!over || !tasks) {
        if (reparentTargetId !== null) setReparentTargetId(null);
        return;
      }
      const activeTask = tasks.find((t) => t.id === active.id);
      const overTask = tasks.find((t) => t.id === over.id);
      const isReparent =
        activeTask &&
        overTask &&
        overTask.isSummary &&
        overTask.id !== activeTask.id &&
        overTask.id !== activeTask.parentId;
      const nextTargetId = isReparent ? overTask.id : null;
      if (nextTargetId !== reparentTargetId) {
        setReparentTargetId(nextTargetId);
        if (nextTargetId && activeTask && overTask) {
          setLiveAnnouncement(`${activeTask.name} will become child of ${overTask.name}`);
        }
      }
    },
    [tasks, reparentTargetId],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setReparentTargetId(null);
      const { active, over } = event;
      if (!over || active.id === over.id || !tasks || refuseWhileSlim()) return;

      const activeTask = tasks.find((t) => t.id === active.id);
      const overTask = tasks.find((t) => t.id === over.id);
      if (!activeTask || !overTask) return;

      if (overTask.isSummary && overTask.id !== activeTask.parentId) {
        if (!projectId) return;
        reparentTask.mutate(
          { taskId: activeTask.id, newParentId: overTask.id },
          {
            onSuccess: (data) => {
              const warning = data.warning === 'has_assignments'
                ? ' — warning: new parent had resource assignments'
                : '';
              setLiveAnnouncement(
                `${activeTask.name} moved under ${overTask.name}${warning}`,
              );
            },
            onError: (error) =>
              setLiveAnnouncement(
                linkRefusalMessage(error) ??
                  `Couldn't move ${activeTask.name} under ${overTask.name}`,
              ),
          },
        );
        return;
      }

      if (activeTask.parentId !== overTask.parentId) return;

      const siblings = tasks
        .filter((t) => t.parentId === activeTask.parentId)
        .sort(compareTasksByWbs);

      const oldIndex = siblings.findIndex((t) => t.id === active.id);
      const newIndex = siblings.findIndex((t) => t.id === over.id);
      if (oldIndex === newIndex) return;

      const reordered = [...siblings];
      reordered.splice(oldIndex, 1);
      reordered.splice(newIndex, 0, activeTask);

      setLiveAnnouncement(
        `${activeTask.name} moved to position ${newIndex + 1} under ${activeTask.parentId ? tasks.find((t) => t.id === activeTask.parentId)?.name ?? 'root' : 'root'}`,
      );

      const parentTask = activeTask.parentId ? tasks.find((t) => t.id === activeTask.parentId) : null;
      const parent_path = parentTask?.wbs ?? '';

      if (projectId) {
        reorderTasks.mutate({ parent_path, ordered_ids: reordered.map((t) => t.id) });
      }
    },
    [refuseWhileSlim, tasks, projectId, reorderTasks, reparentTask],
  );

  const handleRename = useCallback(
    (task: Task, newName: string) => {
      setRenamingId(null);
      if (projectId) commitTaskName(updateTask.mutate, task, projectId, newName);
    },
    [projectId, updateTask],
  );

  // Indent/outdent are bound to Alt+ArrowRight / Alt+ArrowLeft (mirroring the
  // Alt+ArrowUp/Down move bindings below), NOT Tab. Binding these to Tab created
  // a WCAG 2.1.2 keyboard trap — every Tab was intercepted and preventDefault'd,
  // so a keyboard user could never leave the treegrid, and each escape attempt
  // fired a WBS mutation (#2192). Plain Tab now falls through untouched.
  const handleIndentOutdent = useCallback(
    (key: 'ArrowLeft' | 'ArrowRight') => {
      if (!selectedTaskId) return;
      if (key === 'ArrowLeft') {
        outdentTask.mutate(selectedTaskId, {
          onSuccess: (data) => {
            const warning = data.warning === 'has_assignments'
              ? ' — warning: task had resource assignments'
              : '';
            setLiveAnnouncement(`Task outdented${warning}`);
          },
          onError: (error) =>
            setLiveAnnouncement(linkRefusalMessage(error) ?? 'Cannot outdent this task'),
        });
      } else {
        indentTask.mutate(selectedTaskId, {
          onSuccess: (data) => {
            const warning = data.warning === 'has_assignments'
              ? ' — warning: parent task had resource assignments'
              : '';
            setLiveAnnouncement(`Task indented${warning}`);
          },
          onError: (error) =>
            setLiveAnnouncement(linkRefusalMessage(error) ?? 'Cannot indent this task'),
        });
      }
    },
    [selectedTaskId, indentTask, outdentTask],
  );

  const handleSiblingMove = useCallback(
    (key: 'ArrowUp' | 'ArrowDown', visible: ReturnType<typeof flattenVisible>, currentIdx: number) => {
      if (!tasks || !selectedTaskId || currentIdx === -1) return;
      const currentTask = visible[currentIdx].task;
      const siblings = tasks
        .filter((t) => t.parentId === currentTask.parentId)
        .sort(compareTasksByWbs);
      const sibIdx = siblings.findIndex((t) => t.id === selectedTaskId);
      const newIdx = key === 'ArrowUp' ? sibIdx - 1 : sibIdx + 1;
      if (newIdx < 0 || newIdx >= siblings.length) return;

      const reordered = [...siblings];
      reordered.splice(sibIdx, 1);
      reordered.splice(newIdx, 0, currentTask);

      const parentTask = currentTask.parentId
        ? tasks.find((t) => t.id === currentTask.parentId)
        : null;
      const parent_path = parentTask?.wbs ?? '';

      if (projectId) {
        reorderTasks.mutate(
          { parent_path, ordered_ids: reordered.map((t) => t.id) },
          { onSuccess: () => setLiveAnnouncement(`${currentTask.name} moved ${key === 'ArrowUp' ? 'up' : 'down'}`) },
        );
      }
    },
    [tasks, selectedTaskId, projectId, reorderTasks],
  );

  const handleNavigate = useCallback(
    (key: 'ArrowUp' | 'ArrowDown', visible: ReturnType<typeof flattenVisible>, currentIdx: number) => {
      const newIdx = key === 'ArrowUp'
        ? Math.max(0, currentIdx - 1)
        : Math.min(visible.length - 1, currentIdx + 1);
      const newTask = visible[newIdx];
      if (newTask) {
        setSelectedTaskId(newTask.task.id);
        const row = document.querySelector<HTMLElement>(`[data-task-id="${newTask.task.id}"]`);
        row?.focus();
      }
    },
    [setSelectedTaskId],
  );

  const handleDeleteKey = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>, visible: ReturnType<typeof flattenVisible>) => {
      // The row that holds focus, which Tab can reach before anything is selected.
      const row = (e.target as HTMLElement).closest('[data-task-id]');
      const idx = visible.findIndex((n) => n.task.id === row?.getAttribute('data-task-id'));
      if (idx === -1) return;
      e.preventDefault();
      // A held key would go on to delete the rows focus lands on next.
      if (e.repeat || refuseWhileSlim() || !onDelete) return;
      const { task, depth } = visible[idx];
      // Its subtree goes too, so focus moves past it, or back to the row above. Left on a
      // row that is about to unmount, focus would fall to the page (rule 368).
      const after = visible.findIndex((n, i) => i > idx && n.depth <= depth);
      const next = visible[after === -1 ? idx - 1 : after]?.task.id ?? null;
      setSelectedTaskId(next);
      if (next) document.querySelector<HTMLElement>(`[data-task-id="${next}"]`)?.focus();
      onDelete(task);
    },
    [onDelete, refuseWhileSlim, setSelectedTaskId],
  );

  const handleTreeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!tasks || renamingId) return;

      const tree = buildWbsTree(visibleTasks);
      const visible = flattenVisible(tree, expandedIds);
      const currentIdx = visible.findIndex((n) => n.task.id === selectedTaskId);

      if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.altKey) {
        e.preventDefault();
        if (!refuseWhileSlim()) handleIndentOutdent(e.key);
        return;
      }

      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.altKey) {
        e.preventDefault();
        if (!refuseWhileSlim()) handleSiblingMove(e.key, visible, currentIdx);
        return;
      }

      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        handleNavigate(e.key, visible, currentIdx);
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') handleDeleteKey(e, visible);
    },
    [tasks, visibleTasks, renamingId, expandedIds, selectedTaskId,
      handleIndentOutdent, handleSiblingMove, handleNavigate, handleDeleteKey, refuseWhileSlim],
  );

  if (visibleTasks.length === 0 && match !== null) {
    return filteredEmptyState ?? <GridFilteredEmptyState onClear={onClearFilters} />;
  }

  const tree = buildWbsTree(visibleTasks);
  const visible = flattenVisible(tree, expandedIds);
  const sortableIds = visible.map((n) => n.task.id);
  // Drives the roving-tabindex entry point: if no visible row is selected, the
  // first row becomes tabbable so the tree is keyboard-reachable on first Tab
  // (#2204). A selection that scrolled out of view (collapsed ancestor) counts
  // as "no visible selection", so the entry point falls back to the first row.
  const hasSelection = visible.some((n) => n.task.id === selectedTaskId);

  return (
    <>
      {/* Mounted throughout so the failure is announced; the rows say "Loading…" themselves. */}
      <ScheduleLoadingNotice
        slim={false}
        linksState={linksStatus === 'error' ? 'error' : 'ready'}
        onRetryLinks={retryLinks}
      />
      <div
        className="hidden md:flex items-center h-9 border-b border-neutral-border px-2 flex-shrink-0
          bg-neutral-surface-sunken tppm-mono text-xs font-semibold tracking-widest uppercase
          text-neutral-text-secondary"
        aria-hidden="true"
      >
        {/* Deliberately NOT given the rule-287 `Tooltip` treatment its Flat/Grouped
            siblings get: this row is `aria-hidden`, and a tooltip trigger is a tab
            stop, which would put focusable content inside a hidden subtree. The
            same abbreviations are explained on the Flat and Grouped headers, and
            this outline's tree rows carry their own accessible names. */}
        <span className="w-4 flex-shrink-0" />
        <span className="w-4 flex-shrink-0" />
        <span className="w-14 flex-shrink-0 text-right pr-3">WBS</span>
        <span className="flex-1 min-w-0">Name</span>
        <span className="w-16 flex-shrink-0 text-center">Owner</span>
        <span className="w-24 flex-shrink-0 pr-2">% Done</span>
        <span className="w-20 flex-shrink-0 text-right pr-2">Start</span>
        <span className="w-20 flex-shrink-0 text-right pr-2">Finish</span>
        <span className="w-10 flex-shrink-0 text-right">Dur</span>
        <span className="w-36 flex-shrink-0 pl-2">Predecessors</span>
      </div>

      <p id="outline-tree-keys" className="sr-only">
        Use up and down arrows to move between tasks. Hold Alt with the arrow keys to
        reorganize the selected task: Alt plus Right indents it, Alt plus Left outdents it,
        Alt plus Up or Down moves it among its siblings.
        {onDelete ? ' Delete removes the task and everything under it, and can be undone.' : ''}
      </p>
      {/* `DndContext` renders its own `role="status"` live region as a literal DOM
          child alongside whatever it wraps (dnd-kit's `Accessibility` component,
          not a portal) — with the treegrid div as `DndContext`'s child, that live
          region landed INSIDE `role="treegrid"`, which `aria-required-children`
          rejects (a treegrid may only contain rows/rowgroups). `DndContext` now
          wraps the treegrid div instead of the reverse, so the live region is a
          SIBLING of it — same fix shape as the Schedule listbox (#2618). */}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        accessibility={{ announcements: dndAnnouncements }}
        onDragOver={handleDragOver}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setReparentTargetId(null)}
      >
        {/* eslint-disable-next-line jsx-a11y/interactive-supports-focus -- roving tabindex on rows */}
        <div
          role="treegrid"
          aria-label="Outline task tree"
          aria-describedby="outline-tree-keys"
          className="flex-1 overflow-y-auto"
          onKeyDown={handleTreeKeyDown}
        >
          <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
            {visible.map((node, index) => (
              <OutlineRow
                key={node.task.id}
                node={node}
                isExpanded={expandedIds.has(node.task.id)}
                isRenaming={renamingId === node.task.id}
                isSelected={selectedTaskId === node.task.id}
                isReparentTarget={reparentTargetId === node.task.id}
                isFirst={index === 0}
                hasSelection={hasSelection}
                predecessorText={
                  linksStatus === 'error'
                    ? 'Unavailable'
                    : linksStatus === 'loading'
                      ? 'Loading\u2026'
                      : (predecessorTextById.get(node.task.id) ?? '')
                }
                onToggle={() => toggle(node.task.id)}
                onSelect={() => setSelectedTaskId(node.task.id)}
                onStartRename={() => {
                  if (!refuseWhileSlim()) setRenamingId(node.task.id);
                }}
                onRename={(name) => handleRename(node.task, name)}
                onCancelRename={() => setRenamingId(null)}
              />
            ))}
          </SortableContext>
        </div>
      </DndContext>

      {/* Render the message as text content, not an aria-label: aria-label
          mutations on an empty live node are not reliably spoken (#2203).
          Matches the working pattern in GridView. */}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </div>
    </>
  );
}
