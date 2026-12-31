import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import {
  ToolbarOverflowMenu,
  type ToolbarOverflowItem,
} from '@/components/toolbar/ToolbarOverflowMenu';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { ChevronDownIcon, ChevronUpIcon, InfoIcon } from '@/components/Icons';
import type { ReactNode, RefObject } from 'react';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { useViewConfigUrl } from '@/hooks/useViewConfigUrl';
import { useProjectId } from '@/hooks/useProjectId';
import { canAuthorPlan } from '@/lib/roles';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import { useTaskDrawerStore } from '@/stores/taskDrawerStore';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useProject } from '@/hooks/useProject';
import { useDeleteUndoKey, useTaskDelete } from '@/features/taskDelete/useTaskDelete';
import { useTaskSelectionStore } from '@/stores/taskSelectionStore';
import { useWbsStore } from '@/stores/wbsStore';
import { exportTasksToCsv } from '@/utils/exportCsv';
import type { Task } from '@/types';
import { Tooltip } from '@/components/Tooltip';
import { ModeToggle } from './ModeToggle';
import { GroupBySelector } from './GroupBySelector';
import { GridEmptyState, GridFilteredEmptyState } from './GridEmptyState';
import {
  loadMode,
  saveMode,
  parseGroupBy,
  parseMode,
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
import { useMyTasksFilter } from '@/hooks/useMyTasksFilter';
import { useFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { setChangesetSurface } from '@/lib/changesetHints';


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
      selectedSize={0}
      allSelected={false}
      onSelectAll={() => {}}
      onDeleteClick={() => {}}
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
  const { deleteTasks, undo: undoDelete, isPending: isDeleting } = useTaskDelete(projectId);
  useDeleteUndoKey(projectId, undoDelete);

  const methodology = project.data?.methodology ?? 'HYBRID';
  const agileFeatures = project.data?.agile_features === true;

  // Mode + group-by are persisted per project. The first paint reads from
  // localStorage; subsequent project switches reload from that project's
  // stored value (or the methodology default). A link's `?mode=`/`?group=`
  // outranks the stored value for this visit and is never saved (#3886).
  const [searchParams, setSearchParams] = usePageSearchParams();
  const linkRef = useRef({
    projectId,
    mode: parseMode(searchParams.get('mode')),
    groupBy: parseGroupBy(searchParams.get('group')),
  });
  const [mode, setModeState] = useState<GridMode>(() => {
    if (linkRef.current.mode) return linkRef.current.mode;
    if (!projectId) return methodologyDefaultMode(methodology);
    return loadMode(projectId) ?? methodologyDefaultMode(methodology);
  });
  const [groupBy, setGroupByState] = useState<GridGroupBy>(() => {
    if (linkRef.current.groupBy) return linkRef.current.groupBy;
    if (!projectId) return 'phase';
    return loadGroupBy(projectId) ?? 'phase';
  });

  useEffect(() => {
    if (!projectId) return;
    const link = linkRef.current;
    const linked = link.projectId === projectId ? link.mode : undefined;
    setModeState(linked ?? loadMode(projectId) ?? methodologyDefaultMode(methodology));
  }, [projectId, methodology]);

  useEffect(() => {
    if (!projectId) return;
    const link = linkRef.current;
    const linked = link.projectId === projectId ? link.groupBy : undefined;
    setGroupByState(linked ?? loadGroupBy(projectId) ?? 'phase');
  }, [projectId]);

  const setMode = useCallback(
    (next: GridMode) => {
      linkRef.current.mode = undefined;
      setModeState(next);
      if (projectId) saveMode(projectId, next);
    },
    [projectId],
  );

  const setGroupBy = useCallback(
    (next: GridGroupBy) => {
      linkRef.current.groupBy = undefined;
      setGroupByState(next);
      if (projectId) saveGroupBy(projectId, next);
    },
    [projectId],
  );

  // Written only once the project is loaded (before that the mode is a guess), and only
  // when somebody chose it: an untouched visit keeps a clean address.
  const chosenMode = linkRef.current.mode ?? (projectId ? loadMode(projectId) : undefined);
  const chosenGroup = linkRef.current.groupBy ?? (projectId ? loadGroupBy(projectId) : undefined);
  useViewConfigUrl({
    mode: project.data ? (chosenMode ? mode : null) : undefined,
    group: project.data ? (mode === 'grouped' && chosenGroup ? groupBy : null) : undefined,
  });

  // The shared filter lives in the URL under the same keys as on the Board and Schedule;
  // `?task=` (the open drawer, #2031) and the flat-mode sort ride the same params object.
  // Turning Mine on or off here is remembered for the Board, which carried it in
  // (#5614). Shell v2 only: the classic board owns that preference in v1.
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  const { setEnabled: setMine } = useMyTasksFilter(projectId ?? undefined);
  const view = useViewFilters({
    projectId,
    capability: GRID_FILTERS,
    rows: tasks ?? undefined,
    onMineChange: shellV2 ? setMine : undefined,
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
  // It happens at once and is one change with one Undo; nothing asks first.
  const selectAllRef = useRef<HTMLInputElement>(null);
  // A filter leaves the selection alone, so count and delete only the rows it shows.
  // An id with no row (deleted along with its selected phase) is not on the list either.
  const selectedInView = useMemo(() => {
    const listed = new Set((tasks ?? []).map((t) => t.id));
    return [...selectedIds].filter((id) => listed.has(id) && (view.ids?.has(id) ?? true));
  }, [selectedIds, tasks, view.ids]);
  const handleDelete = useCallback(() => {
    if (selectedInView.length === 0 || isDeleting) return;
    const names = new Map((tasks ?? []).map((t) => [t.id, t.name]));
    const targets = selectedInView.map((id) => ({ id, name: names.get(id) ?? '' }));
    // The rows, and the Delete button their selection shows, are about to go. Hand
    // focus to a control that stays, or it falls to the page (rule 368).
    selectAllRef.current?.focus();
    // Rows the filter hides are not part of this delete, so they stay selected.
    const acted = new Set(selectedInView);
    const hidden = [...selectedIds].filter((id) => !acted.has(id));
    selectAll(hidden);
    // A batch can be refused in part: select again the rows that stayed.
    deleteTasks(targets, { onRefused: (ids) => selectAll([...hidden, ...ids]) });
  }, [selectedInView, selectedIds, isDeleting, tasks, deleteTasks, selectAll]);

  const deleteKeyArmed = canEdit && mode !== 'outline' && selectedInView.length > 0;
  useEffect(() => {
    if (!deleteKeyArmed) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== 'Delete' && e.key !== 'Backspace') || e.defaultPrevented) return;
      const el = e.target instanceof HTMLElement ? e.target : null;
      // Typing in a field or working in a dialog is not about the selected rows.
      if (
        el?.closest(
          'input:not([type="checkbox"]), textarea, select, [contenteditable="true"], [role="dialog"]',
        )
      ) {
        return;
      }
      e.preventDefault();
      handleDelete();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [deleteKeyArmed, handleDelete]);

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
        selectedSize={selectedInView.length}
        allSelected={selectionAllSelected || allSelected}
        onSelectAll={() => (selectionAllSelected ? clearSelection() : selectAll(allTaskIds))}
        onDeleteClick={handleDelete}
        selectAllRef={selectAllRef}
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
  selectedSize: number;
  allSelected: boolean;
  onSelectAll: () => void;
  onDeleteClick: () => void;
  /** Where focus goes when a delete removes the row or button that held it. */
  selectAllRef?: RefObject<HTMLInputElement | null>;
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
  selectedSize,
  allSelected,
  onSelectAll,
  onDeleteClick,
  selectAllRef,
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
    // contain it (`min-h-11` + `py-1`, never a fixed height) — a fixed height clamps the
    // row while the wrapped lines overflow visibly and land on top of the task list
    // below (the #1708 overlap).
    // Desktop (md:+) is one nowrap row, tall enough for the 36px Filter button.
    // Grouped mode wraps at every width: with "Group by" in the row there is no
    // room on a tablet, and the mode toggle was clipped to a sliver (#5657).
    <div
      className={`flex items-center gap-2 px-3 py-1 min-h-11 border-b border-neutral-border flex-shrink-0 flex-wrap ${mode === 'grouped' ? '' : 'md:flex-nowrap'}`}
    >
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
        // 36px (h-9) here — not 44px — because this toolbar is `flex-wrap` below
        // `md`: a 44px overlay could bleed past its own line and steal taps from
        // controls on the neighboring wrapped line. 36px still clears the 24px
        // SC 2.5.8 floor.
        <label
          className="
            relative flex items-center justify-center flex-shrink-0 cursor-pointer
            before:absolute before:left-1/2 before:top-1/2
            before:-translate-x-1/2 before:-translate-y-1/2
            before:h-9 before:w-9 before:content-[''] md:before:hidden
          "
        >
          <input
            ref={selectAllRef}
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
