import { useEffect, useRef, useState, useCallback } from 'react';
import {
  ToolbarOverflowMenu,
  type ToolbarOverflowItem,
} from '@/components/toolbar/ToolbarOverflowMenu';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { ChevronDownIcon, ChevronUpIcon, InfoIcon } from '@/components/Icons';
import type { ReactNode, RefObject } from 'react';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { useProjectId } from '@/hooks/useProjectId';
import { canAuthorPlan } from '@/lib/roles';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import { useTaskDrawerStore } from '@/stores/taskDrawerStore';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { QueryErrorState } from '@/components/QueryErrorState';
import { toast } from '@/components/Toast';
import { useQueryClient } from '@tanstack/react-query';
import { useProject } from '@/hooks/useProject';
import { BulkRestoreError, BulkRowRejectedError, useBulkDeleteTasks, useBulkRestoreTasks } from '@/hooks/useTaskMutations';
import { useTaskSelectionStore } from '@/stores/taskSelectionStore';
import { useWbsStore } from '@/stores/wbsStore';
import { exportTasksToCsv } from '@/utils/exportCsv';
import type { Task } from '@/types';
import { Tooltip } from '@/components/Tooltip';
import { ModeToggle } from './ModeToggle';
import { GroupBySelector } from './GroupBySelector';
import { ConfirmDeleteStrip } from './ConfirmDeleteStrip';
import { GridEmptyState, GridFilteredEmptyState } from './GridEmptyState';
import {
  loadMode,
  saveMode,
  loadGroupBy,
  saveGroupBy,
  type GridMode,
  type GridGroupBy,
} from './persistence';
import { methodologyDefaultMode } from './methodologyDefaults';
import {
  GridAddTaskModal,
  GridLoadingSkeleton,
  GridModeBody,
} from './GridViewParts';
import { awaitingFirstMatch, keepMatching } from './filters';
import { FilterBar } from '@/components/filters/shared/FilterBar';
import { GRID_FILTERS } from '@/components/filters/shared/sharedFilters';
import { useViewFilters } from '@/components/filters/shared/useViewFilters';
import { setChangesetSurface } from '@/lib/changesetHints';

type DeletePhase = 'idle' | 'confirming' | 'deleting';

/** Live-region copy for a mode switch. */
function modeSwitchAnnouncement(next: GridMode, taskCount: number, groupBy: GridGroupBy): string {
  if (next === 'flat') {
    return `Switched to flat mode. ${taskCount} task${taskCount === 1 ? '' : 's'} shown.`;
  }
  if (next === 'outline') return 'Switched to outline mode.';
  return `Switched to grouped mode. Grouped by ${groupBy}.`;
}

/**
 * The grid with no tasks at all — distinct from a filter that matched nothing.
 *
 * Keeps the toolbar mounted (with its actions inert) so the mode and grouping
 * controls do not disappear the moment a project is empty; only "Add task"
 * stays live, which is the one thing there is to do here.
 */
function EmptyGridShell({
  mode,
  groupBy,
  agileFeatures,
  filterBar,
  canEdit,
  projectId,
  isMobile,
  showAddForm,
  addFormParentId,
  onModeChange,
  onGroupByChange,
  onOpenAddForm,
  onCloseAddForm,
}: {
  mode: GridMode;
  groupBy: GridGroupBy;
  agileFeatures: boolean;
  filterBar: ReactNode;
  canEdit: boolean;
  projectId: string | null;
  isMobile: boolean;
  showAddForm: boolean;
  addFormParentId: string | null;
  onModeChange: (next: GridMode) => void;
  onGroupByChange: (next: GridGroupBy) => void;
  onOpenAddForm: () => void;
  onCloseAddForm: () => void;
}) {
  return (
  <div className="flex flex-col h-full bg-neutral-surface overflow-hidden">
    <Toolbar
      mode={mode}
      onModeChange={onModeChange}
      groupBy={groupBy}
      onGroupByChange={onGroupByChange}
      agileFeatures={agileFeatures}
      filterBar={filterBar}
      rowTotal={null}
      deletePhase="idle"
      selectedSize={0}
      allSelected={false}
      onSelectAll={() => {}}
      onDeleteClick={() => {}}
      onConfirmDelete={() => {}}
      onCancelDelete={() => {}}
      isDeleting={false}
      onAddTask={onOpenAddForm}
      onAddChild={() => {}}
      showAddChild={false}
      onExpandAll={() => {}}
      onCollapseAll={() => {}}
      onCsvExport={() => {}}
      canExport={false}
      canEdit={canEdit}
    />
    <GridEmptyState onAddTask={projectId && canEdit ? onOpenAddForm : undefined} />
    <GridAddTaskModal
      show={showAddForm}
      projectId={projectId}
      parentId={addFormParentId}
      isMobile={isMobile}
      onClose={onCloseAddForm}
    />
  </div>
  );
}

/**
 * Unified Grid view (issue #334, ADR-0053). Replaces the legacy `TaskListView`
 * (`/projects/:id/list`) and `WbsView` (`/projects/:id/wbs`) with a single
 * surface that switches between Flat / Outline / Grouped display modes via a
 * shell-level segmented control.
 *
 * Mode + group-by selection persist to localStorage per project. The default
 * mode falls back to a methodology-specific value when no persisted selection
 * exists (WATERFALL/HYBRID → outline, AGILE → flat).
 */
export function GridView() {
  const projectId = useProjectId() ?? null;
  const project = useProject(projectId);
  // Write-control gate (#2145, corrected #3034): the Grid renders the same tasks
  // as the Schedule and offers the same authoring acts (bulk delete, create), so
  // it must resolve "may this reader author" the same way — the server's
  // `can_author`, not a client-side `role >= ROLE_MEMBER`. The ordinal form was
  // wrong for the Scheduler band, which sits above Member and is refused task
  // content: the Grid's bulk delete goes to `TaskBulkView` (`IsProjectPlanAuthor`)
  // and 403s outright. Pessimistic while the project detail loads
  // (`canAuthorPlan(undefined) === false`) so Delete / select-all / create never
  // flash for a reader who turns out to lack the permission — a false affordance
  // that 403s on submit is worse than a brief absence. The server is
  // authoritative; this is the UX gate.
  // The Grid paints from the slim bootstrap (#3382), whose rows omit the custom-field
  // and annotation values a cell editor would seed from; editing waits for the full
  // rows so an editor can never commit an omitted default back over a stored value.
  const { tasks, isLoading, error, isSlim } = useScheduleTasks(undefined, {
    bootstrap: true,
  });
  const canEdit = canAuthorPlan(project.data?.can_author) && !isSlim;
  const { selectedIds, selectAll, clearSelection } = useTaskSelectionStore();
  const { setSelectedTaskId: setOutlineSelectedTaskId, selectedTaskId: outlineSelectedTaskId } =
    useWbsStore();
  const queryClient = useQueryClient();
  const bulkDelete = useBulkDeleteTasks(projectId);
  const bulkRestore = useBulkRestoreTasks(projectId);

  const methodology = project.data?.methodology ?? 'HYBRID';
  const agileFeatures = project.data?.agile_features === true;

  // Mode + group-by are persisted per project. The first paint reads from
  // localStorage; subsequent project switches reload from that project's
  // stored value (or the methodology default).
  const [mode, setModeState] = useState<GridMode>(() => {
    if (!projectId) return methodologyDefaultMode(methodology);
    return loadMode(projectId) ?? methodologyDefaultMode(methodology);
  });
  const [groupBy, setGroupByState] = useState<GridGroupBy>(() => {
    if (!projectId) return 'phase';
    return loadGroupBy(projectId) ?? 'phase';
  });

  useEffect(() => {
    if (!projectId) return;
    const persisted = loadMode(projectId);
    setModeState(persisted ?? methodologyDefaultMode(methodology));
  }, [projectId, methodology]);

  useEffect(() => {
    if (!projectId) return;
    const persisted = loadGroupBy(projectId);
    setGroupByState(persisted ?? 'phase');
  }, [projectId]);

  const setMode = useCallback(
    (next: GridMode) => {
      setModeState(next);
      if (projectId) saveMode(projectId, next);
    },
    [projectId],
  );

  const setGroupBy = useCallback(
    (next: GridGroupBy) => {
      setGroupByState(next);
      if (projectId) saveGroupBy(projectId, next);
    },
    [projectId],
  );

  // The shared filter lives in the URL under the same keys as on the Board and Schedule;
  // `?task=` (the open drawer, #2031) and the flat-mode sort ride the same params object.
  const [searchParams, setSearchParams] = usePageSearchParams();
  const view = useViewFilters({
    projectId,
    capability: GRID_FILTERS,
    rows: tasks ?? undefined,
  });
  const { overdue, leaf } = view.filters;
  // `leaf` is what a count's drill-down carries, and an outline has no rows without phases.
  const drillDown = overdue || leaf;

  // Arriving via a count's drill-down shows the counted tasks as a single clean,
  // clickable flat list rather than scattered through the outline/grouped
  // hierarchy. This is a DERIVED display override, not a persisted mode change:
  // it never touches localStorage (so it can't clobber the user's saved
  // preference — the #1691 regression note), reverts the instant the filter is
  // cleared, and yields to a deliberate in-session mode change via the toolbar.
  const [manualModeSinceDrill, setManualModeSinceDrill] = useState(false);
  useEffect(() => {
    // Reset the manual-override flag whenever the drill-down param toggles.
    setManualModeSinceDrill(false);
  }, [drillDown]);
  const effectiveMode: GridMode = drillDown && !manualModeSinceDrill ? 'flat' : mode;
  // The changeset's grouping key (ADR-1477 §3): Outline is its own surface, and
  // any mode change closes the open group.
  useEffect(() => {
    setChangesetSurface(effectiveMode === 'outline' ? 'outline' : 'grid', effectiveMode);
  }, [effectiveMode]);

  // Open a task's detail in the app-wide drawer (mounted in AppShell) when a
  // grid row is clicked — the grid otherwise had no click-through to detail.
  const openTaskDrawer = useTaskDrawerStore((s) => s.openTask);
  const drawerTask = useTaskDrawerStore((s) => s.task);
  const handleOpenDetail = useCallback(
    (task: Task) => {
      if (projectId) openTaskDrawer(task, projectId);
    },
    [openTaskDrawer, projectId],
  );

  // `?task=<id>` deep-link ⇄ open-drawer round-trip (issue #2031). On mount we
  // open the grid's app-wide drawer on the linked task once the task list loads;
  // from then on the open task id is mirrored back into the URL so a refresh or
  // link-copy round-trips. Grid is the only drawer host on this route, so there
  // is no double-open with the Schedule/Board/Sprints drawers.
  const initialGridTaskRef = useRef(searchParams.get('task'));
  const gridTaskConsumedRef = useRef(false);
  useEffect(() => {
    if (gridTaskConsumedRef.current) return;
    const id = initialGridTaskRef.current;
    if (!id) {
      gridTaskConsumedRef.current = true;
      return;
    }
    if (!projectId || !tasks || tasks.length === 0) return; // task list not loaded yet
    const match = tasks.find((t) => t.id === id);
    gridTaskConsumedRef.current = true;
    if (match) openTaskDrawer(match, projectId);
  }, [tasks, projectId, openTaskDrawer]);
  useEffect(() => {
    if (!gridTaskConsumedRef.current) return;
    setSearchParam(setSearchParams, 'task', drawerTask?.id ?? null);
  }, [drawerTask, setSearchParams]);

  // Imperative expand-all / collapse-all signal for OutlineMode.
  const [expandAllCounter, setExpandAllCounter] = useState(0);
  const [collapseAllCounter, setCollapseAllCounter] = useState(0);

  // Bulk delete — Flat / Grouped only (Outline keeps single-row select via wbsStore).
  const [deletePhase, setDeletePhase] = useState<DeletePhase>('idle');
  const handleDeleteClick = useCallback(() => {
    if (selectedIds.size === 0 || !projectId) return;
    setDeletePhase('confirming');
  }, [selectedIds, projectId]);

  /**
   * Rule 368 with a destination that does not exist yet (#3445).
   *
   * `ConfirmDeleteStrip` takes focus on mount and then removes itself — on the dwell
   * expiring, on Cancel, or on Escape — and the focused button goes with it, so focus
   * fell to `<body>` (WCAG 2.4.3). Rule 368(b) says move focus synchronously in the
   * handler before React commits, which is impossible here: the destination is the
   * bulk **Delete** button, and that button is only rendered once `deletePhase` is
   * back to `'idle'`, i.e. on the very commit that unmounts the strip. So the move is
   * armed by the handler and performed by an effect on the following commit, when the
   * ref is populated.
   *
   * The guard is the part that matters. A dwell that expires while the user has moved
   * focus somewhere else entirely — the strip pauses on focus-WITHIN, so focus outside
   * it lets the countdown run — must not yank them back to the toolbar; that is an
   * unrequested context change (WCAG 3.2). So the handoff is armed only when the focus
   * being orphaned is the strip's own (or already lost to `<body>`).
   */
  const bulkDeleteButtonRef = useRef<HTMLButtonElement>(null);
  const confirmRowRef = useRef<HTMLDivElement>(null);
  const pendingDeleteFocusRef = useRef(false);

  const handleCancelDelete = useCallback(() => {
    const active = document.activeElement;
    pendingDeleteFocusRef.current =
      active === null || active === document.body || confirmRowRef.current?.contains(active) === true;
    setDeletePhase('idle');
  }, []);

  useEffect(() => {
    if (deletePhase !== 'idle' || !pendingDeleteFocusRef.current) return;
    pendingDeleteFocusRef.current = false;
    // Absent only if the selection or the authoring right vanished under us, in
    // which case there is no undo control to hand back to and dropping to `<body>`
    // is what any other unmount here would do — no regression, just no rescue.
    bulkDeleteButtonRef.current?.focus();
  }, [deletePhase]);

  // Faithful bulk restore (#2078): each task (and its subtree/deps/assignments)
  // comes back under its original id, so the delete is genuinely undoable. Hoisted
  // out of the delete toast's `onUndo` closure to keep that handler flat.
  const handleUndoBulkDelete = useCallback(
    (ids: string[], count: number) => {
      bulkRestore.mutate(ids, {
        onSuccess: () =>
          toast.success(`${count} task${count !== 1 ? 's' : ''} restored.`),
        onError: (err) =>
          toast.error(
            err instanceof BulkRestoreError && err.restored.length > 0
              ? `Restored ${err.restored.length} of ${count} tasks — ${err.failed.length} couldn't be restored.`
              : "Couldn't restore tasks — try again.",
          ),
      });
    },
    [bulkRestore],
  );

  const handleConfirmDelete = useCallback(() => {
    const ids = [...selectedIds];
    const count = ids.length;
    setDeletePhase('deleting');
    bulkDelete.mutate(ids, {
      onSuccess: () => {
        clearSelection();
        setDeletePhase('idle');
        // The global host gives an actionable toast the long dwell and the
        // hover/focus pause (rule 378), so the Undo is not removed from under a
        // keyboard user — the same guarantees the local toast hand-rolled.
        toast.action(
          `${count} task${count !== 1 ? 's' : ''} deleted.`,
          { label: 'Undo', onClick: () => handleUndoBulkDelete(ids, count) },
          { variant: 'success' },
        );
      },
      onError: (err) => {
        setDeletePhase('idle');
        if (err instanceof BulkRowRejectedError) {
          // A 207: the other rows were deleted and only the refused ones remain.
          // The mutation's own onSuccess never ran, so refresh the list here, and
          // keep just the refused rows selected so the user sees what is left.
          void queryClient.invalidateQueries({ queryKey: ['tasks', projectId ?? undefined] });
          const refused = new Set(err.rejected.map((r) => r.id).filter((id): id is string => !!id));
          selectAll(ids.filter((id) => refused.has(id)));
          toast.error(err.message);
          return;
        }
        toast.error("Couldn't delete tasks — try again.");
      },
    });
  }, [selectedIds, bulkDelete, clearSelection, handleUndoBulkDelete, queryClient, projectId, selectAll]);

  // TaskFormModal state — opened from "+ Task" or "+ Child" toolbar buttons.
  const [showAddForm, setShowAddForm] = useState(false);
  const [addFormParentId, setAddFormParentId] = useState<string | null>(null);
  const [isMobile, setIsMobile] = useState<boolean>(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const filteredEmptyState = <GridFilteredEmptyState onClear={() => view.clearAll()} />;

  const exportFilteredTasks = useCallback(() => {
    if (!tasks) return;
    exportTasksToCsv(keepMatching(tasks, view.ids), `tasks-view-${projectId ?? 'export'}.csv`);
  }, [tasks, view.ids, projectId]);

  const allSelected = (tasks ?? []).length > 0 && (tasks ?? []).every((t) => selectedIds.has(t.id));

  // Single shell-level live region for mode-switch announcements.
  const [modeAnnouncement, setModeAnnouncement] = useState('');
  const handleModeChange = (next: GridMode) => {
    setMode(next);
    // A deliberate toolbar mode change wins over the overdue drill-down's
    // derived flat view (and persists, since the user chose it).
    setManualModeSinceDrill(true);
    setDeletePhase('idle');
    if (next !== 'outline') clearSelection();
    setModeAnnouncement(modeSwitchAnnouncement(next, tasks?.length ?? 0, groupBy));
  };

  const handleGroupByChange = (next: GridGroupBy) => {
    setGroupBy(next);
    setModeAnnouncement(
      next === 'resource'
        ? `Grouped by resource. Tasks with multiple assignees appear under each resource.`
        : `Grouped by ${next}.`,
    );
  };

  if (error) {
    return <QueryErrorState message="Couldn't load tasks." />;
  }

  if (isLoading || !tasks) {
    const skeleton = <GridLoadingSkeleton outline={effectiveMode === 'outline'} />;
    // Chips come from the URL, so they can show before any row does.
    return view.entries.length === 0 ? (
      skeleton
    ) : (
      <div className="flex h-full flex-col overflow-hidden bg-neutral-surface">
        <div className="flex min-h-11 shrink-0 items-center border-b border-neutral-border px-3 py-1">
          <FilterBar view={view} />
        </div>
        {skeleton}
      </div>
    );
  }

  if (tasks.length === 0) {
    return (
      <EmptyGridShell
        mode={effectiveMode}
        groupBy={groupBy}
        agileFeatures={agileFeatures}
        filterBar={<FilterBar view={view} />}
        canEdit={canEdit}
        projectId={projectId}
        isMobile={isMobile}
        showAddForm={showAddForm}
        addFormParentId={addFormParentId}
        onModeChange={handleModeChange}
        onGroupByChange={handleGroupByChange}
        onOpenAddForm={() => {
          setAddFormParentId(null);
          setShowAddForm(true);
        }}
        onCloseAddForm={() => {
          setShowAddForm(false);
          setAddFormParentId(null);
        }}
      />
    );
  }

  const allTaskIds = tasks.map((t) => t.id);
  const selectionAllSelected =
    allTaskIds.length > 0 && allTaskIds.every((id) => selectedIds.has(id));

  return (
    <div className="flex flex-col h-full bg-neutral-surface overflow-hidden relative">
      <Toolbar
        mode={mode}
        onModeChange={handleModeChange}
        groupBy={groupBy}
        onGroupByChange={handleGroupByChange}
        agileFeatures={agileFeatures}
        filterBar={<FilterBar view={view} />}
        rowTotal={view.status === 'idle' ? tasks.length : null}
        deletePhase={deletePhase}
        selectedSize={selectedIds.size}
        allSelected={selectionAllSelected || allSelected}
        onSelectAll={() => (selectionAllSelected ? clearSelection() : selectAll(allTaskIds))}
        onDeleteClick={handleDeleteClick}
        onConfirmDelete={handleConfirmDelete}
        onCancelDelete={handleCancelDelete}
        isDeleting={deletePhase === 'deleting'}
        deleteButtonRef={bulkDeleteButtonRef}
        confirmRowRef={confirmRowRef}
        onAddTask={() => {
          setAddFormParentId(null);
          setShowAddForm(true);
        }}
        onAddChild={() => {
          setAddFormParentId(outlineSelectedTaskId ?? null);
          setShowAddForm(true);
        }}
        showAddChild={effectiveMode === 'outline' && !!outlineSelectedTaskId}
        onExpandAll={() => setExpandAllCounter((c) => c + 1)}
        onCollapseAll={() => setCollapseAllCounter((c) => c + 1)}
        onCsvExport={exportFilteredTasks}
        canExport={view.matching > 0 && !awaitingFirstMatch(view.status)}
        canEdit={canEdit}
      />

      {awaitingFirstMatch(view.status) ? (
        <GridLoadingSkeleton outline={effectiveMode === 'outline'} />
      ) : (
        <GridModeBody
          mode={effectiveMode}
          groupBy={groupBy}
          match={view.ids}
          onClearFilters={() => view.clearAll()}
          filteredEmptyState={filteredEmptyState}
          onOpenDetail={handleOpenDetail}
          canEdit={canEdit}
          expandAllCounter={expandAllCounter}
          collapseAllCounter={collapseAllCounter}
        />
      )}

      <GridAddTaskModal
        show={showAddForm}
        projectId={projectId}
        parentId={addFormParentId}
        isMobile={isMobile}
        onClose={() => {
          setShowAddForm(false);
          setAddFormParentId(null);
          // Outline-mode "+ Child" leaves selection in place; nothing else to reset.
          if (effectiveMode !== 'outline') setOutlineSelectedTaskId(null);
        }}
      />

      {/* Shell-level live region — mode + group-by announcements. */}
      <div aria-live="polite" aria-atomic="true" className="sr-only">
        {modeAnnouncement}
      </div>

    </div>
  );
}

interface ToolbarProps {
  mode: GridMode;
  onModeChange: (next: GridMode) => void;
  groupBy: GridGroupBy;
  onGroupByChange: (next: GridGroupBy) => void;
  agileFeatures: boolean;
  /** The shared Filter control, injected so the Toolbar stays presentational. */
  filterBar: ReactNode;
  /** Row count to show while nothing filters; the filter's result line replaces it. */
  rowTotal: number | null;
  deletePhase: DeletePhase;
  selectedSize: number;
  allSelected: boolean;
  onSelectAll: () => void;
  onDeleteClick: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  isDeleting: boolean;
  /**
   * Owned by `GridView`, not by the Toolbar, because the focus handoff on
   * #3445 crosses the two branches this component returns: the confirm row is
   * what loses focus, and the bulk Delete button in the idle row is where it
   * goes — and neither exists while the other is mounted. Rule 368(c): reaching
   * a sibling's control means owning the ref at the common parent. Optional
   * because `EmptyGridShell` renders this toolbar with no selection and no
   * delete flow, so it has nothing to hand back to.
   */
  deleteButtonRef?: RefObject<HTMLButtonElement | null>;
  confirmRowRef?: RefObject<HTMLDivElement | null>;
  onAddTask: () => void;
  onAddChild: () => void;
  showAddChild: boolean;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onCsvExport: () => void;
  canExport: boolean;
  /** Member+ may author (#2145). Below it, the select-all box, bulk Delete, and
   *  the +Task / +Child create buttons are suppressed — a Viewer never sees a
   *  destructive bulk flow that 403s per task. */
  canEdit: boolean;
}

function Toolbar({
  mode,
  onModeChange,
  groupBy,
  onGroupByChange,
  agileFeatures,
  filterBar,
  rowTotal,
  deletePhase,
  selectedSize,
  allSelected,
  onSelectAll,
  onDeleteClick,
  onConfirmDelete,
  onCancelDelete,
  isDeleting,
  deleteButtonRef,
  confirmRowRef,
  onAddTask,
  onAddChild,
  showAddChild,
  onExpandAll,
  onCollapseAll,
  onCsvExport,
  canExport,
  canEdit,
}: ToolbarProps) {
  const inline = useBreakpoint() !== 'sm';
  if (deletePhase !== 'idle') {
    return (
      // `relative z-10` is what makes the buttons' 44px hit pad real (#3446): the
      // pad overhangs the row by 8px, and without a stacking context the list
      // below paints later, wins the hit test in that band, and the pad becomes
      // decoration. See the geometry comment in `ConfirmDeleteStrip`.
      <div
        ref={confirmRowRef}
        className="relative z-10 flex items-center gap-3 px-3 h-11 border-b border-neutral-border flex-shrink-0"
      >
        <ConfirmDeleteStrip
          count={selectedSize}
          isDeleting={isDeleting}
          onConfirm={onConfirmDelete}
          onCancel={onCancelDelete}
        />
      </div>
    );
  }

  // Selection exists only to feed bulk Delete, so it is gated with authoring
  // (#2145): a Viewer has nothing to do with a selection and must not reach the
  // Delete button it enables.
  const supportsBulkSelect = mode !== 'outline' && canEdit;

  // Rules 110–112 (#1710): select-all, + Child, expand/collapse and CSV are
  // secondary and fold into the overflow menu below `md`.
  const secondaryItems: ToolbarOverflowItem[] = [];
  if (supportsBulkSelect) {
    secondaryItems.push({
      kind: 'checkbox',
      id: 'select-all',
      label: 'Select all tasks',
      checked: allSelected,
      onChange: onSelectAll,
      closeOnChange: true,
    });
  }
  if (canEdit && showAddChild) {
    secondaryItems.push({
      kind: 'action',
      id: 'add-child',
      label: 'Add child task',
      onSelect: onAddChild,
    });
  }
  if (mode === 'outline') {
    secondaryItems.push(
      { kind: 'action', id: 'expand-all', label: 'Expand all', onSelect: onExpandAll },
      { kind: 'action', id: 'collapse-all', label: 'Collapse all', onSelect: onCollapseAll },
    );
  }
  secondaryItems.push({
    kind: 'action',
    id: 'csv',
    label: 'Export tasks as CSV',
    disabled: !canExport,
    onSelect: onCsvExport,
  });

  return (
    // Mobile (< md): the filter bar takes its own line, so the container must grow to
    // contain it (`min-h-9` + `py-1`) — a fixed `h-9` clamps the height while the wrapped
    // rows overflow visibly and land on top of the task list below (the #1708 overlap).
    // Desktop (md:+) is one nowrap row, tall enough for the 36px Filter button.
    <div className="flex items-center gap-2 px-3 py-1 min-h-11 border-b border-neutral-border flex-shrink-0 flex-wrap md:flex-nowrap">
      <ModeToggle mode={mode} onChange={onModeChange} />

      {mode === 'grouped' && (
        <>
          <GroupBySelector
            groupBy={groupBy}
            onChange={onGroupByChange}
            showSprint={agileFeatures}
          />
          {groupBy === 'resource' && (
            // `title` was invisible to keyboard focus and unreachable on touch
            // (#2389, rule 287). `describe={false}` because the tooltip
            // restates the `aria-label` verbatim.
            <Tooltip
              content="Tasks with multiple assignees appear under each resource"
              describe={false}
            >
              <span
                role="img"
                aria-label="Tasks with multiple assignees appear under each resource"
                className="text-neutral-text-secondary cursor-help select-none text-xs"
              >
                <InfoIcon aria-hidden="true" className="inline-block h-3.5 w-3.5 align-[-0.125em]" />
              </span>
            </Tooltip>
          )}
        </>
      )}

      <span className="hidden md:block border-r border-neutral-border h-5 mx-1" aria-hidden="true" />

      {/* Takes the row's free space, so nothing else needs a spacer. */}
      {filterBar}

      {rowTotal !== null && (
        <span className="tppm-mono shrink-0 text-xs text-neutral-text-secondary">
          {rowTotal} {rowTotal === 1 ? 'row' : 'rows'}
        </span>
      )}

      {inline && supportsBulkSelect && (
        // Same WCAG 2.5.8 treatment as the per-row select box (TaskRow): a
        // transparent centered `before:` overlay enlarges the touch hit-area
        // without resizing the 16px visual box, gated to below `md`. Capped to
        // 36px (h-9) here — not 44px — because this toolbar row is `h-9` and
        // `flex-wrap` below `md`: a 44px overlay would bleed past the line and
        // steal taps from adjacent wrapped controls. 36px still clears the 24px
        // SC 2.5.8 floor while fitting exactly within the toolbar line.
        <label
          className="
            relative flex items-center justify-center flex-shrink-0 cursor-pointer
            before:absolute before:left-1/2 before:top-1/2
            before:-translate-x-1/2 before:-translate-y-1/2
            before:h-9 before:w-9 before:content-[''] md:before:hidden
          "
        >
          <input
            type="checkbox"
            checked={allSelected}
            onChange={onSelectAll}
            aria-label={allSelected ? 'Deselect all tasks' : 'Select all tasks'}
            className="
              w-4 h-4 rounded border-neutral-border bg-transparent flex-shrink-0
              checked:bg-brand-primary checked:border-brand-primary
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none
              cursor-pointer
            "
          />
        </label>
      )}

      {supportsBulkSelect && selectedSize > 0 && (
        <>
          <span className="text-xs text-neutral-text-secondary">{selectedSize} selected</span>
          <button
            ref={deleteButtonRef}
            type="button"
            onClick={onDeleteClick}
            className="text-xs text-semantic-critical hover:underline
              focus:outline-none focus:ring-2 focus:ring-brand-primary
              focus:ring-offset-1"
          >
            Delete
          </button>
        </>
      )}

      {/* Standalone toolbar buttons use focus: (not focus-visible:) so the ring shows
          on pointer-initiated focus in Firefox/Safari (rule 214, WCAG 2.4.7). The
          select-all checkbox keeps focus-visible: as a form field. */}
      {canEdit && (
        <button
          type="button"
          onClick={onAddTask}
          className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary
            border border-neutral-border rounded h-7 px-3
            focus:outline-none focus:ring-2 focus:ring-brand-primary
            focus:ring-offset-1"
        >
          + Task
        </button>
      )}

      {inline && canEdit && showAddChild && (
        <button
          type="button"
          onClick={onAddChild}
          aria-label="Add child task under selected"
          className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary
            border border-neutral-border rounded h-7 px-3
            focus:outline-none focus:ring-2 focus:ring-brand-primary
            focus:ring-offset-1"
        >
          + Child
        </button>
      )}

      {inline && mode === 'outline' && (
        <>
          {/* Icon-only (chevrons): `Tooltip` surfaces the existing `aria-label` to a
              sighted hover/focus/touch user (#2454, rule 287); `describe={false}`
              since the tooltip would otherwise restate the label verbatim. */}
          <Tooltip content="Expand all" describe={false}>
            <button
              type="button"
              onClick={onExpandAll}
              aria-label="Expand all"
              className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary
                border border-neutral-border rounded h-7 px-3
                focus:outline-none focus:ring-2 focus:ring-brand-primary
                focus:ring-offset-1"
            >
              <ChevronDownIcon aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip content="Collapse all" describe={false}>
            <button
              type="button"
              onClick={onCollapseAll}
              aria-label="Collapse all"
              className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary
                border border-neutral-border rounded h-7 px-3
                focus:outline-none focus:ring-2 focus:ring-brand-primary
                focus:ring-offset-1"
            >
              <ChevronUpIcon aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
        </>
      )}

      {inline ? (
        <button
          type="button"
          onClick={onCsvExport}
          disabled={!canExport}
          aria-label="Export tasks as CSV"
          className="
            text-xs text-neutral-text-secondary border border-neutral-border rounded
            h-7 px-3 hover:text-neutral-text-primary hover:border-neutral-text-secondary
            disabled:text-neutral-text-disabled disabled:cursor-not-allowed
            disabled:hover:text-neutral-text-disabled disabled:hover:border-neutral-border
            focus:outline-none focus:ring-2 focus:ring-brand-primary
            focus:ring-offset-1 transition-colors
          "
        >
          CSV
        </button>
      ) : (
        <ToolbarOverflowMenu triggerAriaLabel="Grid secondary controls" items={secondaryItems} />
      )}
    </div>
  );
}
