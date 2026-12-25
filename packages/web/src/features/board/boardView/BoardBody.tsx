import type { CSSProperties, ReactNode } from 'react';
import type { Task, TaskStatus } from '@/types';
import type { BoardDensity, EvmMode, BoardCardScopeActions } from '../BoardCard';
import type { ProjectCustomField } from '@/hooks/useProjectCustomFields';
import type { BacklogDensity, BoardLayoutVariant } from '@/hooks/useBoardToolbarPrefs';
import { BacklogBand, type FileUnderTarget } from '../BacklogBand';
import type { BoardCadence } from '@/types';
import { BacklogDrawer } from '../BacklogDrawer';
import { MobileBacklogNotice } from '../MobileBacklogNotice';
import { QueueLayout } from '../QueueLayout';
import { MobileBoard } from './MobileBoard';
import { SprintPanel } from '../SprintPanel';
import { FlowAnalyticsPanel } from '../FlowAnalyticsPanel';
import { BoardColumnHeaderRow, type HeaderColumn } from './BoardColumnHeaderRow';

/**
 * Reduce a track list back to one entry per status, keeping the first track of
 * each (#2967). Surfaces that are status-level by nature — the mobile snap
 * board, the card's "Move to…" menu — must not see one entry per named lane.
 */
function statusColumns<T extends { status: TaskStatus }>(tracks: T[]): T[] {
  const seen = new Set<TaskStatus>();
  return tracks.filter((t) => {
    if (seen.has(t.status)) return false;
    seen.add(t.status);
    return true;
  });
}
import {
  BoardPhaseLanes,
  type LaneShape,
  type MineElsewhere,
  type SprintScope,
} from './BoardPhaseLanes';

interface BoardBodyProps {
  projectId: string;
  /** Facets are active but nothing matched — the zero-match state supersedes the body. */
  facetZeroMatch: boolean;
  effectiveLayout: BoardLayoutVariant;
  isMobile: boolean;
  /** Switch to the Queue layout — the phone's way back to the backlog (#4305). */
  onSwitchToQueue: () => void;
  /** Board tracks in display order (#2967) — one per status column, or one per
   *  named lane of it. Status-level surfaces (the mobile snap board, the
   *  card menu) reduce this back to statuses themselves. */
  columns: (HeaderColumn & { color: string | null; slaDays?: number; laneKey?: string | null })[];
  methodology: 'WATERFALL' | 'AGILE' | 'HYBRID' | undefined;
  boardCadence: BoardCadence | undefined;

  // Queue layout
  queueTasks: Task[];
  /** The project's tasks before any lens; tells a filtered queue from an empty one. */
  allTasks: Task[];
  phaseNameFor: (parentId: string | null) => string;
  phaseColorFor: (parentId: string | null) => string;
  canReorder: boolean;
  onReorderGroup: (entries: { id: string; serverVersion: number }[]) => void;

  // Backlog rail / drawer
  backlogTasks: Task[];
  isDragActive: boolean;
  isBacklogOver: boolean;
  backlogDensity: BacklogDensity;
  onSchedule?: (task: Task, trigger: HTMLElement) => void;
  onQuickCapture?: (name: string, opts?: { onError?: () => void }) => void;
  isQuickCapturePending: boolean;
  fileUnderTargets: FileUnderTarget[];
  onFileUnder?: (task: Task, targetId: string) => void;
  onOpenCommandPalette: () => void;

  // Mobile snap board
  mobileTasksByStatus: Record<TaskStatus, Task[]>;
  onActiveStatusChange: (status: TaskStatus) => void;

  // Shared card wiring
  density: BoardDensity;
  onMenuMove: (task: Task, newStatus: TaskStatus) => void;
  focusedCardId: string | null;
  onCardFocus: (taskId: string, trackKey: string, phaseId: string) => void;
  onShowDeps: (task: Task) => void;
  onShowRisks: (task: Task) => void;
  onCardClick: (task: Task, anchor: HTMLElement) => void;
  showEvm: EvmMode;
  showCost: boolean;
  cardCustomFieldDefs: ProjectCustomField[];
  /** Board-wide readiness-chip gate (#2430). */
  showReadiness: boolean;
  scopeActions: BoardCardScopeActions;
  readOnly: boolean;
  /** Gates the mobile empty-column "tap Add task" copy. */
  canCompose: boolean;
  facetMatchIds: Set<string> | null;

  // Desktop grid chrome
  setBoardScrollEl: (el: HTMLDivElement | null) => void;
  isBoardPanArmed: boolean;
  isBoardPanning: boolean;
  zoomVars: CSSProperties;
  hasScrollBelow: boolean;
  hasScrollRight: boolean;
  collapsedColumns: Set<TaskStatus>;
  columnWidths: Record<string, number>;
  totalByStatus: Record<TaskStatus, number>;
  /** Board-wide count per track key; undefined on an unladen board (#2967). */
  totalByTrack?: Record<string, number>;
  myCountByStatus: Record<TaskStatus, number>;
  showWip: boolean;
  wipTrendSeriesByStatus: Partial<Record<TaskStatus, number[]>>;
  onToggleColumn: (status: TaskStatus) => void;
  onResizeColumn: (trackKey: string, px: number) => void;

  // Lanes
  lanes: LaneShape[];
  renderLane: (lane: LaneShape) => ReactNode;
  mineActive: boolean;
  onShowAllTasks: () => void;
  /**
   * The desktop "No lanes yet" empty-board CTA.
   *
   * It used to be the same `onAddTask` prop the mobile FAB was wired to, which
   * is why it created into `mobileActiveStatus` — a value a phone scroll set.
   * #2952 split them: once the FAB started opening a `md:hidden` compose bar,
   * one shared handler would have had this desktop button open a control that
   * cannot render. The FAB is wired directly in `BoardView` and no longer
   * passes through here at all.
   */
  onAddTaskEmptyBoard: () => void;
  /** A lens other than "My tasks" hid every lane (drives the filtered-empty state). */
  lanesFiltered: boolean;
  /**
   * A lens other than "My tasks" is on. Unlike `lanesFiltered` it does not depend on
   * the desktop grouping having lanes, so the queue and phone layouts can use it.
   */
  lensActive: boolean;
  onClearFilters: () => void;
  /** No lanes because every card in scope is in the backlog; see `EmptyLanes`. */
  backlogOnly: boolean;
  /** The board is sprint-scoped and the sprint holds no tasks; see `EmptyLanes`. */
  sprintScope?: SprintScope | null;
  /** The user's own tasks in the backlog or another iteration; see `EmptyLanes`. */
  mineElsewhere?: MineElsewhere | null;
  /** Per status, cards the selected iteration leaves out; see `MobileBoard`. */
  sprintHiddenByStatus?: Partial<Record<TaskStatus, number>>;
  /** Absent when the project has no rows at all. */
  onOpenSchedule?: () => void;
}

/**
 * The board body: the backlog surface (rail | drawer | queue) plus the scrolling
 * phase grid. The rail sits left of the grid (flex-row); the drawer sits above
 * it (flex-col, full width); the queue replaces both. Layout is persisted via
 * `useBoardToolbarPrefs` (ADR-0057 / epic #361).
 */
export function BoardBody(props: BoardBodyProps) {
  const {
    projectId,
    facetZeroMatch,
    effectiveLayout,
    isMobile,
    onSwitchToQueue,
    columns: COLUMNS,
    methodology,
    boardCadence,
    queueTasks,
    allTasks,
    phaseNameFor,
    phaseColorFor,
    canReorder,
    onReorderGroup,
    backlogTasks,
    isDragActive,
    isBacklogOver,
    backlogDensity,
    onSchedule,
    onQuickCapture,
    isQuickCapturePending,
    fileUnderTargets,
    onFileUnder,
    onOpenCommandPalette,
    mobileTasksByStatus,
    onActiveStatusChange,
    density,
    onMenuMove,
    focusedCardId,
    onCardFocus,
    onShowDeps,
    onShowRisks,
    onCardClick,
    showEvm,
    showCost,
    cardCustomFieldDefs,
    showReadiness,
    scopeActions,
    readOnly,
    canCompose,
    facetMatchIds,
    setBoardScrollEl,
    isBoardPanArmed,
    isBoardPanning,
    zoomVars,
    hasScrollBelow,
    hasScrollRight,
    collapsedColumns,
    columnWidths,
    totalByStatus,
    totalByTrack,
    myCountByStatus,
    showWip,
    wipTrendSeriesByStatus,
    onToggleColumn,
    onResizeColumn,
    lanes,
    renderLane,
    mineActive,
    onShowAllTasks,
    onAddTaskEmptyBoard,
    lanesFiltered,
    lensActive,
    onClearFilters,
    backlogOnly,
    sprintScope,
    mineElsewhere,
    sprintHiddenByStatus,
    onOpenSchedule,
  } = props;
  return (
    <>
      {/* Body — backlog surface (rail | drawer | queue) + scrolling phase
          grid. The rail sits left of the grid (flex-row); the drawer sits
          above it (flex-col, full width); the queue replaces both.
          Layout is persisted via `useBoardToolbarPrefs` (ADR-0057 / epic #361). */}
      {!facetZeroMatch && effectiveLayout === 'queue' && (
        <QueueLayout
          tasks={queueTasks}
          allTasks={allTasks}
          lensActive={lensActive}
          onClearFilters={onClearFilters}
          onShowAllTasks={onShowAllTasks}
          phaseNameFor={phaseNameFor}
          phaseColorFor={phaseColorFor}
          focusedCardId={focusedCardId}
          onCardFocus={onCardFocus}
          onCardClick={onCardClick}
          canReorder={canReorder}
          onReorderGroup={onReorderGroup}
          header={
            projectId ? (
              <SprintPanel
                projectId={projectId}
                methodology={methodology}
                boardCadence={boardCadence}
              />
            ) : null
          }
        />
      )}
      {/* `!isMobile` (#4248): BacklogDrawer is a `flex-shrink-0` block with no
          scroller of its own, stacked in the same flex column as the mobile
          snap board below. With enough backlog cards its natural height alone
          exceeded a phone viewport and pushed the entire MobileBoard — every
          status column — past the fold of this container's `overflow-hidden`,
          with no scroll affordance to reach it: not a FAB-overlap case, a
          total-loss one. The rail's BacklogBand was already confined to
          `BoardDesktopGrid`, which only renders `!isMobile`; the drawer had no
          equivalent gate even though the comment below already claimed one. */}
      {effectiveLayout === 'drawer' && !isMobile && (
        <BacklogDrawer
          tasks={backlogTasks}
          isDragActive={isDragActive}
          isOver={isBacklogOver}
          density={backlogDensity}
          phaseColorFor={phaseColorFor}
          onCardFocus={onCardFocus}
          onCardClick={onCardClick}
          readOnly={readOnly}
        />
      )}
      {/* Mobile snap-scroll board (v3 case 8). On phones the phase ×
          status grid is unreadable, so each status column becomes a
          full-width snap page with a dot-strip nav. Gated behind `isMobile`
          so the desktop layout below is unchanged. The backlog band/drawer
          is suppressed here — the FAB + card menus cover capture/move on a
          phone, and the strip owns the horizontal axis. Queue layout keeps
          its own (already mobile-friendly) flat list above. */}
      {!facetZeroMatch && effectiveLayout !== 'queue' && isMobile && (
        <MobileBacklogNotice count={backlogTasks.length} onSwitchToQueue={onSwitchToQueue} />
      )}
      {!facetZeroMatch && effectiveLayout !== 'queue' && isMobile && (
        <MobileBoard
          // The phone board is a per-STATUS snap page; named lanes (#2967) are a
          // desktop-grid subdivision, so the track list collapses back to one
          // entry per status here rather than paging through lanes.
          columns={statusColumns(COLUMNS)}
          tasksByStatus={mobileTasksByStatus}
          totalByStatus={totalByStatus}
          lensActive={lensActive}
          onClearFilters={onClearFilters}
          density={density}
          onMenuMove={onMenuMove}
          focusedCardId={focusedCardId}
          onCardFocus={onCardFocus}
          onShowDeps={onShowDeps}
          onShowRisks={onShowRisks}
          onCardClick={onCardClick}
          showEvm={showEvm}
          showCost={showCost}
          customFieldDefs={cardCustomFieldDefs}
          showReadiness={showReadiness}
          scopeActions={scopeActions}
          readOnly={readOnly}
          canCompose={canCompose}
          wipTrendSeriesByStatus={wipTrendSeriesByStatus}
          onActiveStatusChange={onActiveStatusChange}
          facetMatchIds={facetMatchIds}
          sprintScope={sprintScope}
          sprintHiddenByStatus={sprintHiddenByStatus}
        />
      )}
      {!facetZeroMatch && effectiveLayout !== 'queue' && !isMobile && (
        <BoardDesktopGrid
          showBacklogRail={effectiveLayout === 'rail'}
          backlogTasks={backlogTasks}
          isDragActive={isDragActive}
          isBacklogOver={isBacklogOver}
          backlogDensity={backlogDensity}
          phaseColorFor={phaseColorFor}
          onCardFocus={onCardFocus}
          onCardClick={onCardClick}
          onSchedule={projectId && !readOnly ? onSchedule : undefined}
          onQuickCapture={projectId && !readOnly ? onQuickCapture : undefined}
          isQuickCapturePending={isQuickCapturePending}
          fileUnderTargets={fileUnderTargets}
          onFileUnder={onFileUnder}
          onOpenCommandPalette={onOpenCommandPalette}
          readOnly={readOnly}
          projectId={projectId}
          methodology={methodology}
          boardCadence={boardCadence}
          setBoardScrollEl={setBoardScrollEl}
          isBoardPanArmed={isBoardPanArmed}
          isBoardPanning={isBoardPanning}
          zoomVars={zoomVars}
          hasScrollBelow={hasScrollBelow}
          hasScrollRight={hasScrollRight}
          columns={COLUMNS}
          collapsedColumns={collapsedColumns}
          columnWidths={columnWidths}
          totalByStatus={totalByStatus}
          totalByTrack={totalByTrack}
          myCountByStatus={myCountByStatus}
          showWip={showWip}
          wipTrendSeriesByStatus={wipTrendSeriesByStatus}
          onToggleColumn={onToggleColumn}
          onResizeColumn={onResizeColumn}
          lanes={lanes}
          renderLane={renderLane}
          mineActive={mineActive}
          onShowAllTasks={onShowAllTasks}
          onAddTaskEmptyBoard={onAddTaskEmptyBoard}
          lanesFiltered={lanesFiltered}
          onClearFilters={onClearFilters}
          backlogOnly={backlogOnly}
          sprintScope={sprintScope}
          mineElsewhere={mineElsewhere}
          onOpenSchedule={onOpenSchedule}
        />
      )}
    </>
  );
}

type BoardDesktopGridProps = Omit<
  BoardBodyProps,
  | 'facetZeroMatch'
  | 'effectiveLayout'
  | 'isMobile'
  | 'onSwitchToQueue'
  | 'queueTasks'
  | 'allTasks'
  | 'lensActive'
  | 'phaseNameFor'
  | 'canReorder'
  | 'onReorderGroup'
  | 'mobileTasksByStatus'
  | 'onActiveStatusChange'
  | 'sprintHiddenByStatus'
  | 'density'
  | 'onMenuMove'
  | 'onShowDeps'
  | 'onShowRisks'
  | 'showEvm'
  | 'showCost'
  | 'cardCustomFieldDefs'
  | 'showReadiness'
  | 'scopeActions'
  | 'facetMatchIds'
  | 'focusedCardId'
  | 'canCompose'
> & { showBacklogRail: boolean };

/**
 * The desktop phase grid: the optional backlog rail beside a scrollable
 * phase × status matrix. `setBoardScrollEl` plus the grab/grabbing cursor
 * classes wire Space-held drag-panning (issue 1265); `select-none` while panning
 * stops text selection mid-drag. The `relative` wrapper hosts the edge-fade
 * overflow cues (#1962 / #1972).
 */
function BoardDesktopGrid({
  showBacklogRail,
  backlogTasks,
  isDragActive,
  isBacklogOver,
  backlogDensity,
  phaseColorFor,
  onCardFocus,
  onCardClick,
  onSchedule,
  onQuickCapture,
  isQuickCapturePending,
  fileUnderTargets,
  onFileUnder,
  onOpenCommandPalette,
  readOnly,
  projectId,
  methodology,
  boardCadence,
  setBoardScrollEl,
  isBoardPanArmed,
  isBoardPanning,
  zoomVars,
  hasScrollBelow,
  hasScrollRight,
  columns: COLUMNS,
  collapsedColumns,
  columnWidths,
  totalByStatus,
  totalByTrack,
  myCountByStatus,
  showWip,
  wipTrendSeriesByStatus,
  onToggleColumn,
  onResizeColumn,
  lanes,
  renderLane,
  mineActive,
  onShowAllTasks,
  onAddTaskEmptyBoard,
  lanesFiltered,
  onClearFilters,
  backlogOnly,
  sprintScope,
  mineElsewhere,
  onOpenSchedule,
}: BoardDesktopGridProps) {
  return (
    <div className="flex-1 flex flex-row min-h-0">
      {showBacklogRail && (
        <BacklogBand
          tasks={backlogTasks}
          isDragActive={isDragActive}
          isOver={isBacklogOver}
          density={backlogDensity}
          phaseColorFor={phaseColorFor}
          onCardFocus={onCardFocus}
          onCardClick={onCardClick}
          onSchedule={projectId && !readOnly ? onSchedule : undefined}
          onQuickCapture={projectId && !readOnly ? onQuickCapture : undefined}
          isQuickCapturePending={isQuickCapturePending}
          fileUnderTargets={fileUnderTargets}
          onFileUnder={onFileUnder}
          onOpenCommandPalette={onOpenCommandPalette}
          readOnly={readOnly}
        />
      )}

      {/* Board grid — scrollable. `setBoardScrollEl` + the grab/grabbing
          cursor classes wire Space-held drag-panning (issue 1265);
          `select-none` while panning stops text selection mid-drag. The
          `relative` wrapper hosts the bottom edge-fade overflow cue
          (#1962) — the vertical analog of `StatusClusterScroller` (rule 290). */}
      <div className="relative flex-1 min-h-0 min-w-0 flex flex-col">
        <div
          ref={setBoardScrollEl}
          data-testid="board-scroll"
          data-space-panning={isBoardPanning ? 'true' : undefined}
          // pb-6 / pr-6 keep the final lane's tallest card and the
          // rightmost (DONE) column off the scroll fold (#1963 / #1972):
          // a card sheared flush at the viewport edge reads as truncated,
          // not scrollable. The trailing gutters — paired with the #1962
          // bottom edge-fade and the #1972 right edge-fade — are the "keep
          // scrolling" signal on both axes. The fixed-track grid overflows
          // horizontally by design (boardGrid.ts), so the right gutter is
          // the horizontal analog of the vertical breathing room.
          className={`flex-1 overflow-auto min-h-0 pb-6 pr-6 bg-neutral-surface-sunken${
            isBoardPanArmed
              ? isBoardPanning
                ? ' cursor-grabbing select-none'
                : ' cursor-grab'
              : ''
          }`}
          // Board zoom CSS vars (issue 379) — cascade to the column-header / lane /
          // phase-rail grids and the column card-stacks below.
          style={zoomVars}
        >
          {/* Active-sprint summary (ADR-0073) — rendered inside the scroll
        container so the burndown / velocity charts scroll away with
        the board instead of permanently consuming vertical space.
        Hidden entirely on WATERFALL projects and on projects with
        no active sprint. */}
          {projectId && (
            <SprintPanel
              projectId={projectId}
              methodology={methodology}
              boardCadence={boardCadence}
            />
          )}
          {/* Flow analytics (ADR-0137, issue 1188) — collapsed by default;
        team-private behind the ADR-0104 flow_metrics signal. */}
          {projectId && <FlowAnalyticsPanel projectId={projectId} boardCadence={boardCadence} />}
          <BoardColumnHeaderRow
            columns={COLUMNS}
            collapsedColumns={collapsedColumns}
            columnWidths={columnWidths}
            totalByStatus={totalByStatus}
            totalByTrack={totalByTrack}
            myCountByStatus={myCountByStatus}
            laneCount={lanes.length}
            showWip={showWip}
            trendSeriesByStatus={wipTrendSeriesByStatus}
            onToggleColumn={onToggleColumn}
            onResizeColumn={onResizeColumn}
          />

          <BoardPhaseLanes
            lanes={lanes}
            renderLane={renderLane}
            mineActive={mineActive}
            onShowAllTasks={onShowAllTasks}
            // Same gate the lane "+", the rail capture and the mobile FAB all
            // carry: a Viewer on an empty board was still offered "+ Add task"
            // (#2952, web rule 302).
            canCreate={Boolean(projectId) && !readOnly}
            onAddTask={onAddTaskEmptyBoard}
            filtered={lanesFiltered}
            onClearFilters={onClearFilters}
            backlogOnly={backlogOnly}
            sprintScope={sprintScope}
            mineElsewhere={mineElsewhere}
            onOpenSchedule={onOpenSchedule}
          />
        </div>
        {/* Bottom edge-fade — the "more below" cue for vertical overflow
          (#1962). Decorative (rule 6): the column-header aria-label counts
          (rule 101) already announce the true totals to screen readers.
          Rendered only while content sits below the fold. */}
        {hasScrollBelow && (
          <span
            aria-hidden="true"
            data-testid="board-scroll-fade"
            className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-8 bg-gradient-to-t from-neutral-surface-sunken to-transparent"
          />
        )}
        {/* Right edge-fade — the "more to the right" cue for horizontal
          overflow (#1972), the horizontal analog of the bottom fade
          above. The fixed-track grid overflows its scroll container by
          design (boardGrid.ts), so the rightmost DONE column shears
          flush at the viewport edge with no scroll affordance on
          auto-hiding-scrollbar platforms (macOS/touch). Decorative (rule
          6): the column-header aria-labels (rule 101) already announce
          the true per-column totals. Rendered only while content sits to
          the right of the current scroll position. */}
        {hasScrollRight && (
          <span
            aria-hidden="true"
            data-testid="board-scroll-fade-right"
            className="pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l from-neutral-surface-sunken to-transparent"
          />
        )}
      </div>
    </div>
  );
}
