/**
 * Board view — progress-aware Kanban with phase swimlanes (issue #130).
 *
 * Layout:
 *   - Rows = top-level WBS containers, plus the project node itself for work
 *     that hangs off no container. A container is never also a card, and a card
 *     below a nested container renders in its top-level lane wearing a crumb
 *     (case 16 rendering rule, #2947 — see `laneAssignment.ts`).
 *   - Columns = task status (To Do / In Progress / On Hold / Done).
 *   - Each cell is an individual dnd-kit droppable (id = `${phaseId}:${status}`).
 *     Dropping a card updates its status; phase membership follows parentId.
 *   - Lanes are collapsible — state persists to localStorage per project
 *     (issue #190). Collapse all / Expand all in toolbar. [ / ] keyboard shortcuts
 *     surfaced as native tooltips on the toggle button (issue #225).
 *   - Density auto-selects compact below md breakpoint; user may override for
 *     the session on mobile; desktop persists to localStorage (issue #224).
 *
 * WIP limits, progress rings, entry stamps, and CP badges are spec-defined
 * features from the design doc (p3m-vs-oss-views-original.html § ⑤).
 */
import {
  selectVisibleCards,
  selectRenderWindow,
  DEFAULT_CELL_CAP,
  BOARD_RENDER_CEILING,
  RENDER_CEILING_STEP,
} from './cellCap';
import { buildLaneIndex, collectLaneHeads, ROOT_LANE_ID } from './laneAssignment';
import {
  buildLaneKeyIndex,
  collapseTracks,
  expandColumnTracks,
  hasNamedLanes,
  parseTrackKey,
  resolveTrackKey,
  trackKey as composeTrackKey,
  type BoardTrack,
} from './statusLanes';
import { authorLink } from '@/features/schedule/authorParam';
import { useClaimUndoForDeletes } from '@/features/taskDelete/useTaskDelete';
import { LaneComposeField } from './LaneComposeField';
import { LaneCrumbProvider } from './LaneCrumbContext';
import { EpicNameProvider } from './EpicNameContext';
import { QueryErrorState } from '@/components/QueryErrorState';
import {
  memo,
  useState,
  useEffect,
  useRef,
  useCallback,
  useContext,
  useMemo,
  type CSSProperties,
  type RefObject,
  type KeyboardEvent as ReactKeyboardEvent,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { setChangesetSurface } from '@/lib/changesetHints';
import { useNavigate } from 'react-router';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { useProjectId } from '@/hooks/useProjectId';
import { useProjectCustomFields, type ProjectCustomField } from '@/hooks/useProjectCustomFields';
import { useUrlSelectedId } from '@/hooks/useUrlSelectedId';
import { useScrollLinkedCardIntoView } from './useScrollLinkedCardIntoView';
import { taskDndAnnouncements } from '@/lib/dndAnnouncements';
import { useSpaceDragPan, SpaceAwarePointerSensor } from '@/hooks/useSpaceDragPan';
import { useHasScrollBelow } from '@/hooks/useHasScrollBelow';
import { useHasScrollRight } from '@/hooks/useHasScrollRight';
import {
  DndContext,
  KeyboardSensor,
  TouchSensor,
  useSensor,
  useSensors,
  useDroppable,
  pointerWithin,
  rectIntersection,
  type CollisionDetection,
  type DragStartEvent,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
} from '@dnd-kit/core';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { isTaskScheduled } from '@/lib/task';
import { useUpdateTaskStatus } from '@/hooks/useBoardTasks';
import { useBoardConfig } from '@/hooks/useBoardConfig';
import { useMyTasksFilter } from '@/hooks/useMyTasksFilter';
import { useCurrentUserResourceId } from '@/hooks/useCurrentUserResourceId';
import { useBoardKeyboard } from '@/hooks/useBoardKeyboard';
import { useBoardOverallocation } from '@/hooks/useBoardOverallocation';
import { type BoardSortKey, type BoardViewConfig } from '@/hooks/useBoardSavedViews';
import { wipState, type WipState } from './wip';
import { boardGridTemplate } from './boardGrid';
import { ChevronDownIcon, ChevronUpIcon } from '@/components/Icons';
import { PhaseResizeHandle } from './BoardResizeHandle';
import { useBoardColumnWidths, useBoardPhaseHeights } from '@/hooks/useBoardResize';
import { useTaskDependencies } from '@/hooks/useTaskDependencies';
import { useQueueReorder } from '@/hooks/useQueueReorder';
import { useCanManageBacklog } from '@/hooks/useMyFacets';
import { useCreateTask } from '@/hooks/useTaskMutations';
import type { ApiSprint, Task, TaskStatus } from '@/types';
import {
  BoardCard,
  type BoardCardScopeActions,
  type BoardDensity,
  type EvmMode,
} from './BoardCard';
import { readinessIsInformative } from './card/cardFormat';
import { useBoardOffline } from './offline/useBoardOffline';
import { LaneMeta } from './LaneMeta';
import { PhaseMilestoneRail } from './PhaseMilestoneRail';
import { PhaseColorContext, phaseColorResolver } from './phaseColors';
import { useProjectPhases } from '@/hooks/useProjectPhases';
import { BACKLOG_BAND_DROPPABLE_ID, type FileUnderTarget } from './BacklogBand';
import { MobileComposeBar } from './MobileComposeBar';
import { useCommandPaletteStore } from '@/stores/commandPaletteStore';
import { CalmToolbar } from './CalmToolbar';
import { TaskTrashDialog } from '@/features/project/TaskTrashDialog';
import { BoardFilterControl, BoardFilterChips } from './BoardFilterControl';
import { DeletedLabelNotice } from './DeletedLabelNotice';
import { missingLabelIds } from './savedViewSummary';
import { useLabels } from '@/hooks/useLabels';
import { useBoardSavedViews } from '@/hooks/useBoardSavedViews';
import {
  EMPTY_FACETS,
  matchesFacets,
  activeFacetCount,
  isFacetsActive,
  collectAssigneeOptions,
  collectLabelOptions,
  writeFacetsToParams,
} from './boardFacets';
import { useBoardFacets } from './useBoardFacets';
import { useBoardTaskMaps } from './boardView/useBoardTaskMaps';
import { useBoardSprintScope } from './boardView/useBoardSprintScope';
import { BoardChrome } from './boardView/BoardChrome';
import { boardKeyboardBindings, isB3OverlayOpen } from './boardView/boardKeyboardBindings';
import { boardCanCompose, boardReadOnly, useBoardIdentity } from './boardView/useBoardIdentity';
import { useDemoMode } from '@/hooks/useDemoMode';
import { COLUMN_TINT } from './boardView/columnTokens';
import { BoardConfirmDialogs } from './boardView/BoardConfirmDialogs';
import { BoardCardOverlays } from './boardView/BoardCardOverlays';
import { BoardSidePanels } from './boardView/BoardSidePanels';
import { laneFilterActive, visibleLanes, type LaneShape } from './boardView/BoardPhaseLanes';
import { BoardBody } from './boardView/BoardBody';
import { emptyReason, type EmptyReason } from './boardView/emptyReason';
import {
  boardSurfaceHasCards,
  emptyStateIteration,
  isReassignDeferred,
  keepsIterationOnShowAll,
  reassignDeferredNotice,
  resolveEffectiveLayout,
  resolveGroupMode,
} from './boardView/boardViewRules';
import { wipBreachInfo, type WipBreach } from './wipBreach';
import { sprintAssignTarget } from './sprintAssign';
import {
  useBoardToolbarPrefs,
  type BoardZoom,
  type BoardGroupMode,
  type BoardLayoutVariant,
} from '@/hooks/useBoardToolbarPrefs';
import { buildAssigneeLanes, buildEpicLanes, buildSprintLanes } from './grouping';
import { useBoardCardSearch } from '@/hooks/useBoardCardSearch';
import { useProject } from '@/hooks/useProject';
import { useActiveSprint, useFlowMetrics, useLiveSprints } from '@/hooks/useSprints';
import { useCanManageScope } from '@/hooks/useCanManageScope';
import { useScopeChangeActions, useScopeDecisionFeedback } from '@/hooks/useScopeChangeActions';
import { BoardDropNotice } from './BoardDropNotice';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { canEditSavedView } from './savedViewPermissions';
import { toast } from '@/components/Toast/toast';
import { fmtUtcLong } from '@/lib/formatUtcDate';
import { buildBoardPrintData } from './export/boardPrintData';
import {
  exportBoardPdf,
  boardPdfFileName,
  type BoardExportDestination,
} from './export/exportBoardPdf';
import { inboxCopyFor, InboxCopyContext, useInboxCopy, type InboxCopy } from './inboxCopy';

// ---------------------------------------------------------------------------
// Sort helper
// ---------------------------------------------------------------------------

/**
 * The sprint a dropped/promoted card should be assigned to, or undefined when
 * the drop assigns nothing (#429). A COMPLETED sprint view is read-only for
 * assignment — we never back-date scope into a closed sprint.
 */
/**
 * True when a highlight/facet set is active and this card is not in it — the
 * card is dimmed (dep highlight) or removed from the view (facet filter). A
 * `null` set means "no lens active", which dims nothing.
 */
function isOutsideSet(ids: Set<string> | null, taskId: string): boolean {
  return ids !== null && !ids.has(taskId);
}

/**
 * How many cards are awaiting scope-injection review on the active sprint.
 *
 * A module function rather than an inline `??` at the call site so the absent
 * cases (no active sprint, sprint without the field) resolve in one place.
 */
function activeSprintPendingCount(sprint: ApiSprint | null | undefined): number {
  return sprint?.pending_count ?? 0;
}

/**
 * The three project fields the board chrome reads, resolved in one place.
 *
 * `projectDetail` is undefined until its fetch lands, and each consumer wanted
 * a different one of these — three separate optional chains in the shell, two
 * of them buried in `useMemo`/`useEffect` dependency arrays where a stale or
 * mistyped key fails silently.
 */
type BoardProjectDetail = NonNullable<ReturnType<typeof useProject>['data']>;

function boardProjectMeta(detail: BoardProjectDetail | undefined) {
  return {
    projectName: detail?.name,
    methodology: detail?.methodology,
    boardCadence: detail?.board_cadence,
  };
}

/** The signed-in user's display name, or undefined before the fetch lands. */
function displayNameOf(user: { display_name?: string } | null | undefined): string | undefined {
  return user?.display_name;
}

/**
 * Which cards the dep-chain dim set should highlight.
 *
 * A query with matches takes precedence over a transient dep-hover highlight;
 * an empty query — or one that matches nothing — falls back to the hover set so
 * the board never greys out wholesale (issue 182).
 */
function searchDimSet(
  query: string,
  matchIds: Set<string>,
  hoverHighlightIds: Set<string> | null,
): Set<string> | null {
  const searchActive = query.trim().length > 0 && matchIds.size > 0;
  return searchActive ? matchIds : hoverHighlightIds;
}

function sortTasksBy(tasks: Task[], sort: BoardSortKey): Task[] {
  if (sort === 'priority') {
    return [...tasks].sort((a, b) => (a.priorityRank ?? 9999) - (b.priorityRank ?? 9999));
  }
  if (sort === 'start_date') {
    return [...tasks].sort((a, b) => a.start.localeCompare(b.start));
  }
  if (sort === 'percent_complete') {
    return [...tasks].sort((a, b) => b.progress - a.progress);
  }
  return tasks;
}

// ---------------------------------------------------------------------------
// Phase helpers
// ---------------------------------------------------------------------------

interface Phase {
  /** Container task id, or {@link ROOT_LANE_ID} for work on the project node. */
  id: string;
  /**
   * True for the project-node lane. Distinct from "has no summary task": it
   * says *which* object the lane is, not that it lacks one.
   */
  isRoot?: boolean;
  name: string;
  tasks: Task[];
  summaryTask: Task | undefined;
  /** State marker beside the lane name — see {@link BoardLane.badge}. */
  badge?: string;
}

/**
 * Lane construction — the case 16 rendering rule (#2947, epic #2946).
 *
 * Lanes are **real container ids plus the root node**. A container is never a
 * card; a card sits in the lane of its top-level container ancestor and wears a
 * crumb naming any deeper container it actually lives in. The rule itself is
 * `laneAssignment.ts`, kept separate because it is the part with invariants
 * worth testing on its own.
 *
 * Two things that used to happen here, and no longer do:
 *
 *  - **The synthetic `Project Tasks` lane is gone.** Root-level work belongs to
 *    the project node, so the lane carries the project's own name. A lane with
 *    no object behind it could not be renamed, reordered, linked or scheduled,
 *    and its `+` had to say `Add to backlog` because there was nothing to name.
 *  - **A childless root task is not promoted to a lane.** An object's identity
 *    must not depend on the view it is seen through. Declaring the role — and
 *    with it a legal empty container — is `structure_role` in 0.5 (#2946);
 *    until then a childless row is a task, consistently.
 */
function buildPhases(allTasks: Task[], projectName: string | undefined): Phase[] {
  const placements = buildLaneIndex(allTasks);
  const byLane = new Map<string, Task[]>();
  for (const t of allTasks) {
    const placement = placements.get(t.id);
    if (!placement) continue; // a container: invariant 1, never a card
    const arr = byLane.get(placement.laneId) ?? [];
    arr.push(t);
    byLane.set(placement.laneId, arr);
  }

  // A lane that ends up with no cards here is one the *caller* filtered to
  // nothing — a sprint scope, a lens chip, the backlog partition — not a phase
  // someone declared empty. Hiding it is right, and it is why the board can
  // still reach its "No tasks yet on this board" empty state. Making a genuinely empty
  // container legal and visible needs `structure_role` to tell the two apart,
  // which is 0.5 (#2946); until then there is no such thing to render.
  const phases: Phase[] = collectLaneHeads(allTasks)
    .map((head) => ({
      id: head.id,
      name: head.name,
      summaryTask: head,
      tasks: byLane.get(head.id) ?? [],
    }))
    .filter((p) => p.tasks.length > 0);

  // The root lane is a real node, so it is named after the project — and it is
  // absent when it holds nothing, rather than standing there empty.
  const rootTasks = byLane.get(ROOT_LANE_ID) ?? [];
  if (rootTasks.length > 0) {
    phases.push({
      id: ROOT_LANE_ID,
      name: projectName ?? 'Project',
      summaryTask: undefined,
      tasks: rootTasks,
      isRoot: true,
    });
  }

  return phases;
}

// ---------------------------------------------------------------------------
// Average progress for a phase
// ---------------------------------------------------------------------------

function avgProgress(tasks: Task[]): number {
  // Match the CP rollup in PhaseSummaryChips: only scheduled (committed) tasks
  // count. An unscheduled To Do is a 0%-progress task in the data but
  // represents work the PM hasn't committed to yet — including it drags the
  // rollup down by counting backlog ideas against delivery.
  const committed = tasks.filter(isTaskScheduled);
  if (committed.length === 0) return 0;
  return Math.round(committed.reduce((s, t) => s + t.progress, 0) / committed.length);
}

/**
 * Per-phase progress for the lane header (#991, ADR-0115). A board "phase" is a WBS
 * L1 summary task, and that summary task already carries the server-owned,
 * delivery-mode-weighted percent_complete rollup (ADR-0108) — the same number the
 * Gantt shows for it. We render that rather than re-deriving a divergent client mean,
 * closing the #986 API-first gap.
 *
 * The synthetic 'root' lane ("Project Tasks") has no backing summary task — it groups
 * parentless tasks, which is a UI construct, not a domain entity. There is no server
 * fact to strand for it, so it keeps the committed-leaf mean as a local fallback.
 */
function phaseProgress(phase: Phase): number {
  if (phase.summaryTask) return Math.round(phase.summaryTask.progress);
  return avgProgress(phase.tasks);
}

// ---------------------------------------------------------------------------
// WIP badge
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase summary chips
// ---------------------------------------------------------------------------

function PhaseSummaryChips({ phase }: { phase: Phase }) {
  // CP rollup excludes uncommitted tasks (issue #332). CPM marks every dated
  // task as critical; without isTaskScheduled the rollup counts backlog ideas
  // the PM hasn't committed to, which is the bug.
  const cpCount = phase.tasks.filter((t) => t.isCritical && isTaskScheduled(t)).length;
  const doneCount = phase.tasks.filter((t) => t.status === 'COMPLETE').length;
  const allDone = doneCount === phase.tasks.length && phase.tasks.length > 0;

  return (
    <div className="flex flex-wrap gap-1 mt-1">
      {allDone && (
        <span className="text-xs px-1 py-px rounded-chip bg-semantic-on-track-bg border border-semantic-on-track/30 text-semantic-on-track font-medium">
          {doneCount} done
        </span>
      )}
      {cpCount > 0 && (
        <span className="text-xs px-1 py-px rounded-chip bg-semantic-critical-bg border border-semantic-critical/30 text-semantic-critical font-medium">
          {cpCount} CP
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Board cell (droppable per phase + status)
// ---------------------------------------------------------------------------

/**
 * The one cell on the board currently offering a compose field (#2952).
 *
 * Identified by `phaseId` + `trackKey` rather than by phase alone, because a track key
 * is `status#laneKey` (#2967) — so the cell position carries all three facts the lane
 * `+` used to hand to a form: the container, the status, and the named lane. That is
 * the whole reason this became a cell affordance rather than a route into the Designer,
 * which had no representation for any of them.
 */
export interface ComposeTarget {
  phaseId: string;
  trackKey: string;
  laneName: string;
  destinationLabel: string;
}

interface BoardCellProps {
  phaseId: string;
  status: TaskStatus;
  /**
   * Grid identity of this cell's track (#2967) — the status on an unladen
   * column, `status#laneKey` when the column is split into named lanes. It is
   * the droppable id and the keyboard-focus key; `status` stays the *semantic*
   * value the move mutation sends, and the two are equal on every board that
   * configures no lanes.
   */
  trackKey: string;
  tasks: Task[];
  isOver: boolean;
  showWip: boolean;
  wipLimit: number | null | undefined;
  isDragActive: boolean;
  showColTints: boolean;
  density: BoardDensity;
  onMenuMove: (task: Task, newStatus: TaskStatus) => void;
  columns: { status: TaskStatus; label: string; slaDays?: number }[];
  focusedCardId: string | null;
  highlightedTaskIds: Set<string> | null;
  /**
   * Set of task ids matching the active board facet filters (issue 1091), or
   * null when no facet is active. A card not in the set is filtered out (dimmed
   * to 30% + aria-hidden). Distinct from `highlightedTaskIds` (search / dep-hover).
   */
  facetMatchIds: Set<string> | null;
  overallocByResourcePerTask: Map<string, Map<string, number>>;
  onCardFocus: (taskId: string, trackKey: string, phaseId: string) => void;
  onShowDeps: (task: Task) => void;
  onShowRisks: (task: Task) => void;
  onChainHover: (taskId: string | null) => void;
  /** Card click → open the info popover (issue #304). */
  onCardClick: (task: Task, anchor: HTMLElement) => void;
  showEvm: EvmMode;
  showCost: boolean;
  customFieldDefs: ProjectCustomField[];
  /** Board-wide readiness-chip gate (#2430) — false when the chip is universal. */
  showReadiness: boolean;
  /** Sprint scope-injection accept/reject affordance (ADR-0102). */
  scopeActions: BoardCardScopeActions;
  /** Closed-sprint read-only (#1141): disables drag on every card in the cell. */
  readOnly?: boolean;
  /**
   * Per-cell card cap (issue 1967, ADR-0420). `null` = off (unbounded stack).
   * A positive integer collapses the calm overflow of an at/under-WIP cell
   * behind a "+N more" disclosure; a WIP-breached cell is never capped.
   */
  cellCap: number | null;
  /** Current user's resource id (rule-238 predicate) — exempts my-own cards from the cap. */
  myResourceId: string | null;
}

// Subtle status tints per column (issue #211).
// Applied to the resting state only — drag-over overrides with brand-primary/5.
// Done is quieted to /[0.025] in epic #361 child E (issue #385): the new
// status-dot in the column header carries enough signal that the cell tint can
// step back toward neutral without losing the "this is the close-out column"
// affordance. Review and Backlog are left at /5 — they don't get a status-dot
// equivalent yet (Backlog is in the band; Review is still loud-by-design).
const BOARD_ZOOM_VARS: Record<BoardZoom, CSSProperties> = {
  small: {
    '--board-phase-col': '150px',
    '--board-col-gap': '0.25rem',
    '--board-card-gap': '0.25rem',
    '--board-col-w': '208px',
  } as CSSProperties,
  normal: {
    '--board-phase-col': '188px',
    '--board-col-gap': '0.5rem',
    '--board-card-gap': '0.375rem',
    '--board-col-w': '272px',
  } as CSSProperties,
  large: {
    '--board-phase-col': '224px',
    '--board-col-gap': '0.75rem',
    '--board-card-gap': '0.625rem',
    '--board-col-w': '336px',
  } as CSSProperties,
};

// Shared empty-array fallbacks (issue 1520). A per-render `?? []` literal is a new
// identity every render, which would defeat the React.memo on BoardCell/BoardCard;
// a single frozen constant keeps the prop reference-stable for empty cells/lanes.
const EMPTY_TASKS: Task[] = [];
const EMPTY_MILESTONES: Task[] = EMPTY_TASKS;
const EMPTY_TASKS_BY_STATUS: Record<TaskStatus, Task[]> = {
  BACKLOG: EMPTY_TASKS,
  NOT_STARTED: EMPTY_TASKS,
  IN_PROGRESS: EMPTY_TASKS,
  REVIEW: EMPTY_TASKS,
  ON_HOLD: EMPTY_TASKS,
  COMPLETE: EMPTY_TASKS,
};

/**
 * Collision detection for the board's `DndContext` (issue 2679).
 *
 * The default `rectIntersection` picks whichever droppable has the largest
 * overlap AREA against the *dragged item's* rect. That is fine for the normal
 * `--board-col-w` (272px) status columns, but a board-wide collapsed column
 * (`LaneColumnStubTrack`) is deliberately only `BOARD_STUB_W` (34px) wide so
 * it doesn't fight the shared grid template the header and every lane's
 * milestone rail also use. A dragged card is far wider than 34px, so once the
 * pointer sits over the stub, most of the card's own rect still spills into
 * whichever full-width column sits next to it — and `rectIntersection` hands
 * the drop to that neighbor instead of the stub the user is actually pointing
 * at (confirmed by a real-pointer E2E drag onto a collapsed column landing on
 * the adjacent column instead).
 *
 * `pointerWithin` resolves this: it picks the droppable whose rect contains
 * the pointer itself, independent of the dragged item's size, so a precise
 * point over the narrow stub always wins. It falls back to `rectIntersection`
 * when the pointer isn't within any droppable at all (e.g., a fast drag
 * passing between two targets), preserving the previous tolerant behavior for
 * every normal-width target.
 */
const boardCollisionDetection: CollisionDetection = (args) => {
  const pointerCollisions = pointerWithin(args);
  return pointerCollisions.length > 0 ? pointerCollisions : rectIntersection(args);
};

/**
 * Per-cell card cap (issue 1967, ADR-0420) and its ephemeral expansion state.
 *
 * A WIP-breached cell is NEVER capped — the overload pile stays visible (the
 * Scrum-Master signal, and the rule-176 always-on-breach invariant). The breach
 * band itself reads the full `tasks.length`, so it is unaffected by the visible
 * slice.
 *
 * Expansion is deliberately not persisted: the overflow reveals when the user
 * opens it, when keyboard focus lands on a hidden card (rule 105 — never strand
 * a card out of reach), or when a drag just dropped into the cell. During an
 * active drag-over the whole cell is a drop target, so every card shows.
 */
function useCellOverflow(opts: {
  tasks: Task[];
  cellCap: number | null | undefined;
  myResourceId: string | null;
  wipBandRaw: WipState;
  focusedCardId: string | null;
  over: boolean;
  isDragActive: boolean;
}) {
  const { tasks, cellCap, myResourceId, wipBandRaw, focusedCardId, over, isDragActive } = opts;
  const capActive = cellCap != null && wipBandRaw !== 'at' && wipBandRaw !== 'over';
  const { visible, overflow } = useMemo(
    () =>
      capActive
        ? selectVisibleCards(tasks, { cap: cellCap, myResourceId })
        : { visible: tasks, overflow: EMPTY_TASKS },
    [capActive, tasks, cellCap, myResourceId],
  );

  const [manualExpanded, setManualExpanded] = useState(false);
  const focusInTail = focusedCardId != null && overflow.some((t) => t.id === focusedCardId);
  const expanded = manualExpanded || focusInTail;

  // A card dropped into a capped cell may sort into overflow; auto-expand the
  // drop-target cell so the just-moved card is visible where it landed. `over`
  // going false while the drag has *ended* (isDragActive false) — not merely
  // moved to another cell — identifies the drop target.
  const prevOver = useRef(over);
  useEffect(() => {
    if (prevOver.current && !over && !isDragActive) setManualExpanded(true);
    prevOver.current = over;
  }, [over, isDragActive]);

  const showAll = expanded || over;
  const overflowIds = useMemo(() => new Set(overflow.map((t) => t.id)), [overflow]);
  const toggleOverflow = useCallback(() => setManualExpanded((v) => !v), []);

  // Always-on render ceiling (#1538, #2340): even when the user cap is off or the
  // cell is expanded / a drag hovers it (both of which want "every card"), a cell
  // never mounts more than `ceilingLimit` cards. Applies to WIP-breached cells too
  // — the breach notice reads the full `tasks.length`, and exception cards plus
  // the focused card stay mounted via selectRenderWindow.
  const [ceilingLimit, setCeilingLimit] = useState(BOARD_RENDER_CEILING);
  const base = showAll ? tasks : visible;
  const { visible: windowed, hiddenCount: ceilingHidden } = useMemo(
    () => selectRenderWindow(base, { limit: ceilingLimit, myResourceId, pinnedId: focusedCardId }),
    [base, ceilingLimit, myResourceId, focusedCardId],
  );
  const showMoreCeiling = useCallback(() => setCeilingLimit((l) => l + RENDER_CEILING_STEP), []);

  return {
    ceilingHidden,
    ceilingTotal: base.length,
    showMoreCeiling,
    renderedTasks: windowed,
    overflowIds,
    overflowCount: overflow.length,
    expanded,
    showOverflowToggle: capActive && overflow.length > 0 && !over,
    toggleOverflow,
  };
}

/**
 * Per-cell WIP notice. Only the at/over bands say anything — an under-limit cell
 * stays quiet so the grid reads calm (rule 122).
 */
function CellWipNotice({
  band,
  limit,
  count,
}: {
  band: WipState;
  limit: number | null | undefined;
  count: number;
}) {
  if (band === 'over') {
    return (
      <div className="text-xs text-semantic-critical font-semibold px-1">
        WIP limit: {limit} — {count - (limit ?? 0)} over
      </div>
    );
  }
  if (band === 'at') {
    return (
      <div className="text-xs text-semantic-at-risk font-semibold px-1">
        WIP limit: {limit} — at limit
      </div>
    );
  }
  return null;
}

/**
 * Overflow disclosure (ADR-0420, rule 210): a real aria-expanded toggle, neutral
 * tone (a capped cell is always under-WIP), reusing the ColumnStub tppm-mono
 * count vocabulary. The hidden count is in the accessible name so color/glyph is
 * never the only signal (rule 6).
 */
function CellOverflowToggle({
  expanded,
  hiddenCount,
  controlsId,
  onToggle,
}: {
  expanded: boolean;
  hiddenCount: number;
  controlsId: string;
  onToggle: () => void;
}) {
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon;
  return (
    <button
      type="button"
      data-testid="cell-overflow-toggle"
      aria-expanded={expanded}
      aria-controls={controlsId}
      aria-label={expanded ? 'Show fewer cards' : `Show ${hiddenCount} more cards`}
      onClick={onToggle}
      className="w-full min-h-[36px] flex items-center justify-center gap-1.5 rounded-card
            border border-neutral-border bg-neutral-surface text-neutral-text-secondary
            hover:bg-neutral-surface-raised hover:text-neutral-text-primary transition-colors
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-inset"
    >
      <Chevron className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="text-xs">
        {expanded ? (
          'Show less'
        ) : (
          <>
            <span className="tppm-mono tabular-nums font-semibold">{hiddenCount}</span> more
          </>
        )}
      </span>
    </button>
  );
}

function BoardCellImpl({
  phaseId,
  status,
  trackKey,
  tasks,
  isOver,
  showWip,
  wipLimit,
  isDragActive,
  showColTints,
  density,
  onMenuMove,
  columns,
  focusedCardId,
  highlightedTaskIds,
  overallocByResourcePerTask,
  onCardFocus,
  onShowDeps,
  onShowRisks,
  onChainHover,
  onCardClick,
  showEvm,
  showCost,
  customFieldDefs,
  showReadiness,
  scopeActions,
  readOnly = false,
  facetMatchIds,
  cellCap,
  myResourceId,
}: BoardCellProps) {
  const droppableId = `${phaseId}:${trackKey}`;
  const { setNodeRef } = useDroppable({ id: droppableId });
  const over = isOver && isDragActive;
  // Route through the shared wipState() helper so the *at-limit* band (count
  // exactly equals the limit) is surfaced, not just the over-limit case — a
  // column sitting on its ceiling is the signal a team needs before it tips
  // over (issue 1358 F6). `wipBandRaw` is toggle-independent (rule 176); the
  // displayed chip below is gated on `showWip`, but the cap exemption is not —
  // an overloaded cell must never be tidied, whether or not chips are shown.
  const wipBandRaw = wipState(tasks.length, wipLimit);
  const wipBand = showWip ? wipBandRaw : 'none';
  const restingBg = showColTints
    ? (COLUMN_TINT[status] ?? 'bg-neutral-surface-sunken')
    : 'bg-neutral-surface-sunken';

  const {
    renderedTasks,
    overflowIds,
    overflowCount,
    expanded,
    showOverflowToggle,
    toggleOverflow,
    ceilingHidden,
    ceilingTotal,
    showMoreCeiling,
  } = useCellOverflow({
    tasks,
    cellCap,
    myResourceId,
    wipBandRaw,
    focusedCardId,
    over,
    isDragActive,
  });
  const overflowId = `cell-overflow-${phaseId}-${status}`;

  const revealAnimated = (taskId: string) => expanded && !over && overflowIds.has(taskId);

  const isEmpty = tasks.length === 0;
  const showRestingTick = isEmpty && !isDragActive;

  if (showRestingTick) {
    return (
      <div
        ref={setNodeRef}
        data-empty-cell="true"
        data-testid={`board-cell-${phaseId}-${trackKey}`}
        // `self-start` is load-bearing (#2427). A grid cell stretches to its row
        // by default, so in a lane made tall by one full column the empty
        // siblings became full-height blank tracks with a lonely tick floating
        // in the middle — on a project with several phases that pushes almost
        // everything below the fold. Sizing the resting cell to its own content
        // leaves the remainder as lane background instead of empty void.
        //
        // Only the RESTING cell shrinks: as soon as a drag starts
        // `showRestingTick` is false and the full-height cell below renders, so
        // the drop target is never smaller than the column it represents.
        className="self-start flex items-center justify-center border-l border-neutral-border min-h-[2rem]"
      >
        <div aria-hidden="true" className="w-8 h-px bg-neutral-border" />
      </div>
    );
  }

  return (
    <div
      ref={setNodeRef}
      data-testid={`board-cell-${phaseId}-${trackKey}`}
      className={[
        'rounded-card p-2 min-h-[120px] flex flex-col gap-[var(--board-card-gap,0.375rem)] transition-colors duration-100',
        over
          ? 'bg-brand-primary/5 border-l-2 border-brand-primary'
          : `${restingBg} border-l border-neutral-border`,
      ].join(' ')}
    >
      <CellWipNotice band={wipBand} limit={wipLimit} count={tasks.length} />
      <div id={overflowId} className="contents">
        {renderedTasks.map((task) => (
          <div
            key={task.id}
            // Cards revealed by opening the overflow animate in; the same cards
            // shown because a drag is hovering the cell must not (rule 70).
            className={revealAnimated(task.id) ? 'motion-safe:animate-empty-state-in' : undefined}
            onPointerDown={() => onCardFocus(task.id, trackKey, phaseId)}
            onFocusCapture={() => onCardFocus(task.id, trackKey, phaseId)}
          >
            <BoardCard
              task={task}
              density={density}
              onMenuMove={onMenuMove}
              columns={columns}
              isKeyboardFocused={focusedCardId === task.id}
              isDimmed={isOutsideSet(highlightedTaskIds, task.id)}
              isFilteredOut={isOutsideSet(facetMatchIds, task.id)}
              overallocByResource={overallocByResourcePerTask.get(task.id)}
              onShowDeps={onShowDeps}
              onShowRisks={onShowRisks}
              onChainHover={onChainHover}
              onCardClick={onCardClick}
              showEvm={showEvm}
              showCost={showCost}
              customFieldDefs={customFieldDefs}
              showReadiness={showReadiness}
              scopeActions={scopeActions}
              readOnly={readOnly}
            />
          </div>
        ))}
      </div>
      {/* Overflow disclosure (ADR-0420, rule 210): a real aria-expanded toggle,
          neutral tone (a capped cell is always under-WIP), reusing the ColumnStub
          tppm-mono count vocabulary. The hidden count is in the accessible name
          so color/glyph is never the only signal (rule 6). */}
      {showOverflowToggle && (
        <CellOverflowToggle
          expanded={expanded}
          hiddenCount={overflowCount}
          controlsId={overflowId}
          onToggle={toggleOverflow}
        />
      )}
      {ceilingHidden > 0 && (
        <button
          type="button"
          data-testid="cell-ceiling-more"
          aria-label={`Showing ${ceilingTotal - ceilingHidden} of ${ceilingTotal} cards. Show ${Math.min(RENDER_CEILING_STEP, ceilingHidden)} more`}
          onClick={showMoreCeiling}
          className="w-full min-h-[36px] flex items-center justify-center gap-1.5 rounded-card
            border border-neutral-border bg-neutral-surface text-neutral-text-secondary text-xs
            hover:bg-neutral-surface-raised hover:text-neutral-text-primary transition-colors
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-inset"
        >
          <span className="tppm-mono tabular-nums font-semibold">
            {ceilingTotal - ceilingHidden} of {ceilingTotal}
          </span>
          <span>shown · show {Math.min(RENDER_CEILING_STEP, ceilingHidden)} more</span>
        </button>
      )}
    </div>
  );
}

// Memoized so a drag-over (which changes `isOver` on at most two cells) or an
// unrelated board re-render skips every cell whose props are unchanged (issue
// 1520). `isOver` is a pre-computed boolean and the task lists / callbacks the
// parent passes are reference-stable, so the default shallow compare is correct.
const BoardCell = memo(BoardCellImpl);

// ---------------------------------------------------------------------------
// Phase lane row
// ---------------------------------------------------------------------------

interface PhaseLaneProps {
  phase: Phase;
  /** Board tracks in display order — one per status column, or one per named
   *  lane of it (#2967). See `features/board/statusLanes.ts`. */
  columns: BoardTrack[];
  /** Track key → this lane's cards for that cell. */
  tasksByTrack: Record<string, Task[]>;
  milestones: Task[];
  /**
   * The drag-over column *within this lane* (or null). Pre-computed by the parent
   * from the global `overCell` so only the one or two lanes actually under the
   * pointer get a changed prop — the rest keep `null` and their React.memo skips
   * the re-render (issue 1520). Passing the raw global `overCell` here would
   * re-render every lane on every drag-over tick.
   */
  overTrackKey: string | null;
  isDragActive: boolean;
  showWip: boolean;
  showColTints: boolean;
  density: BoardDensity;
  collapsed: boolean;
  /** Toggle this lane's collapse. Takes the lane's `phase.id` so the parent can
   *  pass one stable reference for every lane instead of a per-lane closure that
   *  would defeat the lane's React.memo (issue 1520). */
  onToggleCollapse: (phaseId: string) => void;
  /** Columns folded to stubs board-wide (issue 1459). */
  collapsedColumns: Set<TaskStatus>;
  /** Expand a folded column from a lane stub cell (issue 1459). */
  onExpandColumn: (status: TaskStatus) => void;
  /** This lane is the active focus target (issue 1460). */
  focused: boolean;
  /** Toggle phase-lane focus mode on this lane (issue 1460). Takes `phase.id` so
   *  the parent passes one stable reference across all lanes (issue 1520). */
  onToggleFocus: (phaseId: string) => void;
  onMenuMove: (task: Task, newStatus: TaskStatus) => void;
  // Optional: assignee-grouped lanes (324) pass none — a lane id there is a
  // resource, not a parent, so the add-task affordance is suppressed.
  onAddTask?: (phaseId: string, phaseName: string, isSynthetic?: boolean) => void;
  focusedCardId: string | null;
  highlightedTaskIds: Set<string> | null;
  /** Facet-filter match set (issue 1091) — null when no facet active. */
  facetMatchIds: Set<string> | null;
  overallocByResourcePerTask: Map<string, Map<string, number>>;
  onCardFocus: (taskId: string, trackKey: string, phaseId: string) => void;
  onShowDeps: (task: Task) => void;
  onShowRisks: (task: Task) => void;
  onChainHover: (taskId: string | null) => void;
  onCardClick: (task: Task, anchor: HTMLElement) => void;
  onOpenMilestone: (task: Task) => void;
  showEvm: EvmMode;
  showCost: boolean;
  customFieldDefs: ProjectCustomField[];
  /** Board-wide readiness-chip gate (#2430) — false when the chip is universal. */
  showReadiness: boolean;
  /** Sprint scope-injection accept/reject affordance (ADR-0102). */
  scopeActions: BoardCardScopeActions;
  /** Closed-sprint read-only (#1141): disables drag-to-assign on every card. */
  readOnly?: boolean;
  /** Per-status explicit column widths (issue 285), keyed by status. */
  columnWidths?: Record<string, number>;
  /** Explicit lane height in px (issue 285), or undefined for the natural height. */
  phaseHeight?: number;
  /** Persist a new clamped lane height (issue 285). */
  onResizeHeight: (phaseId: string, px: number) => void;
  /** Per-cell card cap (issue 1967, ADR-0420); `null` = off. */
  cellCap: number | null;
  /** Current user's resource id — exempts my-own cards from the cap. */
  myResourceId: string | null;
  /**
   * The cell currently offering a compose field, or null (#2952).
   *
   * Passed to every lane rather than only the owning one: `PhaseLane` is memoized, and
   * the target changes identity only when compose opens or closes, so lanes re-render
   * then and not on every board render.
   */
  composeTarget: ComposeTarget | null;
  composeIsPending: boolean;
  onComposeCommit: (name: string, opts?: { onError?: () => void }) => void;
  onComposeClose: () => void;
}

/**
 * Lane collapse/expand chevron. ~14px glyph plus an invisible expander to reach
 * the 44px touch target (rule 5) without disturbing the dense lane-header row.
 */
function LaneCollapseToggle({
  phaseId,
  phaseName,
  collapsed,
  onToggleCollapse,
  onKeyDown,
}: {
  phaseId: string;
  phaseName: string;
  collapsed: boolean;
  onToggleCollapse: (phaseId: string) => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onToggleCollapse(phaseId)}
      onKeyDown={onKeyDown}
      title={collapsed ? 'Expand lane  ]' : 'Collapse lane  ['}
      className="relative flex-shrink-0 text-neutral-text-secondary text-xs select-none
        focus:ring-2 focus:ring-brand-primary focus:outline-none rounded-control
        before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 before:content-['']"
      aria-expanded={!collapsed}
      aria-controls={`phase-${phaseId}-content`}
      aria-label={collapsed ? `Expand ${phaseName}` : `Collapse ${phaseName}`}
    >
      {collapsed ? '▸' : '▾'}
    </button>
  );
}

/**
 * Phase-lane focus toggle (issue 1460, ADR-0192 Part 3). Zooms the board to this
 * one lane (others hidden) via the ?focus= URL param; pressing it again, or the
 * focus banner's "Exit focus", clears it. Rendered in the lane meta header row so
 * the affordance sits with the phase it scopes to. 22px visual control plus an
 * invisible expander to reach the 44px touch target (rule 5).
 */
function LaneFocusToggle({
  phaseId,
  phaseName,
  focused,
  onToggleFocus,
}: {
  phaseId: string;
  phaseName: string;
  focused: boolean;
  onToggleFocus: (phaseId: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onToggleFocus(phaseId)}
      title={focused ? 'Exit focus' : `Focus on ${phaseName}`}
      data-testid={`focus-lane-${phaseId}`}
      aria-pressed={focused}
      aria-label={focused ? `Exit focus on ${phaseName}` : `Focus on ${phaseName}`}
      className={[
        'relative flex-shrink-0 w-[22px] h-[22px] flex items-center justify-center rounded-control border',
        focused
          ? 'border-brand-primary bg-brand-primary/10 text-brand-primary'
          : 'border-neutral-border bg-neutral-surface text-neutral-text-secondary hover:border-brand-primary/50 hover:text-brand-primary',
        'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
        "before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-[30px] before:-translate-x-1/2 before:-translate-y-1/2 before:content-['']",
      ].join(' ')}
    >
      <svg
        aria-hidden="true"
        width={13}
        height={13}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
      >
        <circle cx="8" cy="8" r="2.2" />
        <path d="M8 1v2.4M8 12.6V15M1 8h2.4M12.6 8H15" strokeLinecap="round" />
      </svg>
    </button>
  );
}

/**
 * A column collapsed board-wide (issue 1459) renders as a narrow empty stub
 * track in every lane so the lane stays aligned with the stubbed header;
 * clicking it expands the column back.
 *
 * Also registers the `${phaseId}:${status}` droppable id (issue 2679) so a
 * card can be dropped straight onto the stub without first expanding the
 * column. Unlike the collapsed-lane fix, this stub never swaps to the full
 * `BoardCell` during a drag: the column's 34px stub track is shared by the
 * board-wide header and every lane's milestone rail (`boardGridTemplate` /
 * `BOARD_STUB_W`), so widening it only here would break the cross-surface
 * column alignment those tracks depend on. Staying narrow but droppable is
 * the correct analog of the collapsed-lane treatment for this surface.
 */
function LaneColumnStubTrack({
  phaseId,
  col,
  count,
  isOver,
  onExpandColumn,
}: {
  phaseId: string;
  col: { status: TaskStatus; label: string };
  count: number;
  isOver: boolean;
  onExpandColumn: (status: TaskStatus) => void;
}) {
  const droppableId = `${phaseId}:${col.status}`;
  const { setNodeRef } = useDroppable({ id: droppableId });
  return (
    <button
      ref={setNodeRef}
      type="button"
      onClick={() => onExpandColumn(col.status)}
      title={`Expand ${col.label}`}
      aria-label={`Expand ${col.label} column`}
      data-testid={`lane-stub-${phaseId}-${col.status}`}
      className={[
        'border-l focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-inset transition-colors duration-100',
        isOver
          ? 'bg-brand-primary/5 border-l-2 border-brand-primary'
          : 'bg-neutral-surface-sunken/60 border-neutral-border hover:bg-neutral-surface-sunken',
      ].join(' ')}
    >
      {count > 0 && (
        <span className="sr-only">
          {count} task{count !== 1 ? 's' : ''}
        </span>
      )}
    </button>
  );
}

/**
 * A cell inside a collapsed lane: the card count only. An empty one shows a
 * dashed hollow "0" so a collapsed lane reads as "no cards", not "n/a" (#1943)
 * — matching the ColumnStub empty treatment (#1697) instead of a bare em-dash
 * (rule 201).
 *
 * Registers the same `${phaseId}:${status}` droppable id as `BoardCell`
 * (issue 2679): a collapsed lane previously rendered no droppable at all, so
 * on a board where every lane starts collapsed there were zero drop targets
 * anywhere. This keeps the compact collapsed presentation (no layout jump for
 * every collapsed lane on every drag) while making the surface participate —
 * the same "stay compact, but light up on drag-over" treatment the backlog
 * rail's own collapsed strip already gets via its unconditional `useDroppable`
 * (`BacklogBand.tsx`), rather than the rail's separate `forcedExpand` behavior
 * which serves a different direction (opening the list to drop *into* a
 * specific position).
 */
function CollapsedLaneCell({
  phaseId,
  trackKey,
  count,
  isOver,
}: {
  phaseId: string;
  /** Track identity (#2967) — equals the status unless the column has named lanes. */
  trackKey: string;
  count: number;
  isOver: boolean;
}) {
  const droppableId = `${phaseId}:${trackKey}`;
  const { setNodeRef } = useDroppable({ id: droppableId });
  return (
    <div
      ref={setNodeRef}
      data-testid={`board-cell-${phaseId}-${trackKey}`}
      className={[
        'p-2 min-h-[56px] flex items-center justify-center transition-colors duration-100',
        isOver
          ? 'bg-brand-primary/5 border-l-2 border-brand-primary'
          : 'bg-neutral-surface-sunken border-l border-neutral-border',
      ].join(' ')}
    >
      {count > 0 ? (
        <span className="text-xs text-neutral-text-secondary">
          {count} task{count !== 1 ? 's' : ''}
        </span>
      ) : (
        <>
          <span
            aria-hidden="true"
            className="tppm-mono tabular-nums text-xs font-bold min-w-[18px] px-1 py-px rounded-full border border-dashed border-neutral-border text-neutral-text-secondary text-center"
          >
            0
          </span>
          <span className="sr-only">0 cards, empty</span>
        </>
      )}
    </div>
  );
}

function PhaseLaneImpl({
  phase,
  columns,
  tasksByTrack,
  milestones,
  overTrackKey,
  isDragActive,
  showWip,
  showColTints,
  density,
  collapsed,
  onToggleCollapse,
  collapsedColumns,
  onExpandColumn,
  focused,
  onToggleFocus,
  onMenuMove,
  onAddTask,
  focusedCardId,
  highlightedTaskIds,
  overallocByResourcePerTask,
  onCardFocus,
  onShowDeps,
  onShowRisks,
  onChainHover,
  onCardClick,
  onOpenMilestone,
  showEvm,
  showCost,
  customFieldDefs,
  showReadiness,
  scopeActions,
  readOnly = false,
  facetMatchIds,
  columnWidths,
  phaseHeight,
  onResizeHeight,
  cellCap,
  myResourceId,
  composeTarget,
  composeIsPending,
  onComposeCommit,
  onComposeClose,
}: PhaseLaneProps) {
  const copy = useInboxCopy();
  const avg = phaseProgress(phase);
  const committedTaskCount = phase.tasks.filter(isTaskScheduled).length;
  const color = useContext(PhaseColorContext)(phase.id);
  // Backlog-only project (#386 / #387): the only way the root lane renders with
  // zero cards is the `phases` useMemo injecting it because the project has no
  // committed structure at all but does have a BACKLOG card to promote. A root
  // lane built from real work always has tasks.length > 0 by construction in
  // `buildPhases`. In that one empty case the "+ Add task" button reads
  // "Add to backlog" and the modal defaults status to BACKLOG — VoC consensus
  // on the BACKLOG-vs-TO-DO question. The name is now the project's own; the
  // synthetic "Project Tasks" label is gone with the synthetic lane (#2947).
  const isSynthetic = phase.id === 'root' && phase.tasks.length === 0;

  // Aggregate cost data for phase header (issue #189).
  const phaseBudgetAtCompletion = phase.tasks.reduce<number | null>((acc, t) => {
    if (t.budgetAtCompletion == null) return acc;
    return (acc ?? 0) + t.budgetAtCompletion;
  }, null);
  const phaseActualCost = phase.tasks.reduce<number | null>((acc, t) => {
    if (t.actualCost == null) return acc;
    return (acc ?? 0) + t.actualCost;
  }, null);

  // Keyboard [ / ] shortcuts collapse/expand the focused lane (issue #190).
  // Skip when focus is inside a form element to avoid capturing text input.
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (e.key === '[' && !collapsed) {
        e.preventDefault();
        onToggleCollapse(phase.id);
      }
      if (e.key === ']' && collapsed) {
        e.preventDefault();
        onToggleCollapse(phase.id);
      }
    },
    [collapsed, onToggleCollapse, phase.id],
  );

  const collapseToggle = (
    <LaneCollapseToggle
      phaseId={phase.id}
      phaseName={phase.name}
      collapsed={collapsed}
      onToggleCollapse={onToggleCollapse}
      onKeyDown={handleKeyDown}
    />
  );
  const focusToggle = (
    <LaneFocusToggle
      phaseId={phase.id}
      phaseName={phase.name}
      focused={focused}
      onToggleFocus={onToggleFocus}
    />
  );

  const badgeSuffix = phase.badge ? `, ${phase.badge.toLowerCase()}` : '';
  return (
    <div
      role="group"
      aria-label={`${phase.name} swimlane${badgeSuffix}`}
      className="relative border-b border-neutral-border last:border-b-0"
    >
      {!collapsed && milestones.length > 0 && (
        <PhaseMilestoneRail
          milestones={milestones}
          columns={columns}
          collapsedColumns={collapsedColumns}
          columnWidths={columnWidths}
          onOpenTask={onOpenMilestone}
        />
      )}
      <div
        id={`phase-${phase.id}-content`}
        className="relative grid gap-[var(--board-col-gap,0.5rem)] p-2 w-max min-w-full"
        style={{
          gridTemplateColumns: boardGridTemplate(columns, collapsedColumns, columnWidths),
          // Explicit lane height (issue 285): a min-height so the lane grows to the
          // dragged size but a card is never forced below its own minimum.
          minHeight: !collapsed && phaseHeight ? `${phaseHeight}px` : undefined,
        }}
      >
        {/* Phase meta — LaneMeta atom (issue 208). The outer wrapper is the
            sticky-left sidebar (issue 1458): pinned during horizontal scroll, with
            a sunken background that matches the lane so body cards passing
            behind it (and behind the card's rounded corners) stay hidden. */}
        <div className="sticky left-0 z-[5] bg-neutral-surface-sunken">
          <div className="rounded-card overflow-hidden border border-neutral-border/40 min-w-0 bg-neutral-surface h-full">
            <LaneMeta
              phaseId={phase.id}
              phaseName={phase.name}
              badge={phase.badge}
              avgProgress={avg}
              taskCount={phase.tasks.length}
              committedTaskCount={committedTaskCount}
              railColor={color}
              onAddTask={onAddTask ? () => onAddTask(phase.id, phase.name, isSynthetic) : undefined}
              addTaskLabel={isSynthetic ? copy.addTo : undefined}
              collapseToggle={collapseToggle}
              focusToggle={focusToggle}
              showCost={showCost}
              phaseBudgetAtCompletion={phaseBudgetAtCompletion}
              phaseActualCost={phaseActualCost}
            />
            <div className="px-[11px] pb-2">
              <PhaseSummaryChips phase={phase} />
            </div>
            {/* The lane compose field (#2952) — rendered in the lane's own meta panel,
                directly under the `+` that opened it, rather than inside the
                destination cell. The cell would have been the more literal reading of
                "lands where its position implies", but a lane does not always render
                one: the synthetic backlog lane and a collapsed or stubbed column each
                have a `+` and no cell to host a field, so the affordance would open
                nothing. Anchoring it to the control keeps it reachable from every lane
                that offers it, and the destination is stated in words instead — which
                is what the touch bar already does, and for the same reason. */}
            {composeTarget?.phaseId === phase.id && (
              <div className="px-[11px] pb-2">
                <LaneComposeField
                  laneName={composeTarget.laneName}
                  destinationLabel={composeTarget.destinationLabel}
                  isPending={composeIsPending}
                  onCommit={onComposeCommit}
                  onClose={onComposeClose}
                />
              </div>
            )}
          </div>
        </div>

        {/* Column cells. A column collapsed board-wide (issue 1459) renders as a
            narrow empty stub track in every lane so the lane stays aligned
            with the stubbed header; clicking the header stub expands it. */}
        {columns.map((col) => {
          const cellCount = tasksByTrack[col.key]?.length ?? 0;
          const colIsOver = isDragActive && overTrackKey === col.key;
          if (collapsedColumns.has(col.status)) {
            return (
              <LaneColumnStubTrack
                key={col.key}
                phaseId={phase.id}
                col={col}
                count={cellCount}
                isOver={colIsOver}
                onExpandColumn={onExpandColumn}
              />
            );
          }
          if (collapsed) {
            return (
              <CollapsedLaneCell
                key={col.key}
                phaseId={phase.id}
                trackKey={col.key}
                count={cellCount}
                isOver={colIsOver}
              />
            );
          }
          return (
            <BoardCell
              key={col.key}
              phaseId={phase.id}
              status={col.status}
              trackKey={col.key}
              tasks={tasksByTrack[col.key] ?? EMPTY_TASKS}
              isOver={overTrackKey === col.key}
              isDragActive={isDragActive}
              showWip={showWip}
              showColTints={showColTints}
              density={density}
              wipLimit={col.wipLimit}
              onMenuMove={onMenuMove}
              columns={columns}
              focusedCardId={focusedCardId}
              highlightedTaskIds={highlightedTaskIds}
              facetMatchIds={facetMatchIds}
              overallocByResourcePerTask={overallocByResourcePerTask}
              onCardFocus={onCardFocus}
              onShowDeps={onShowDeps}
              onShowRisks={onShowRisks}
              onChainHover={onChainHover}
              onCardClick={onCardClick}
              showEvm={showEvm}
              showCost={showCost}
              customFieldDefs={customFieldDefs}
              showReadiness={showReadiness}
              scopeActions={scopeActions}
              readOnly={readOnly}
              cellCap={cellCap}
              myResourceId={myResourceId}
            />
          );
        })}
        {/* Drag the bottom edge to resize this lane's height (issue 285). Expanded
            lanes only — a collapsed lane has no resizable body. */}
        {!collapsed && (
          <PhaseResizeHandle label={phase.name} onResize={(px) => onResizeHeight(phase.id, px)} />
        )}
      </div>
    </div>
  );
}

// Memoized so a board re-render driven by state that doesn't touch this lane
// (a search keystroke, another lane's drag-over via the pre-computed `overStatus`,
// an unrelated toolbar toggle) skips the lane entirely (issue 1520). Effective
// only because the parent's `laneProps` now feeds reference-stable values —
// stable task-aware callbacks, hoisted empty fallbacks, and a memoized columns
// array — instead of per-lane closures.
const PhaseLane = memo(PhaseLaneImpl);

// ---------------------------------------------------------------------------
// localStorage-backed hooks
// ---------------------------------------------------------------------------

/** Persist collapsed lane IDs per project (issue #190). */
function useBoardCollapsedLanes(projectId: string) {
  const storageKey = `trueppm.board.${projectId}.collapsedLanes`;

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set<string>();
    }
  });

  const toggle = useCallback(
    (id: string) => {
      setCollapsedIds((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        try {
          localStorage.setItem(storageKey, JSON.stringify([...next]));
        } catch {
          /* ignore */
        }
        return next;
      });
    },
    [storageKey],
  );

  const collapseAll = useCallback(
    (ids: string[]) => {
      const next = new Set(ids);
      try {
        localStorage.setItem(storageKey, JSON.stringify([...next]));
      } catch {
        /* ignore */
      }
      setCollapsedIds(next);
    },
    [storageKey],
  );

  const expandAll = useCallback(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([]));
    } catch {
      /* ignore */
    }
    setCollapsedIds(new Set<string>());
  }, [storageKey]);

  return { collapsedIds, toggle, collapseAll, expandAll };
}

/**
 * Persist collapsed *column* (status) IDs per project (issue 1459, ADR-0192 Part 2).
 *
 * Mirrors `useBoardCollapsedLanes` but keyed on TaskStatus and stored under a
 * sibling localStorage key. Collapsing is a vertical operation — a column
 * folded here renders as a stub across every phase lane — so the state is
 * board-wide, not per-lane. localStorage-only by ADR-0192 (no server model);
 * the blob is a plain string[] of statuses, forward-compatible because an
 * unknown status simply never matches a rendered column.
 */
function useBoardCollapsedColumns(projectId: string) {
  const storageKey = `trueppm.board.${projectId}.collapsedColumns`;

  const [collapsedColumns, setCollapsedColumns] = useState<Set<TaskStatus>>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return new Set<TaskStatus>(raw ? (JSON.parse(raw) as TaskStatus[]) : []);
    } catch {
      return new Set<TaskStatus>();
    }
  });

  const persist = useCallback(
    (next: Set<TaskStatus>) => {
      try {
        localStorage.setItem(storageKey, JSON.stringify([...next]));
      } catch {
        /* ignore */
      }
    },
    [storageKey],
  );

  const toggleColumn = useCallback(
    (status: TaskStatus) => {
      setCollapsedColumns((prev) => {
        const next = new Set(prev);
        if (next.has(status)) next.delete(status);
        else next.add(status);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const expandColumn = useCallback(
    (status: TaskStatus) => {
      setCollapsedColumns((prev) => {
        if (!prev.has(status)) return prev;
        const next = new Set(prev);
        next.delete(status);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const expandAllColumns = useCallback(() => {
    const empty = new Set<TaskStatus>();
    persist(empty);
    setCollapsedColumns(empty);
  }, [persist]);

  return { collapsedColumns, toggleColumn, expandColumn, expandAllColumns };
}

/**
 * Persist card density preference globally across all projects (issue #193).
 * Below md (768px) the board auto-selects compact density; the user can
 * override for the session. Crossing back above md clears the mobile override
 * and restores the persisted desktop preference (issue #224).
 */
function useBoardDensity() {
  const storageKey = 'trueppm.board.density';

  const [storedDensity, setStoredDensity] = useState<BoardDensity>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw === 'compact' || raw === 'comfortable' || raw === 'detailed') return raw;
    } catch {
      /* ignore */
    }
    return 'comfortable';
  });

  // Session-only override applied when the user manually changes density on mobile.
  // Cleared when the viewport grows past md so desktop preference resumes.
  const [mobileOverride, setMobileOverride] = useState<BoardDensity | null>(null);

  const [isMobile, setIsMobile] = useState<boolean>(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  );

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const handler = (e: MediaQueryListEvent) => {
      setIsMobile(e.matches);
      if (!e.matches) setMobileOverride(null);
    };
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const density: BoardDensity = isMobile ? (mobileOverride ?? 'compact') : storedDensity;

  const setDensity = useCallback(
    (d: BoardDensity) => {
      if (isMobile) {
        setMobileOverride(d);
      } else {
        try {
          localStorage.setItem(storageKey, d);
        } catch {
          /* ignore */
        }
        setStoredDensity(d);
      }
    },
    [isMobile, storageKey],
  );

  return { density, setDensity, isMobile };
}

// ---------------------------------------------------------------------------
// Mobile snap-scroll board (v3 case 8)
// ---------------------------------------------------------------------------

function composeDestinationLabelFor(
  isQueueLayout: boolean,
  copy: InboxCopy,
  mobileActiveStatus: TaskStatus,
  columns: ReadonlyArray<{ status: TaskStatus; label: string }>,
): string {
  if (isQueueLayout) return copy.listName;
  return columns.find((c) => c.status === mobileActiveStatus)?.label ?? 'Board';
}

interface MobileComposeControlsProps {
  projectId: string | null | undefined;
  readOnly: boolean;
  composeOpen: boolean;
  fabRef: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
  destinationLabel: string;
  onCommit: (name: string, opts?: { onError?: () => void }) => void;
  isPending: boolean;
  onClose: () => void;
}

/**
 * Mobile FAB (issue 605, retargeted #2952) — opens the touch compose bar
 * targeting the group in view: BACKLOG under the Queue layout, else the
 * snapped-to status column. `md:hidden` keeps it phone-only; the desktop
 * lane "+" affordances cover create above the breakpoint.
 *
 * `!readOnly` is new and is a fix, not a tightening: the FAB was gated on
 * `projectId` alone while every other write affordance on this board
 * (lane "+", rail capture, drag, Move-to) already honored `readOnly`, so
 * a Viewer on a phone — and anyone on a closed sprint — got a live "+"
 * that opened a create form the server would refuse. Web rule 302: no
 * rights means the apparatus is ABSENT, not disabled.
 *
 * The bar replaces the FAB while it is open rather than sitting under it
 * — two "add a task" controls on a phone screen is the multiplicity this
 * package exists to remove.
 */
function MobileComposeControls({
  projectId,
  readOnly,
  composeOpen,
  fabRef,
  onOpen,
  destinationLabel,
  onCommit,
  isPending,
  onClose,
}: MobileComposeControlsProps) {
  if (!projectId || readOnly) return null;
  if (composeOpen) {
    return (
      <MobileComposeBar
        destinationLabel={destinationLabel}
        onCommit={onCommit}
        isPending={isPending}
        onClose={onClose}
      />
    );
  }
  return (
    <button
      ref={fabRef}
      type="button"
      onClick={onOpen}
      title="Add task"
      className="fixed bottom-[max(4rem,calc(var(--offline-banner-top,0px)+8px))] right-4 w-14 h-14 rounded-full bg-brand-primary
            border border-brand-primary-dark text-neutral-text-inverse flex items-center justify-center
            text-2xl font-light md:hidden z-10
            focus:ring-2 focus:ring-white focus:ring-offset-2
            focus:ring-offset-brand-primary"
      aria-label="Add task"
    >
      +
    </button>
  );
}

/** Epic grouping names the epic in the lane header, so cards draw no chip. */
const NO_EPIC_CHIPS: ReadonlyMap<string, string> = new Map();

/** The board-wide card lookups, in one wrapper so the tree below nests once. */
function BoardContexts({
  crumbs,
  colorFor,
  epicNames,
  copy,
  children,
}: {
  crumbs: ComponentProps<typeof LaneCrumbProvider>['value'];
  colorFor: (id: string) => string;
  epicNames: ReadonlyMap<string, string>;
  copy: InboxCopy;
  children: ReactNode;
}) {
  return (
    <PhaseColorContext.Provider value={colorFor}>
      <LaneCrumbProvider value={crumbs}>
        <InboxCopyContext.Provider value={copy}>
          <EpicNameProvider value={epicNames}>{children}</EpicNameProvider>
        </InboxCopyContext.Provider>
      </LaneCrumbProvider>
    </PhaseColorContext.Provider>
  );
}

/** The card that follows the pointer during a drag. */
function BoardDragPreview({
  task,
  columns,
}: {
  task: Task | null;
  columns: ComponentProps<typeof BoardCard>['columns'];
}) {
  if (!task) return null;
  return <BoardCard task={task} isOverlay onMenuMove={() => {}} columns={columns} />;
}

export function BoardView() {
  // document.title for this route is set at the router level (router.tsx
  // `handle.title`) — see RouteTitle (issue 1915, completes #1327 A4).
  const {
    projectId,
    projectIdOrNull,
    projectIdOrUndefined,
    currentRole,
    canShareBoard,
    canConfigureBoard,
  } = useBoardIdentity(useProjectId());
  // This board has no undo key. Without the claim, ⌘Z after a delete from the drawer
  // would reach the template banner above it and undo the whole template.
  useClaimUndoForDeletes(projectIdOrNull);
  const [shareOpen, setShareOpen] = useState(false);
  // The changeset's grouping key (ADR-1477 §3, D10): Board drags never group
  // with Grid restructures, and arriving here closes the open group.
  useEffect(() => {
    setChangesetSurface('board');
  }, []);
  const {
    columns: rawColumns,
    save: saveBoardConfig,
    isLoading: boardConfigLoading,
    loadFailed: boardConfigFailed,
    retry: retryBoardConfig,
  } = useBoardConfig(projectIdOrNull);
  const { tasks, isLoading, error } = useScheduleTasks();
  // Board-local transient notices (web rule 183). Two writers, both ephemeral and
  // both about the drop that just happened: the scope-injection notice (#1140 — a
  // drop into the ACTIVE sprint creates a pending scope-change) and the read-only
  // demo's refusal (ADR-1198 — the card kept its new column and nothing was saved).
  // Declared above `useUpdateTaskStatus` because the hook takes the setter.
  const [dropNotice, setDropNotice] = useState<{ key: number; text: string } | null>(null);
  const showDropNotice = useCallback((text: string) => {
    // A fresh `key` on every call so two identical drops still re-trigger the notice
    // and reset its dismiss timer — `BoardDropNotice`'s documented contract.
    setDropNotice({ key: Date.now(), text });
  }, []);
  const updateStatus = useUpdateTaskStatus({ onDemoRefusal: showDropNotice });
  // Board offline (ADR-0220): hydrate the offline card-status queue, seed the
  // board from the last cached fetch when opened offline, and flush queued moves
  // on reconnect. Scoped to card-status moves; all other writes keep ADR-0205.
  useBoardOffline(projectIdOrNull);
  const queueReorder = useQueueReorder(projectIdOrNull);
  const canManageBacklog = useCanManageBacklog(projectIdOrUndefined);
  // BACKLOG cards live in the band above the phase grid (ADR-0057), not in an
  // inline column inside each phase. The visible-column list excludes BACKLOG
  // even when the saved board config marks it visible — that flag governs the
  // (now-deprecated) inline column, not the band.
  // Memoized (issue 1520): a per-render `.filter()` result is a new array identity
  // every render, which would ripple into `handleMenuMove`'s dep list and every
  // `columns` prop, defeating the BoardCell/PhaseLane/BoardCard memoization.
  const COLUMNS = useMemo(
    () => rawColumns.filter((c) => c.visible && c.status !== 'BACKLOG'),
    [rawColumns],
  );

  // Named board lanes (#2967) — the SECOND axis, over the five canonical
  // statuses. `TRACKS` is what the grid draws: one track per column when that
  // column configures no lanes (which is every board today, and makes the track
  // key identical to the status), one track per lane when it does. `COLUMNS`
  // stays the status-level list every status-level control reads — the
  // collapsed-columns banner, the card's "Move to…" menu, the export.
  const laneKeyIndex = useMemo(() => buildLaneKeyIndex(COLUMNS), [COLUMNS]);
  const laned = useMemo(() => hasNamedLanes(COLUMNS), [COLUMNS]);
  const trackKeyOf = useCallback(
    (task: Task) => resolveTrackKey(task, laneKeyIndex),
    [laneKeyIndex],
  );
  const laneTrackKeys = useMemo(
    () =>
      expandColumnTracks(COLUMNS)
        .filter((t) => t.laneKey !== null)
        .map((t) => t.key),
    [COLUMNS],
  );

  // Board resize (issue 285). Per-column widths (keyed by status) override the
  // zoom-driven --board-col-w track; per-phase heights (keyed by phase id) set a
  // lane min-height. Both persist to localStorage and clamp on write.
  const { widths: columnWidths, setWidth: setColumnWidth } = useBoardColumnWidths();
  const { heights: phaseHeights, setHeight: setPhaseHeight } = useBoardPhaseHeights();

  const [searchParams, setSearchParams] = usePageSearchParams();
  // Must stay above the sprint scope: both seed the URL on mount, functional
  // `setSearchParams` calls do not queue, so the last writer wins. `?sprint=` has to be
  // last; the facets still apply from state.
  const { facetFilters, onFacetsChange } = useBoardFacets(projectId, searchParams, setSearchParams);

  const toolbarPrefs = useBoardToolbarPrefs();
  // Board sprint view (#429, #1141). The selected sprint scopes the phase
  // columns to a single sprint; `null` = Project view (all committed tasks).
  // Persisted in the `?sprint=` URL param (a distinct, shareable axis from the
  // `?view=` saved views) so a sprint board link can be shared. The backlog band
  // is unaffected — it stays the intake source you drag from.
  const {
    sprints,
    selectedSprintId,
    selectedSprint,
    selectedSprintName,
    setSelectedSprintId,
    widenToAllSprints,
    sprintClosed,
    sprintStateUnknown,
  } = useBoardSprintScope(projectId, searchParams, setSearchParams, {
    seedDefault: toolbarPrefs.groupBy !== 'sprint',
  });

  const readOnly = boardReadOnly(currentRole, sprintClosed, sprintStateUnknown);
  // Create is withheld in the read-only demo; drag is not (see `boardCanCompose`).
  const { isDemoReadOnly } = useDemoMode();
  const canCompose = boardCanCompose(readOnly, isDemoReadOnly);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [overCell, setOverCell] = useState<string | null>(null); // `${phaseId}:${status}`
  const [sort, setSort] = useState<BoardSortKey>('priority');
  const [showWip, setShowWip] = useState(true);
  const [showColTints, setShowColTints] = useState(true);
  // `isSynthetic` flags the phase-less Project Tasks lane (#386) — when true,
  // TaskFormModal opens with status defaulting to BACKLOG and the modal title
  // reads "Add to backlog" rather than "Add to Project Tasks". Issue #387.
  // The cell currently offering the lane compose field (#2952). This replaced
  // `addTaskPhase`, which existed only to open `TaskFormModal` from the lane `+`.
  // The modal's `status` override is gone with it: the mobile FAB stopped opening a
  // form in !2051, so nothing had set that field since — it was already dead.
  const [composeTarget, setComposeTarget] = useState<ComposeTarget | null>(null);
  const navigate = useNavigate();
  // The status column currently snapped into view on the mobile board (issue 605)
  // — drives the FAB's create-into-visible-group default. Seeded to the first
  // column and kept in sync by MobileBoard's IntersectionObserver.
  const [mobileActiveStatus, setMobileActiveStatus] = useState<TaskStatus>('NOT_STARTED');
  // Touch compose bar (#2952) — what the mobile FAB opens now that it no longer
  // opens a form.
  const [composeOpen, setComposeOpen] = useState(false);
  // The bar replaces the FAB while open, so closing it unmounts whatever had
  // focus. Hand it back to the control the user pressed (WCAG 2.4.3).
  const composeFabRef = useRef<HTMLButtonElement>(null);
  const [riskLinkedOnly, setRiskLinkedOnly] = useState(false);
  // Tech-debt filter (ADR-0178, #1076) — transient board toggle that narrows to
  // type=tech_debt so a team can see remediation work distinctly. Not part of a
  // saved view; it's a quick lens, like the at-risk toggle's intent.
  const [debtOnly, setDebtOnly] = useState(false);
  const [evmMode, setEvmMode] = useState<EvmMode>('off');
  const [showCost, setShowCost] = useState(false);
  // Built-in view filter state (issue #191)
  const [cpOnly, setCpOnly] = useState(false);
  const [dueSoonDays, setDueSoonDays] = useState<number | null>(null);
  // "My tasks" filter (issue #198) — default by role, persisted per-user-per-project.
  const myTasksFilter = useMyTasksFilter(projectIdOrUndefined);
  const { resourceId: myResourceId } = useCurrentUserResourceId(projectIdOrUndefined);
  // Active when the user has opted in AND has a resource on the project. If the
  // user has no resource and no email match, mineActive is true but myResourceId
  // is null — phaseTaskMap below resolves that to "zero matches" so the
  // dedicated empty state renders.
  const mineActive = myTasksFilter.enabled && !myTasksFilter.isLoading;
  // Active saved/built-in view ID — synced to ?view= URL param
  const [activeViewId, setActiveViewId] = useState<string | null>(() => searchParams.get('view'));
  // Keyboard focus (issue #195) — focused card + last-focused column for L/H traversal.
  const [focusedCardId, setFocusedCardId] = useState<string | null>(null);
  // The focused board TRACK (#2967) — a status on an unladen column,
  // `status#laneKey` on a named lane. Keyboard column traversal walks tracks, so
  // L/H steps into each lane rather than skipping a column's inner structure.
  const [focusedColumn, setFocusedColumn] = useState<string | null>(null);
  const [focusedPhaseId, setFocusedPhaseId] = useState<string | null>(null);
  // Overlay state — only one is open at a time.
  const [showCheatsheet, setShowCheatsheet] = useState(false);
  // "Recently deleted" task Trash (#2494, ADR-0689) — recovery that outlives the
  // delete Undo toast. Every member may open it; per-row Restore is server-gated.
  const [taskTrashOpen, setTaskTrashOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [depTask, setDepTask] = useState<Task | null>(null);
  const [riskTask, setRiskTask] = useState<Task | null>(null);
  // Card popover (issue #304) — single instance at a time. Anchor is the
  // originating card element; required for desktop placement and for
  // returning focus on close. selectedTaskId drives the TaskDetailDrawer
  // mount (folded #265 in via the popover's "Open detail" CTA).
  const [popoverTask, setPopoverTask] = useState<Task | null>(null);
  const [popoverAnchor, setPopoverAnchor] = useState<HTMLElement | null>(null);
  // Drawer selection round-trips `?task=` so a `/board?task=<id>` deep-link opens
  // the card and every open/close survives a refresh or link-copy (issue #2031).
  // The shared hook seeds from the initializer and mirrors back with the guard
  // that stops the mount write from clobbering `?sprint=`.
  const [selectedTaskId, setSelectedTaskId] = useUrlSelectedId('task');
  useScrollLinkedCardIntoView();
  // Board activity feed panel (ADR-0160, issue 1261) — open state persisted per project,
  // mirroring the SprintPanel/FlowAnalyticsPanel disclosure convention.
  const activityStorageKey = `trueppm.board.${projectId}.activityPanel.open`;
  const [activityOpen, setActivityOpen] = useState(false);
  useEffect(() => {
    try {
      setActivityOpen(window.localStorage.getItem(activityStorageKey) === 'true');
    } catch {
      // localStorage unavailable (private mode) — default closed.
    }
  }, [activityStorageKey]);
  const toggleActivity = useCallback(() => {
    setActivityOpen((v) => {
      const next = !v;
      try {
        window.localStorage.setItem(activityStorageKey, String(next));
      } catch {
        // best-effort persistence
      }
      return next;
    });
  }, [activityStorageKey]);
  // Daily standup walk-the-board mode (issue 1278, ADR-0166). State lives in the URL
  // (?standup=1) — a focused "drive the room" mode is shareable to a projector tab and
  // survives refresh, unlike the localStorage-persisted activity rail.
  const standupOpen = searchParams.get('standup') === '1';
  const openStandup = useCallback(() => {
    setSearchParams((prev: URLSearchParams) => {
      prev.set('standup', '1');
      return prev;
    });
  }, [setSearchParams]);
  const closeStandup = useCallback(() => {
    setSearchParams(
      (prev: URLSearchParams) => {
        prev.delete('standup');
        return prev;
      },
      { replace: true },
    );
  }, [setSearchParams]);
  // Phase-lane focus mode (issue 1460, ADR-0192 Part 3). Like ?standup=, the focused
  // phase lives in the URL (?focus=<phaseId>) so the zoomed-in view is
  // shareable to a teammate or projector tab and survives refresh. Other URL
  // scope params (?sprint=, ?q=) are preserved by the functional updater, so a
  // focus link keeps the active-sprint scope alongside it (VoC: Alex).
  const focusedLanePhaseId = searchParams.get('focus');
  const setFocusLane = useCallback(
    (phaseId: string) => {
      setSearchParams((prev: URLSearchParams) => {
        prev.set('focus', phaseId);
        return prev;
      });
    },
    [setSearchParams],
  );
  const exitFocusLane = useCallback(() => {
    setSearchParams((prev: URLSearchParams) => {
      prev.delete('focus');
      return prev;
    });
  }, [setSearchParams]);
  const toggleFocusLane = useCallback(
    (phaseId: string) => {
      if (focusedLanePhaseId === phaseId) exitFocusLane();
      else setFocusLane(phaseId);
    },
    [focusedLanePhaseId, exitFocusLane, setFocusLane],
  );
  // Dim non-connected cards (#182) — null means no highlight active.
  const [highlightedTaskIds, setHighlightedTaskIds] = useState<Set<string> | null>(null);
  const [chainHoverTaskId, setChainHoverTaskId] = useState<string | null>(null);
  const ariaLiveRef = useRef<HTMLDivElement>(null);

  // Board card search (issue 323, ADR-0145). The query mirrors to ?q= for shareable
  // links; matching IDs feed the existing dim plumbing via effectiveHighlightIds.
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState<string>(() => searchParams.get('q') ?? '');
  const onSearchQueryChange = useCallback(
    (q: string) => {
      setSearchQuery(q);
      setSearchParams(
        (prev: URLSearchParams) => {
          if (q.trim()) prev.set('q', q);
          else prev.delete('q');
          return prev;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const {
    matchIds: searchMatchIds,
    matchCount: searchMatchCount,
    isSearching,
  } = useBoardCardSearch(projectId, searchQuery);
  // Search dimming reuses the issue-182 dep-chain dim set. A query with matches takes
  // precedence over a transient dep-hover highlight; an empty query (or one that
  // matches nothing) leaves the board undimmed so it never greys out wholesale.
  const effectiveHighlightIds = searchDimSet(searchQuery, searchMatchIds, highlightedTaskIds);

  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const onClearAllFacets = useCallback(() => onFacetsChange(EMPTY_FACETS), [onFacetsChange]);
  const toggleFilterPanel = useCallback(() => setFilterPanelOpen((v) => !v), []);
  // The empty state's clear buttons unmount with it, so focus goes to the filter
  // trigger, which is always in the toolbar, rather than to <body> (WCAG 2.4.3).
  const focusAfterFilterClear = useCallback(() => filterTriggerRef.current?.focus(), []);

  // Snapshot of current toolbar state for "Save view" — keeps the dropdown in sync.
  // filters always carries the live facet state (never `undefined`) so saving
  // captures "no filters active" as explicitly as it captures an active set —
  // the round trip must be lossless in both directions (#1918).
  const currentViewConfig: BoardViewConfig = useMemo(
    () => ({
      sort,
      showWip,
      showColTints,
      evmMode,
      showCost,
      riskLinkedOnly,
      cpOnly: cpOnly || undefined,
      dueSoonDays: dueSoonDays ?? undefined,
      filters: facetFilters,
    }),
    [
      sort,
      showWip,
      showColTints,
      evmMode,
      showCost,
      riskLinkedOnly,
      cpOnly,
      dueSoonDays,
      facetFilters,
    ],
  );

  const applyViewConfig = useCallback(
    (config: Partial<BoardViewConfig>, viewId: string | null) => {
      if (config.sort !== undefined) setSort(config.sort);
      if (config.showWip !== undefined) setShowWip(config.showWip);
      if (config.showColTints !== undefined) setShowColTints(config.showColTints);
      if (config.evmMode !== undefined) setEvmMode(config.evmMode);
      if (config.showCost !== undefined) setShowCost(config.showCost);
      if (config.riskLinkedOnly !== undefined) setRiskLinkedOnly(config.riskLinkedOnly);
      setCpOnly(config.cpOnly ?? false);
      setDueSoonDays(config.dueSoonDays ?? null);
      // Facets are reset unconditionally on every view switch (like cpOnly /
      // dueSoonDays above), not merged: a built-in quick filter has no opinion
      // on facets and should clear whatever was active, while a saved view's
      // config.filters is the sole source of truth for what to restore (#1918).
      onFacetsChange(config.filters ?? EMPTY_FACETS);
      setActiveViewId(viewId);
      // Sync view ID to URL for deep links
      if (viewId) {
        setSearchParams(
          (prev: URLSearchParams) => {
            prev.set('view', viewId);
            return prev;
          },
          { replace: true },
        );
      } else {
        setSearchParams(
          (prev: URLSearchParams) => {
            prev.delete('view');
            return prev;
          },
          { replace: true },
        );
      }
    },
    [setSearchParams, onFacetsChange],
  );

  const {
    collapsedIds,
    toggle: toggleCollapse,
    collapseAll,
    expandAll,
  } = useBoardCollapsedLanes(projectId);
  const { collapsedColumns, toggleColumn, expandColumn, expandAllColumns } =
    useBoardCollapsedColumns(projectId);
  // The tracks the grid actually draws. Collapse is status-level — folding
  // "Review" folds every lane inside it — so the fold happens here, once, and
  // the header row, the milestone rail and every phase lane build their grid
  // from this identical list. That shared list is what holds them aligned.
  const TRACKS = useMemo(
    () => collapseTracks(expandColumnTracks(COLUMNS), collapsedColumns),
    [COLUMNS, collapsedColumns],
  );
  const { density, setDensity, isMobile } = useBoardDensity();

  // Custom-field marks on cards (#2144): the showOnCard subset, sorted by order,
  // gated by the per-user board master switch. Empty when muted so BoardCard renders
  // no field band. Memoized on the fields + the switch so the cards' React.memo holds.
  const { fields: allCustomFields } = useProjectCustomFields(projectId);
  const cardCustomFieldDefs = useMemo<ProjectCustomField[]>(
    () =>
      toolbarPrefs.showCustomFieldsOnCards
        ? allCustomFields.filter((f) => f.showOnCard).sort((a, b) => a.order - b.order)
        : [],
    [allCustomFields, toolbarPrefs.showCustomFieldsOnCards],
  );

  // On a phone the rail / drawer phase-grid layouts are unusable, so default a
  // user who never explicitly picked a layout to the mobile-friendly Queue
  // (issue 605). An explicit desktop choice is preserved across the breakpoint.
  // "Switch to Queue" on the phone's hidden-backlog notice (#4305) is a per-visit
  // override, never written to the stored preference: the stored Rail/Drawer is the
  // user's desktop choice and must survive a look at the backlog on a phone. Any
  // explicit pick from the layout menu drops the override and is stored as usual.
  const [mobileQueueOverride, setMobileQueueOverride] = useState(false);
  const { setLayout: storeLayout } = toolbarPrefs;
  const setLayoutFromMenu = useCallback(
    (layout: BoardLayoutVariant) => {
      setMobileQueueOverride(false);
      storeLayout(layout);
    },
    [storeLayout],
  );
  const effectiveLayout = resolveEffectiveLayout(toolbarPrefs, isMobile, mobileQueueOverride);
  // Effective swimlane grouping (324).
  const storedGroupMode: BoardGroupMode = toolbarPrefs.groupBy;
  const { data: projectDetail } = useProject(projectIdOrNull);
  const iterationLabel = useIterationLabel(projectIdOrUndefined);

  // WIP-creep trend arrows (issue 1213). The CFD daily per-status counts already
  // carry each column's recent occupancy; read them at board level so the header
  // arrows are always-on (passive creep detection is the point). The default
  // window shares its TanStack Query key with FlowAnalyticsPanel, so opening the
  // panel reuses this cache rather than re-fetching. Suppressed / errored reads
  // yield no series → no arrow (ADR-0104; trend is enhancement-only chrome).
  const { data: flowMetrics } = useFlowMetrics(projectIdOrNull);
  const wipTrendSeriesByStatus = useMemo(() => {
    const map: Partial<Record<TaskStatus, number[]>> = {};
    if (!flowMetrics || flowMetrics.flow_metrics_suppressed) return map;
    const cfdStatuses = ['BACKLOG', 'NOT_STARTED', 'IN_PROGRESS', 'REVIEW', 'COMPLETE'] as const;
    for (const status of cfdStatuses) {
      map[status] = flowMetrics.cfd.map((row) => row.counts[status]);
    }
    return map;
  }, [flowMetrics]);

  // Sprint scope-injection approve-gate (ADR-0102). The active sprint carries
  // `pending_count`; a team-owned actor (role >= ADMIN) can open the review
  // slide-over. The server is the real gate — this only hides the affordance.
  const { sprint: activeSprint } = useActiveSprint(projectIdOrNull);
  const activeSprintId = useMemo(() => activeSprint?.id ?? null, [activeSprint]);
  const canManageScope = useCanManageScope(projectIdOrUndefined);
  const [scopeReviewOpen, setScopeReviewOpen] = useState(false);
  const { acceptOne: acceptScope, rejectOne: rejectScope } = useScopeChangeActions(
    projectIdOrNull,
    activeSprintId,
  );
  // rules 149/150: accept confirms, single reject offers an Undo re-add (#2149).
  // The hook toasts failures; this adds the positive path, same as the panel.
  const { confirmAccepted, confirmRejectedWithUndo } = useScopeDecisionFeedback(
    projectIdOrNull,
    activeSprintId,
  );
  const { projectName, methodology, boardCadence } = boardProjectMeta(projectDetail);
  const { sprintGroupingAvailable, groupMode } = resolveGroupMode(
    storedGroupMode,
    projectDetail?.effective_methodology ?? methodology,
  );
  // `sprints` is the first page only, so a long history can push the live
  // sprints off it (#480); read those too while their names head the lanes.
  const liveSprints = useLiveSprints(groupMode === 'sprint' ? projectIdOrNull : null);
  const laneSprints = useMemo(() => [...sprints, ...liveSprints], [sprints, liveSprints]);
  const { setGroupBy } = toolbarPrefs;
  const changeGroupBy = useCallback(
    (mode: BoardGroupMode) => {
      setGroupBy(mode);
      // A one-sprint scope would leave sprint grouping with a single lane.
      if (mode === 'sprint' && groupMode !== 'sprint') widenToAllSprints();
    },
    [setGroupBy, groupMode, widenToAllSprints],
  );
  const copy = inboxCopyFor(projectDetail?.effective_methodology ?? methodology);

  // The task payload carries no color; the phases read (the one Settings writes
  // through, so the cache is shared) does. Until it resolves, rails are hashed.
  const { phases: savedPhases } = useProjectPhases(projectId);
  const colorFor = useMemo(
    () =>
      phaseColorResolver(
        new Map(savedPhases.flatMap((p) => (p.color ? [[p.id, p.color] as const] : []))),
      ),
    [savedPhases],
  );
  // Map a pending card to its latest pending scope-change row id (the
  // accept/reject target) before firing the mutation. ADR-0102.
  const pendingScopeChangeId = useCallback((task: Task): string | undefined => {
    return (task.sprintScopeChanges ?? []).filter((sc) => sc.status === 'pending' && sc.id).at(-1)
      ?.id;
  }, []);
  const scopeActions: BoardCardScopeActions = useMemo(
    () => ({
      canManage: canManageScope,
      offline: typeof navigator !== 'undefined' && !navigator.onLine,
      onAccept: (task: Task) => {
        const id = pendingScopeChangeId(task);
        if (id) acceptScope.mutate(id, { onSuccess: () => confirmAccepted(task.name) });
      },
      onReject: (task: Task) => {
        const id = pendingScopeChangeId(task);
        if (id)
          rejectScope.mutate(id, {
            onSuccess: () => confirmRejectedWithUndo(task.id, task.name),
          });
      },
    }),
    [
      canManageScope,
      pendingScopeChangeId,
      acceptScope,
      rejectScope,
      confirmAccepted,
      confirmRejectedWithUndo,
    ],
  );

  // Space-held click-drag panning of the board grid (issue 1265). While Space is
  // held, `shouldSuppressDrag` gates the pointer sensor so a pointer-down pans
  // the scroll container instead of lifting a card; releasing Space restores
  // normal @dnd-kit drag. `scrollRef` attaches to the desktop grid scroller.
  const {
    setScrollEl: setBoardScrollEl,
    scrollEl: boardScrollEl,
    isSpaceHeld: isBoardPanArmed,
    isPanning: isBoardPanning,
    shouldSuppressDrag,
  } = useSpaceDragPan();

  // Vertical-overflow probe for the bottom edge-fade affordance (#1962). On
  // macOS/touch the auto-hiding scrollbar is the only "more below" cue, so a
  // card clipped at the fold reads as truncation; the fade renders only while
  // content sits below the scroll position.
  const hasScrollBelow = useHasScrollBelow(boardScrollEl);
  const hasScrollRight = useHasScrollRight(boardScrollEl);

  const sensors = useSensors(
    useSensor(SpaceAwarePointerSensor, {
      activationConstraint: { distance: 4 },
      shouldSuppressActivation: shouldSuppressDrag,
    }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor),
  );

  const createTask = useCreateTask(projectIdOrNull);

  // Partition BACKLOG cards out of the phase tree (ADR-0057). Summary tasks
  // never have BACKLOG status, so the isSummary check is defensive — it would
  // otherwise be unreachable. The committed half drives buildPhases; the
  // backlog half drives the BacklogBand above the grid.
  // ⌘K handoff (issue 1609): the rail's search box opens the shared command
  // palette rather than owning its own capture overlay.
  const openCommandPalette = useCommandPaletteStore((s) => s.setOpen);
  const { committedTasks, backlogTasks } = useMemo(() => {
    const committed: Task[] = [];
    const backlog: Task[] = [];
    for (const t of tasks ?? []) {
      if (t.status === 'BACKLOG' && !t.isSummary) {
        backlog.push(t);
      } else if (selectedSprintId && t.sprintId !== selectedSprintId && !t.isSummary) {
        // Sprint view (#429): a committed task not in the selected sprint is
        // hidden from the phase columns. Summary tasks are kept so their phase
        // lane still renders as a drop target for pulling cards into the sprint.
        continue;
      } else {
        committed.push(t);
      }
    }
    return { committedTasks: committed, backlogTasks: backlog };
  }, [tasks, selectedSprintId]);

  // Facet-filter derivation (issue 1091). Pure client-side over the already-loaded
  // committed cards. `facetMatchIds` is null when no facet is active (nothing
  // dimmed); otherwise it is the set of card ids matching the active facets, and
  // any card not in it is dimmed (30% + aria-hidden). "Now" is captured once per
  // render so overdue/this-week are stable across the pass.
  const facetsActive = isFacetsActive(facetFilters);
  const assigneeOptions = useMemo(() => collectAssigneeOptions(committedTasks), [committedTasks]);
  const assigneeNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const opt of assigneeOptions) m.set(opt.resourceId, opt.name);
    return m;
  }, [assigneeOptions]);
  // Label facet options + id→name map (ADR-0400) — derived from the labels on the
  // board's committed cards, mirroring the assignee-facet derivation above.
  const labelOptions = useMemo(() => collectLabelOptions(committedTasks), [committedTasks]);
  const labelNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const opt of labelOptions) m.set(opt.id, opt.name);
    return m;
  }, [labelOptions]);
  // Readiness chip gate (#2430): the chip is a *comparative* signal, so it is
  // suppressed board-wide when every visible card carries the same readiness —
  // a `baselined` chip on all of them is noise, not information. Decided here
  // (not in the card) so BoardCard stays unaware of board-view state, mirroring
  // the `cardCustomFieldDefs` contract.
  const showReadinessOnCards = useMemo(
    () => readinessIsInformative(committedTasks),
    [committedTasks],
  );
  const facetMatchIds = useMemo(() => {
    if (!facetsActive) return null;
    const now = new Date();
    const ids = new Set<string>();
    for (const t of committedTasks) {
      if (t.isSummary) continue;
      if (matchesFacets(t, facetFilters, now)) ids.add(t.id);
    }
    return ids;
  }, [facetsActive, committedTasks, facetFilters]);
  const facetMatchCount = facetMatchIds?.size ?? 0;

  // A saved view can outlive a label it filters on (#2394): #2385 made the
  // label filter persist, so deleting the label afterwards leaves a dangling id
  // that silently widens the board. Resolve against the project's label CATALOG,
  // never the card-derived `labelNameById` — that map omits live labels no
  // visible card carries, so it cannot tell "deleted" from "unused".
  const { data: labelCatalog } = useLabels(projectId ?? undefined);
  const { views: savedViews, update: updateSavedView } = useBoardSavedViews(projectId ?? null);
  const activeSavedView = savedViews.find((v) => v.id === activeViewId) ?? null;
  const danglingLabelIds = useMemo(
    () => missingLabelIds(activeSavedView?.config, labelCatalog),
    [activeSavedView, labelCatalog],
  );
  const facetCount = activeFacetCount(facetFilters);

  // Announce filter changes to assistive tech (issue 1091 AC; the issue 1033 aria
  // omission this explicitly guards against). Skips the initial mount so a plain
  // page load stays silent; a shared link with facets announces on first change.
  const facetAnnounceRef = useRef(false);
  useEffect(() => {
    if (!facetAnnounceRef.current) {
      facetAnnounceRef.current = true;
      return;
    }
    const node = ariaLiveRef.current;
    if (!node) return;
    node.textContent = facetsActive
      ? `${facetCount} filter${facetCount === 1 ? '' : 's'} active, ${facetMatchCount} card${
          facetMatchCount === 1 ? '' : 's'
        } match`
      : 'Filters cleared';
  }, [facetsActive, facetCount, facetMatchCount]);

  // Epic id → display name (364), built from the full task set: an epic story's
  // parent epic may sit outside the committed/in-sprint slice, so deriving names
  // from `committedTasks` alone would mislabel lanes. Epics are real Task rows
  // (type='epic') returned by the same schedule query.
  const epicNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of tasks ?? []) {
      if (t.taskType === 'epic') m.set(t.id, t.name);
    }
    return m;
  }, [tasks]);

  // Where each card renders, and the deeper container it wears as a crumb —
  // the single source both the lanes and the drop path read, so a drop can
  // never disagree with what was drawn (#2947).
  const laneIndex = useMemo(() => buildLaneIndex(committedTasks), [committedTasks]);
  // `laneIndex` places only the cards on the grid. A backlog card has a lane too, and it
  // decides whether a drop or "File under…" moves the card or only changes its status.
  const laneIndexAll = useMemo(() => buildLaneIndex(tasks ?? []), [tasks]);
  // Narrowed to just the crumb so the context value changes only when a card's
  // containing phase changes, not on every lane recompute.
  const laneCrumbs = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const [id, placement] of laneIndex) {
      if (placement.crumb) m.set(id, placement.crumb);
    }
    return m;
  }, [laneIndex]);

  const phases = useMemo<Phase[]>(() => {
    // Epic grouping (364): one lane per parent epic + a "(No epic)" lane. A pure
    // client lens over the same cards — read-only (the epic FK is edited from the
    // card drawer, never by dragging between lanes).
    if (groupMode === 'epic') {
      return buildEpicLanes(committedTasks, epicNameById);
    }
    // Sprint grouping (608): a client lens over the same cards, like the other
    // two; a sprint change goes through the card, never a lane drop (ADR-0102).
    if (groupMode === 'sprint') {
      return buildSprintLanes(committedTasks, laneSprints, {
        noun: iterationLabel,
        pinEmptyActive: !selectedSprintId,
      });
    }
    // Assignee grouping (324): one lane per primary assignee + an Unassigned
    // lane. A pure client view over the same cards — no synthetic root/backlog
    // injection (that is phase-mode promote-target plumbing, 386).
    if (groupMode === 'assignee') {
      return buildAssigneeLanes(committedTasks);
    }
    const built = buildPhases(committedTasks, projectName);
    // #386: a project with no committed structure but at least one backlog card
    // still needs a drop target, so the rail/drawer's "drag right onto a phase"
    // affordance has somewhere to land (`parent_id = null`). That is the one
    // case where the root lane renders empty — it is still the project node,
    // named after the project, not a synthetic catch-all (#2947).
    const hasRootLane = built.some((p) => p.id === ROOT_LANE_ID);
    if (!hasRootLane && built.length === 0 && backlogTasks.length > 0) {
      built.push({
        id: ROOT_LANE_ID,
        name: projectName ?? 'Project',
        summaryTask: undefined,
        tasks: [],
        isRoot: true,
      });
    }
    return built;
  }, [
    committedTasks,
    backlogTasks.length,
    groupMode,
    epicNameById,
    projectName,
    laneSprints,
    iterationLabel,
    selectedSprintId,
  ]);

  // Board PDF export (issue 326, ADR-0159). An off-screen `BoardPrintLayout`
  // (mounted below) is rasterized on demand; we render it from the same
  // already-filtered `phases`/`COLUMNS` the live board draws, so the export
  // honors the active sprint scope and saved-view filters with no re-derivation.
  const { user: currentUser } = useCurrentUser();
  const { role: boardRole, isError: boardRoleIsError = false } =
    useCurrentUserRole(projectIdOrUndefined);
  const currentUserName = displayNameOf(currentUser);
  const boardPrintRef = useRef<HTMLDivElement>(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  // The print surface mounts only while an export is in flight (not on every
  // render) so its duplicate projection of every card/column/phase name never
  // collides with the live board's text nodes — which would otherwise break
  // single-match queries across the app and the board's own tests.
  const [exportRequested, setExportRequested] = useState(false);
  // Where the in-flight export goes (issue 1971) — set together with `exportRequested`.
  const [exportDestination, setExportDestination] = useState<BoardExportDestination>('download');
  const boardPrintData = useMemo(
    () =>
      buildBoardPrintData({
        projectName: projectName ?? 'Board',
        sprintName: selectedSprintName ?? null,
        columns: COLUMNS.map((c) => ({ status: c.status, label: c.label })),
        lanes: phases.map((p) => ({ id: p.id, name: p.name, tasks: p.tasks })),
        userName: currentUserName ?? null,
        generatedAtLabel: fmtUtcLong(new Date().toISOString()),
        filters: {
          myTasks: myTasksFilter.enabled,
          atRisk: riskLinkedOnly,
          techDebt: debtOnly,
          showCost,
          searchQuery,
          // BoardView holds the active view id but not its name (a child control
          // fetches the saved-views list); the sprint + filter context below
          // carry the scope, so a named view is intentionally not surfaced here.
          savedViewName: null,
        },
      }),
    [
      projectName,
      selectedSprintName,
      COLUMNS,
      phases,
      currentUserName,
      myTasksFilter.enabled,
      riskLinkedOnly,
      debtOnly,
      showCost,
      searchQuery,
    ],
  );

  // Requesting an export only flips `exportRequested`, which mounts the print
  // surface (below). The rasterize itself runs in the effect once the node is
  // committed to the DOM — so the layout exists for exactly the export and
  // never lingers to duplicate the board's text.
  const onExportPdf = useCallback(
    (destination: BoardExportDestination = 'download') => {
      if (exportRequested || exportingPdf) return;
      setExportDestination(destination);
      setExportRequested(true);
    },
    [exportRequested, exportingPdf],
  );

  useEffect(() => {
    if (!exportRequested) return;
    const node = boardPrintRef.current;
    let cancelled = false;
    setExportingPdf(true);
    void (async () => {
      try {
        if (node) {
          await exportBoardPdf(node, {
            fileName: boardPdfFileName(projectName ?? 'board', new Date().toISOString()),
            destination: exportDestination,
          });
          // We cannot tell whether the user printed or canceled the OS dialog, so
          // the copy says only that it opened — never "Printed".
          if (exportDestination === 'print' && !cancelled) toast.success('Print dialog opened');
        }
      } catch {
        if (!cancelled) {
          toast.error(
            exportDestination === 'print'
              ? "Couldn't prepare the board for printing — try again."
              : "Couldn't generate the PDF — try again.",
          );
        }
      } finally {
        if (!cancelled) {
          setExportingPdf(false);
          setExportRequested(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [exportRequested, exportDestination, projectName]);

  // Demotion confirmation candidate (ADR-0057, Option C) — set by handleDragEnd
  // when a NOT_STARTED card is dropped on the band; cleared on confirm/cancel.
  const [backlogDemoteCandidate, setBacklogDemoteCandidate] = useState<Task | null>(null);

  // Deferred WIP-breach move (#2050) — when a drop / keyboard move would push a
  // column past its WIP limit, the move is stashed here behind a styled
  // alertdialog instead of a native window.confirm fired mid-gesture. `perform`
  // is the full move (mutate + aria-live + drop notice) executed on confirm.
  const [wipMoveCandidate, setWipMoveCandidate] = useState<{
    breach: WipBreach;
    taskName: string;
    perform: () => void;
  } | null>(null);

  // Keyboard "Schedule…" dialog (#318, rule 135) — opened from a BacklogCard's
  // ··· action. Single instance like BacklogDemoteConfirmDialog. The trigger
  // ref returns focus to the originating ··· button on close.
  const [scheduleDialogTask, setScheduleDialogTask] = useState<Task | null>(null);
  const scheduleTriggerRef = useRef<HTMLElement | null>(null);
  const handleScheduleRequest = useCallback((task: Task, trigger: HTMLElement) => {
    scheduleTriggerRef.current = trigger;
    setScheduleDialogTask(task);
  }, []);
  const handleScheduleDialogClose = useCallback(() => {
    setScheduleDialogTask(null);
    scheduleTriggerRef.current?.focus();
    scheduleTriggerRef.current = null;
  }, []);

  // Every task grouping the three layouts read (grid cells, mobile snap lists,
  // queue list) plus the live per-status counts the WIP-limit guard needs before
  // issuing a move mutation (#232). Derived from one shared filter definition.
  const sortCell = useCallback((list: Task[]) => sortTasksBy(list, sort), [sort]);
  const boardFilters = useMemo(
    () => ({ cpOnly, dueSoonDays, mineActive, myResourceId, debtOnly, riskLinkedOnly }),
    [cpOnly, dueSoonDays, mineActive, myResourceId, debtOnly, riskLinkedOnly],
  );
  const lensActive = laneFilterActive({ cpOnly, dueSoonDays, debtOnly, riskLinkedOnly });
  const { phaseTaskMap, mobileTasksByStatus, queueTasks, totalByStatus, myCountByStatus } =
    useBoardTaskMaps({
      phases,
      allTasks: tasks,
      filters: boardFilters,
      sortCell,
      trackKeyOf,
      laneKeys: laneTrackKeys,
    });
  const lanes = visibleLanes(phases, focusedLanePhaseId, phaseTaskMap, {
    cpOnly,
    dueSoonDays,
    mineActive,
    debtOnly,
    riskLinkedOnly,
  });

  // Why the board, or one phone column, shows no card. Every surface reads its copy from
  // here, so none can blame a filter or an iteration that is not what emptied it.
  const { boardReason, columnReasons } = useMemo(() => {
    const drawnStatuses = new Set(COLUMNS.map((c) => c.status));
    const scope = {
      // Epic grouping turns epics into lanes, so they are not cards there.
      isCard: (t: Task) => groupMode !== 'epic' || t.taskType !== 'epic',
      isDrawn: (t: Task) => drawnStatuses.has(t.status),
      selectedIterationId: selectedSprintId,
      filtersOn: lensActive,
      mineOn: mineActive,
      myResourceId,
    };
    const all = tasks ?? [];
    const byStatus: Partial<Record<TaskStatus, EmptyReason>> = {};
    for (const status of drawnStatuses) {
      byStatus[status] = emptyReason({ ...scope, tasks: all.filter((t) => t.status === status) });
    }
    return { boardReason: emptyReason({ ...scope, tasks: all }), columnReasons: byStatus };
  }, [tasks, COLUMNS, groupMode, selectedSprintId, lensActive, mineActive, myResourceId]);

  // Facets dim cards instead of removing them, so at zero matches a banner replaces a
  // board that would read as broken. When the board has no cards even without the facets,
  // they are not the reason, and the empty state below names the one that is.
  const surfaceHasCards = boardSurfaceHasCards({
    layout: effectiveLayout,
    isMobile,
    queueTasks,
    columns: COLUMNS,
    mobileTasksByStatus,
    lanes,
    phaseTaskMap,
  });
  const facetZeroMatch = facetsActive && facetMatchCount === 0 && surfaceHasCards;

  // The ways out an empty board offers. Each clears everything that could leave the board
  // empty again after the press, because a button that swaps one empty state for another
  // has not done what it says.
  const { setEnabled: setMyTasksEnabled } = myTasksFilter;
  const clearEmptyCauses = ({ mine, iteration }: { mine: boolean; iteration: boolean }) => {
    if (lensActive || facetsActive) {
      applyViewConfig({ riskLinkedOnly: false }, null);
      setDebtOnly(false);
    }
    if (mine) setMyTasksEnabled(false);
    if (iteration) setSelectedSprintId(null);
    // Each setter above also writes the URL, but `setSearchParams` calls in one tick do not
    // queue: the last one wins. So one last write carries all of it.
    setSearchParams(
      (prev: URLSearchParams) => {
        if (lensActive || facetsActive) {
          prev.delete('view');
          writeFacetsToParams(prev, EMPTY_FACETS);
        }
        if (iteration) prev.delete('sprint');
        return prev;
      },
      { replace: true },
    );
    focusAfterFilterClear();
  };
  const keepIteration = keepsIterationOnShowAll(effectiveLayout, boardReason);

  // Board-wide count per TRACK (#2967), for the header badge above a named lane.
  // Only computed when lanes exist: on an unladen board the header falls back to
  // `totalByStatus`, which is the same number by construction.
  const totalByTrack = useMemo(() => {
    if (!laned) return undefined;
    const counts: Record<string, number> = {};
    for (const phase of phases) {
      for (const task of phase.tasks) {
        const key = trackKeyOf(task);
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
    return counts;
  }, [laned, phases, trackKeyOf]);

  // Lookup index for jump-to-card from popovers (#182, #195) and milestone classification.
  const taskIndex = useMemo(() => {
    const m = new Map<string, Task>();
    for (const t of tasks ?? []) m.set(t.id, t);
    return m;
  }, [tasks]);

  // Phase → milestone tasks (issue #187).  Milestones live on the same WBS branch
  // as their phase but are flagged via is_milestone.
  const milestonesByPhase = useMemo(() => {
    const m = new Map<string, Task[]>();
    for (const t of tasks ?? []) {
      if (!t.isMilestone) continue;
      const phaseId = t.parentId ?? 'root';
      const list = m.get(phaseId) ?? [];
      list.push(t);
      m.set(phaseId, list);
    }
    return m;
  }, [tasks]);

  // Resource overallocation (issue #184) — peak factor per (resource, task).
  // Returns Map<task_id, Map<resource_id, factor>> for fast per-card lookup.
  const overalloc = useBoardOverallocation(projectId);
  const overallocByResourcePerTask = useMemo(() => {
    const out = new Map<string, Map<string, number>>();
    for (const [pairKey, factor] of overalloc.overallocByPair.entries()) {
      const [resourceId, taskId] = pairKey.split(':');
      const inner = out.get(taskId) ?? new Map<string, number>();
      inner.set(resourceId, factor);
      out.set(taskId, inner);
    }
    return out;
  }, [overalloc.overallocByPair]);

  // Dim non-connected cards (#182) — fetch dep edges only when hovering a chain icon.
  const chainHoverDeps = useTaskDependencies(chainHoverTaskId);
  useEffect(() => {
    if (!chainHoverTaskId) {
      setHighlightedTaskIds(null);
      return;
    }
    if (chainHoverDeps.isLoading) return;
    const connected = new Set<string>([chainHoverTaskId]);
    for (const e of chainHoverDeps.predecessors) connected.add(e.predecessorId);
    for (const e of chainHoverDeps.successors) connected.add(e.successorId);
    setHighlightedTaskIds(connected);
  }, [
    chainHoverTaskId,
    chainHoverDeps.isLoading,
    chainHoverDeps.predecessors,
    chainHoverDeps.successors,
  ]);

  const activeTask = useMemo(
    () => (activeId ? (tasks?.find((t) => t.id === activeId) ?? null) : null),
    [activeId, tasks],
  );

  const focusedTask = focusedCardId ? taskIndex.get(focusedCardId) : null;

  // Phase-name + phase-color lookups for the queue layout (#384). Keyed by
  // summary-task id with 'root' as the sentinel for parentless tasks.
  const phaseNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const phase of phases) m.set(phase.id, phase.name);
    return m;
  }, [phases]);

  // Single writer for the board's aria-live region (rule 105) so every move
  // path — drag, keyboard Move-to, demote confirm — announces the same way.
  const announce = useCallback((text: string) => {
    if (ariaLiveRef.current) ariaLiveRef.current.textContent = text;
  }, []);

  // WIP-limit guard (#232, #2050): if the destination column is at or over its
  // limit and the task isn't already there, defer the move behind a styled
  // confirm dialog instead of a native window.confirm mid-drop.
  // Toggle-independent (rule 176; #2169): the confirm is a process guardrail, so
  // — like the always-on breach chip — it must NOT be gated on the cosmetic
  // `showWip` display toggle. Only the numeric badge obeys `showWip`; a breach
  // still gates the move even with chips hidden.
  const guardWipThenMove = useCallback(
    (fromStatus: TaskStatus, toStatus: TaskStatus, taskName: string, perform: () => void) => {
      const breach =
        toStatus !== fromStatus ? wipBreachInfo(COLUMNS, totalByStatus, toStatus) : null;
      if (breach) {
        setWipMoveCandidate({ breach, taskName, perform });
        return;
      }
      perform();
    },
    [COLUMNS, totalByStatus],
  );

  const handleDragStart = useCallback((event: DragStartEvent) => {
    setActiveId(String(event.active.id));
  }, []);

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      const overId = event.over?.id;
      if (!overId) {
        setOverCell(null);
        return;
      }
      const cellId = String(overId); // `${phaseId}:${trackKey}` or BACKLOG_BAND_DROPPABLE_ID
      // Backlog band: highlight unless the dragged card is already in backlog.
      if (cellId === BACKLOG_BAND_DROPPABLE_ID) {
        if (activeTask?.status === 'BACKLOG') setOverCell(null);
        else setOverCell(cellId);
        return;
      }
      const [, newTrackKey] = cellId.split(':');
      // Don't highlight source cell (rule 103). Compared on the TRACK, not the
      // status: with named lanes on (#2967) a drag from Review→QA never leaves
      // the status, and a status-level compare would suppress the only feedback
      // telling the user the drop will land somewhere new.
      if (activeTask && newTrackKey === trackKeyOf(activeTask)) {
        setOverCell(null);
      } else {
        setOverCell(cellId);
      }
    },
    [activeTask, trackKeyOf],
  );

  // Drop onto the BACKLOG band above the phase grid (ADR-0057).
  const dropOnBacklogBand = useCallback(
    (task: Task) => {
      // A closed sprint or a Viewer is read-only board-wide (#2680): drag is
      // already disabled per backlog card (`BacklogCard`'s `useDraggable`),
      // but guard the drop handler too so the mutation below can never fire
      // regardless of which affordance triggered it — the same defense in
      // depth as `handleMenuMove`'s `readOnly` check.
      if (readOnly) return;
      // No-op when already in backlog — drag dropped back onto the band.
      if (task.status === 'BACKLOG') return;
      // Lock at IN_PROGRESS+: work has begun (or finished), demoting back to
      // BACKLOG would erase momentum/history. The card simply doesn't move;
      // we announce via the live region so the keyboard/SR path isn't silent.
      if (task.status === 'IN_PROGRESS' || task.status === 'REVIEW' || task.status === 'COMPLETE') {
        announce(copy.cannotMoveBack(task.name));
        return;
      }
      // NOT_STARTED (TO DO): committed but not started — open the deliberate-
      // decision dialog (VoC outcome, Option C). Sarah's mobile concern is
      // mitigated by a focus-first confirm button + Esc-to-cancel.
      if (task.status === 'NOT_STARTED') {
        setBacklogDemoteCandidate(task);
        return;
      }
      // ON_HOLD (legacy) follows the same guard pattern as a backlog item —
      // it's not a committed delivery, so demote it without confirmation.
      updateStatus.mutate({ projectId, taskId: task.id, status: 'BACKLOG' });
      announce(copy.moved(task.name));
    },
    [announce, copy, projectId, readOnly, updateStatus],
  );

  // Drop into a `${phaseId}:${status}` grid cell — the status move, plus the
  // phase-lane re-parent (#2681, on any phase-grouped board) and the
  // sprint-view assignment that ride with it.
  const dropOnCell = useCallback(
    (task: Task, cellId: string) => {
      // Same read-only defense in depth as `dropOnBacklogBand` above: a
      // backlog card dragged onto a phase cell (promote-by-drag, #2680) must
      // not fire the status PATCH for a Viewer or on a closed sprint, even
      // though `BacklogCard`'s drag is already disabled at the source.
      if (readOnly) return;
      const [newPhaseId, newTrackKey] = cellId.split(':');
      if (!newTrackKey) return;
      // A cell id names a TRACK (#2967): the status, plus the named lane inside
      // it when the column has one. Splitting them here is what keeps `status`
      // canonical on the wire — the lane rides alongside it, never inside it.
      const { status: newStatus, laneKey: newLaneKey } = parseTrackKey(newTrackKey);
      // #2681: re-parenting is keyed on `groupMode === 'phase'`, so every
      // phase-lane drop re-parents. It was previously gated on a mode toggle,
      // which meant a cross-phase drop on the default phase-grouped board moved
      // the status but left parentId alone and the card snapped back on the next
      // render. The deliberate assignee/epic status-only asymmetry below
      // (drag-to-reassign isn't available yet) is untouched.
      // Compare against the lane the card is actually IN, not its parentId.
      // Under the case 16 rule those differ for any card below a nested
      // container: a card parented to `2.3 Electrical` renders in lane `2`, so
      // keying on parentId would read a drop back onto its own lane as a
      // re-parent and flatten it out of `2.3` (#2947).
      const currentLaneId = laneIndexAll.get(task.id)?.laneId ?? ROOT_LANE_ID;
      const phaseChanged = groupMode === 'phase' && newPhaseId !== currentLaneId;
      // Sprint view drag-to-assign (#429): dropping a card into a phase while
      // scoped to a PLANNED/ACTIVE sprint it isn't yet in assigns it to that
      // sprint. The backend auto-sets sprint_pending for an ACTIVE sprint
      // (ADR-0102 post-activation injection); PLANNED links are part of the
      // commitment baseline with no pending gate. A COMPLETED sprint view is
      // read-only for assignment — we never back-date scope into a closed sprint.
      // Computed ahead of the WIP guard so both the immediate and the
      // deferred-confirm paths share one move definition.
      const assignSprintId = sprintAssignTarget(selectedSprint, task);
      // Cross-lane drag under assignee (324), epic (364) or sprint (608) grouping never
      // changes that field; a status change in the same drop still applies.
      const reassignDeferred = isReassignDeferred(task, newPhaseId, groupMode, assignSprintId);
      // A same-status, same-phase drop is still a real move when it crosses into
      // a different named lane (#2967) — that is the whole point of the second
      // axis, so the no-op guard has to be evaluated on the track.
      const trackChanged = trackKeyOf(task) !== newTrackKey;
      if (newStatus === task.status && !phaseChanged && !trackChanged) {
        if (reassignDeferred) {
          announce(reassignDeferredNotice(task.name, groupMode, iterationLabel.lower));
        }
        return;
      }
      const performMove = () => {
        updateStatus.mutate({
          projectId,
          taskId: task.id,
          status: newStatus,
          ...(phaseChanged ? { parentId: newPhaseId } : {}),
          ...(assignSprintId ? { sprintId: assignSprintId } : {}),
          // Sent only on a laned board, so an unladen one PATCHes exactly the
          // body it always has. `''` is meaningful: it clears the lane when a
          // card lands in a column that has none.
          ...(laned ? { boardLane: newLaneKey ?? '' } : {}),
        });
        const column = COLUMNS.find((c) => c.status === newStatus);
        // Name the LANE when the drop lands in one — "moved to Review" is not an
        // honest announcement of a Review → QA move (#2967).
        const laneLabel = newLaneKey
          ? (column?.lanes?.find((l) => l.key === newLaneKey)?.label ?? null)
          : null;
        const colLabel = laneLabel
          ? `${column?.label ?? newStatus} · ${laneLabel}`
          : (column?.label ?? newStatus);
        const intoSprint = assignSprintId ? ` and added to ${selectedSprint?.name}` : '';
        const reassignNote = reassignDeferred ? ' — reassign from the card' : '';
        announce(`${task.name} moved to ${colLabel}${intoSprint}${reassignNote}`);
        // Scope-injection drop toast (#1140): only an ACTIVE-sprint assignment
        // creates a pending scope-change (ADR-0102 post-activation injection). A
        // PLANNED-sprint link is part of the commitment baseline (no pending
        // gate), and a plain status move assigns nothing — neither toasts.
        if (assignSprintId && selectedSprint?.state === 'ACTIVE') {
          setDropNotice({
            key: Date.now(),
            text: `Added to ${iterationLabel.singular} ${selectedSprint.name} as pending scope — awaiting acceptance.`,
          });
        }
      };
      guardWipThenMove(task.status, newStatus, task.name, performMove);
    },
    [
      announce,
      COLUMNS,
      laned,
      trackKeyOf,
      groupMode,
      guardWipThenMove,
      iterationLabel,
      laneIndexAll,
      projectId,
      readOnly,
      selectedSprint,
      updateStatus,
    ],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { over } = event;
      setActiveId(null);
      setOverCell(null);

      // Card status change, and a phase move when the board is phase-grouped
      const overId = over?.id;
      if (!overId || !activeTask) return;
      if (String(overId) === BACKLOG_BAND_DROPPABLE_ID) {
        dropOnBacklogBand(activeTask);
        return;
      }
      dropOnCell(activeTask, String(overId));
    },
    [activeTask, dropOnBacklogBand, dropOnCell],
  );

  const handleDragCancel = useCallback(() => {
    setActiveId(null);
    setOverCell(null);
  }, []);

  // Name the dragged card on pickup/cancel instead of dnd-kit's raw-UUID
  // default (#2203); the move outcome is announced via ariaLiveRef on drag end.
  const dndAnnouncements = useMemo(() => taskDndAnnouncements(tasks), [tasks]);

  const handleMenuMove = useCallback(
    (task: Task, newStatus: TaskStatus) => {
      // A closed-sprint board is read-only: drag is already disabled per card
      // (useSortable disabled), but the keyboard "Move to…" menu is a second
      // write path into the same status mutation. Guard it here so a closed
      // sprint can never be mutated regardless of which affordance triggers the
      // move — the banner alone was purely cosmetic (issue 1512).
      if (readOnly) return;
      guardWipThenMove(task.status, newStatus, task.name, () => {
        updateStatus.mutate({ projectId, taskId: task.id, status: newStatus });
        const colLabel = COLUMNS.find((c) => c.status === newStatus)?.label ?? newStatus;
        announce(`${task.name} moved to ${colLabel}`);
      });
    },
    [announce, COLUMNS, guardWipThenMove, projectId, readOnly, updateStatus],
  );

  /**
   * The lane `+` (#2952, case 18's last disposition row).
   *
   * It used to open `TaskFormModal` — a whole form, over the board, to add one row.
   * The table said **demote** it into the Designer; that ruling was amended, because
   * routing it through `?author=` drops what this affordance actually carries. The
   * synthetic phase-less lane commits `BACKLOG` and a real phase commits
   * `NOT_STARTED`, and that default is not incidental — it is #387's VoC outcome,
   * which resolved the BACKLOG-vs-TO-DO tension on purpose. Since #2967 a cell also
   * carries a named lane. The Designer has no representation for any of it.
   *
   * So it is **promoted** on the Inbox `Capture` precedent: a surface doing a
   * genuinely different job keeps its affordance. Placing a card *in this cell* is not
   * authoring a plan row. What goes is the competing **form** — which is what case 18
   * was objecting to — replaced by the same one-field capture the Inbox and the mobile
   * FAB already use.
   *
   * The destination cell is resolved here rather than in the lane, so the status the
   * card lands in and the label the field states come from **one** derivation.
   */
  const handleAddTask = useCallback(
    (phaseId: string, phaseName: string, isSynthetic = false) => {
      const status: TaskStatus = isSynthetic ? 'BACKLOG' : 'NOT_STARTED';
      const column = COLUMNS.find((c) => c.status === status);
      // The first named lane of the destination column, when it has any (#2967) —
      // the same "leftmost track of this status" rule a keyboard move follows.
      const laneKey = column?.lanes?.[0]?.key ?? null;
      const laneLabel = column?.lanes?.[0]?.label ?? null;
      const columnLabel = column?.label ?? status;
      setComposeTarget({
        phaseId,
        trackKey: composeTrackKey(status, laneKey),
        laneName: isSynthetic ? copy.inSentence : phaseName,
        // Name the LANE when the column has one, for the same reason a drop
        // announcement does: "lands in Review" is not honest about Review · QA.
        destinationLabel: laneLabel ? `${columnLabel} · ${laneLabel}` : columnLabel,
      });
    },
    // `COLUMNS` is a memo, not a module constant — the lane set is reconfigurable
    // (#2967), so closing over a stale one would file into a lane that no longer
    // exists. It is the reason this dependency array is not empty.
    [COLUMNS, copy],
  );

  const handleComposeClose = useCallback(() => setComposeTarget(null), []);

  /**
   * Commit one typed name into the compose target's cell.
   *
   * `duration: 1`, matching what `TaskFormModal` created here before — **not** the
   * backlog rail's `duration: 0`. Zero duration is the milestone definition in the
   * locked vocabulary, and reusing the rail's value would have minted a zero-duration
   * row for every task added to a phase. The synthetic backlog lane keeps `0`, which
   * is what the rail and the old modal both did for an unscheduled idea.
   */
  const handleComposeCommit = useCallback(
    (name: string, opts?: { onError?: () => void }) => {
      const target = composeTarget;
      if (!target || !projectId) return;
      const { status, laneKey } = parseTrackKey(target.trackKey);
      const isBacklog = status === 'BACKLOG';
      createTask.mutate(
        {
          name,
          duration: isBacklog ? 0 : 1,
          status,
          parent_id: target.phaseId === 'root' ? null : target.phaseId,
          // Sent only when the destination column actually has lanes, so an
          // unladen board POSTs exactly the body it always has (#2967).
          ...(laneKey ? { board_lane: laneKey } : {}),
        },
        {
          onSuccess: () => announce(`${name} added to ${target.destinationLabel}`),
          onError: () => {
            toast.error(`Couldn't add "${name}" — try again.`);
            opts?.onError?.();
          },
        },
      );
    },
    [announce, composeTarget, createTask, projectId],
  );

  // The containers a rail card can be filed into (#2952). Phase grouping only:
  // under assignee (324) or epic (364) grouping a lane id is a resource or an
  // epic, not a WBS parent, so there is nothing a re-parent could honestly mean
  // — the same asymmetry that suppresses the per-lane "+" in those lenses.
  const fileUnderTargets = useMemo<FileUnderTarget[]>(
    () => (groupMode === 'phase' ? phases.map((p) => ({ id: p.id, name: p.name })) : []),
    [groupMode, phases],
  );

  // `File under…` — the keyboard and touch path for what the rail previously
  // only offered as a drag (#2952).
  //
  // It performs the SAME move `dropOnCell` performs for a rail→phase drag: land
  // in NOT_STARTED (To do) and re-parent into the chosen container. Routing it
  // through the one `updateStatus` mutation rather than a second promote call is
  // the point — a keyboard path that promoted differently from the drag would be
  // a second implementation of the board's central gesture.
  //
  // The sprint assignment rides along for the same reason it does on a drag
  // (#429): under a PLANNED/ACTIVE sprint view, promoting an idea commits it to
  // the sprint in view, and doing that on drag but not on keyboard would make
  // the two paths disagree about scope.
  const handleFileUnder = useCallback(
    (task: Task, targetId: string) => {
      if (readOnly || !projectId) return;
      const assignSprintId = sprintAssignTarget(selectedSprint, task);
      // Re-parent only out of the lane the card is in, as a drag does (#2947): filing it
      // under its own lane must not flatten it out of a nested container.
      const currentLaneId = laneIndexAll.get(task.id)?.laneId ?? ROOT_LANE_ID;
      updateStatus.mutate({
        projectId,
        taskId: task.id,
        status: 'NOT_STARTED',
        ...(targetId !== currentLaneId ? { parentId: targetId } : {}),
        ...(assignSprintId ? { sprintId: assignSprintId } : {}),
      });
      const targetName = phaseNameMap.get(targetId) ?? 'the project';
      announce(`${task.name} filed under ${targetName} and moved to To Do`);
    },
    [announce, laneIndexAll, phaseNameMap, projectId, readOnly, selectedSprint, updateStatus],
  );

  // Quick capture from the backlog rail (#1973): the intake inbox's primary
  // affordance is fast, no-modal capture — create a BACKLOG idea directly from
  // the typed title so the user can fire off successive ideas without a dialog.
  // The rail no longer carries a second, richer form beside it (#2952) — the
  // drawer on the card that now exists is where a description or an assignee
  // goes.
  const handleQuickCaptureBacklog = useCallback(
    (name: string, opts?: { onError?: () => void }) => {
      const trimmed = name.trim();
      if (!trimmed || !projectId) return;
      createTask.mutate(
        { name: trimmed, duration: 0, status: 'BACKLOG', parent_id: null },
        {
          // Rapid-fire intake clears the field optimistically; if the POST fails
          // the idea is gone with no trace. Surface it and let the rail restore
          // the typed text into the input (#2030).
          onError: () => {
            toast.error(`Couldn't add "${trimmed}" — try again.`);
            opts?.onError?.();
          },
        },
      );
    },
    [createTask, projectId],
  );

  // Mobile FAB (issue 605, retargeted #2952): opens the touch COMPOSE BAR, not
  // a form. The entry point and its target-the-group-in-view rule are unchanged
  // — Queue is a flat, backlog-first list so intake lands in BACKLOG, and the
  // snap board creates into whichever status column is currently swiped into
  // view. What changed is what it opens: a one-field bar that leaves the
  // destination column on screen, instead of a full-screen sheet that covered
  // it (see `MobileComposeBar`).
  const composeStatus: TaskStatus = effectiveLayout === 'queue' ? 'BACKLOG' : mobileActiveStatus;
  const composeDestinationLabel = composeDestinationLabelFor(
    effectiveLayout === 'queue',
    copy,
    mobileActiveStatus,
    COLUMNS,
  );

  const handleMobileFabAdd = useCallback(() => {
    setComposeOpen(true);
  }, []);

  // One row, one name — the same payload shape the backlog rail's quick capture
  // commits, with the status the visible group implies rather than a hard-coded
  // BACKLOG. `duration: 0` for an intake idea (it is not scheduled work yet) and
  // `1` for anything committed to a real status, matching what the modal's own
  // floor produced for a non-milestone row.
  const handleMobileCompose = useCallback(
    (name: string, opts?: { onError?: () => void }) => {
      const trimmed = name.trim();
      if (!trimmed || !projectId || readOnly) return;
      createTask.mutate(
        {
          name: trimmed,
          duration: composeStatus === 'BACKLOG' ? 0 : 1,
          status: composeStatus,
          parent_id: null,
        },
        {
          // The bar's only visible feedback is the field emptying, which says
          // nothing to a screen reader — and the row it just made may land in a
          // column that is off-screen. Announcing the failure but not the
          // success is the wrong asymmetry (rule 105: one writer for the
          // board's live region).
          onSuccess: () => announce(`${trimmed} added to ${composeDestinationLabel}`),
          onError: () => {
            toast.error(`Couldn't add "${trimmed}" — try again.`);
            opts?.onError?.();
          },
        },
      );
    },
    [announce, composeDestinationLabel, createTask, projectId, readOnly, composeStatus],
  );

  const handleCardFocus = useCallback((taskId: string, trackKey: string, phaseId: string) => {
    setFocusedCardId(taskId);
    setFocusedColumn(trackKey);
    setFocusedPhaseId(phaseId);
  }, []);

  // Stable milestone-open handler (issue 1520): keeps `laneProps` from allocating
  // a fresh `(t) => …` closure per lane, which would defeat the PhaseLane memo.
  const handleOpenMilestone = useCallback(
    (t: Task) => {
      handleCardFocus(t.id, trackKeyOf(t), t.parentId ?? 'root');
    },
    [handleCardFocus, trackKeyOf],
  );

  const handleShowDeps = useCallback(
    (task: Task) => {
      setRiskTask(null);
      setShowCheatsheet(false);
      setDepTask(task);
      handleCardFocus(task.id, trackKeyOf(task), task.parentId ?? 'root');
    },
    [handleCardFocus, trackKeyOf],
  );

  const handleShowRisks = useCallback(
    (task: Task) => {
      setDepTask(null);
      setShowCheatsheet(false);
      setRiskTask(task);
      handleCardFocus(task.id, trackKeyOf(task), task.parentId ?? 'root');
    },
    [handleCardFocus, trackKeyOf],
  );

  const handleChainHover = useCallback((taskId: string | null) => {
    setChainHoverTaskId(taskId);
  }, []);

  // Card popover (issue #304) — opens on click (mouse/touch/keyboard parity
  // is on the card root). Closes other overlays so only one popover is
  // visible at a time, mirroring the depTask/riskTask exclusivity above.
  const handleCardClick = useCallback(
    (task: Task, anchor: HTMLElement) => {
      setDepTask(null);
      setRiskTask(null);
      setShowCheatsheet(false);
      setPopoverTask(task);
      setPopoverAnchor(anchor);
      handleCardFocus(task.id, trackKeyOf(task), task.parentId ?? 'root');
    },
    [handleCardFocus, trackKeyOf],
  );

  const closeCardPopover = useCallback(() => {
    setPopoverTask(null);
    setPopoverAnchor(null);
  }, []);

  const closeAllOverlays = useCallback(() => {
    setDepTask(null);
    setRiskTask(null);
    setShowCheatsheet(false);
    setPopoverTask(null);
    setPopoverAnchor(null);
  }, []);

  // Keyboard navigation — J/K within column (across phases), L/H across columns
  // within phase (#195).  Wraps; skips empty cells.  See ADR-0035 §Q3.
  const moveFocusInColumn = useCallback(
    (direction: 'up' | 'down') => {
      if (!focusedColumn) return;
      // Build a flat list of (phaseId, taskId) for the focused column across all phases.
      const orderedPhaseIds = phases.map((p) => p.id);
      const flat: Array<{ phaseId: string; taskId: string }> = [];
      for (const pid of orderedPhaseIds) {
        const tasksInCell = phaseTaskMap.get(pid)?.[focusedColumn] ?? [];
        for (const t of tasksInCell) flat.push({ phaseId: pid, taskId: t.id });
      }
      if (flat.length === 0) return;

      let idx = focusedCardId ? flat.findIndex((x) => x.taskId === focusedCardId) : -1;
      if (idx === -1) {
        idx = direction === 'down' ? 0 : flat.length - 1;
      } else {
        idx =
          direction === 'down' ? (idx + 1) % flat.length : (idx - 1 + flat.length) % flat.length;
      }
      const next = flat[idx];
      setFocusedCardId(next.taskId);
      setFocusedPhaseId(next.phaseId);
    },
    [focusedColumn, focusedCardId, phases, phaseTaskMap],
  );

  const moveFocusInPhase = useCallback(
    (direction: 'left' | 'right') => {
      // Skip columns folded to stubs (issue 1459) — keyboard traversal should only
      // land on columns the user can actually see cards in. Walks TRACKS, so a
      // column split into named lanes is traversed lane by lane (#2967).
      const visibleColumns = TRACKS.filter((t) => !collapsedColumns.has(t.status)).map(
        (t) => t.key,
      );
      if (visibleColumns.length === 0) return;
      const activePhaseId = focusedPhaseId ?? phases[0]?.id;
      if (!activePhaseId) return;
      const tasksByCol = phaseTaskMap.get(activePhaseId);
      if (!tasksByCol) return;

      let colIdx = focusedColumn ? visibleColumns.indexOf(focusedColumn) : -1;
      // Walk in the chosen direction looking for a non-empty column; wrap once.
      const step = direction === 'right' ? 1 : -1;
      for (let i = 0; i < visibleColumns.length; i++) {
        colIdx = (colIdx + step + visibleColumns.length) % visibleColumns.length;
        const candidate = visibleColumns[colIdx];
        const cellTasks = tasksByCol[candidate] ?? [];
        if (cellTasks.length > 0) {
          setFocusedColumn(candidate);
          setFocusedCardId(cellTasks[0].id);
          setFocusedPhaseId(activePhaseId);
          return;
        }
      }
      // No non-empty column in this phase — leave focus untouched.
    },
    [TRACKS, collapsedColumns, focusedColumn, focusedPhaseId, phases, phaseTaskMap],
  );

  const openCheatsheet = useCallback(() => setShowCheatsheet(true), []);
  const focusSearchInput = useCallback(() => searchInputRef.current?.focus(), []);

  // While the lane compose field is open it owns the keyboard — otherwise typing a
  // task name would drive card navigation (#2952, same contract the modal had).
  useBoardKeyboard(
    boardKeyboardBindings({
      overlayOpen: isB3OverlayOpen({ depTask, riskTask, showCheatsheet, popoverTask }),
      focusedTask,
      focusedCardId,
      focusedColumn,
      moveFocusInColumn,
      moveFocusInPhase,
      onEditTask: setSelectedTaskId,
      onShowDeps: handleShowDeps,
      onShowCheatsheet: openCheatsheet,
      onFocusSearch: focusSearchInput,
      onOpenFilter: toggleFilterPanel,
      onCloseOverlay: closeAllOverlays,
    }),
    composeTarget === null,
  );

  // One lane's props. Held together here (rather than in `BoardPhaseLanes`) so the
  // reference-stable values the PhaseLane memo depends on stay assembled in the
  // component that owns them (issue 1520).
  const laneProps = (phase: Phase) => ({
    phase,
    columns: TRACKS,
    tasksByTrack: phaseTaskMap.get(phase.id) ?? EMPTY_TASKS_BY_STATUS,
    milestones: milestonesByPhase.get(phase.id) ?? EMPTY_MILESTONES,
    // Pre-compute this lane's drag-over track so only the lane under
    // the pointer sees a changed prop; every other lane stays null and
    // its memo skips the drag-over re-render (issue 1520). overCell is
    // `${phaseId}:${trackKey}`; phase ids carry no ':'.
    overTrackKey: overCell?.startsWith(`${phase.id}:`) ? overCell.slice(phase.id.length + 1) : null,
    isDragActive: activeId !== null,
    showWip,
    showColTints,
    density,
    collapsed: collapsedIds.has(phase.id),
    onToggleCollapse: toggleCollapse,
    collapsedColumns,
    onExpandColumn: expandColumn,
    focused: focusedLanePhaseId === phase.id,
    onToggleFocus: toggleFocusLane,
    onMenuMove: handleMenuMove,
    // Sprint (608), assignee (324) and epic (364) lanes can't host a new
    // task (a lane id is a sprint, resource or epic, not a WBS parent) —
    // suppress the per-lane add button in those read-only lenses. Also
    // suppressed board-wide when `readOnly` (closed sprint or a Viewer, #2146).
    onAddTask: !canCompose || groupMode !== 'phase' ? undefined : handleAddTask,
    focusedCardId,
    // Search match set (when active) overrides the issue-182 dep-hover
    // dim set — see effectiveHighlightIds (issue 323).
    highlightedTaskIds: effectiveHighlightIds,
    facetMatchIds,
    overallocByResourcePerTask,
    onCardFocus: handleCardFocus,
    onShowDeps: handleShowDeps,
    onShowRisks: handleShowRisks,
    onChainHover: handleChainHover,
    onCardClick: handleCardClick,
    onOpenMilestone: handleOpenMilestone,
    showEvm: evmMode,
    showCost,
    customFieldDefs: cardCustomFieldDefs,
    showReadiness: showReadinessOnCards,
    scopeActions,
    readOnly,
    // Board resize (issue 285): per-column widths + this lane's height.
    columnWidths,
    phaseHeight: phaseHeights[phase.id],
    onResizeHeight: setPhaseHeight,
    // Per-cell card cap (issue 1967, ADR-0420) — desktop matrix only.
    cellCap: toolbarPrefs.cellCap,
    myResourceId,
    // The lane compose field (#2952) — see `handleAddTask`.
    composeTarget,
    composeIsPending: createTask.isPending,
    onComposeCommit: handleComposeCommit,
    onComposeClose: handleComposeClose,
  });

  // Deliberately not memoized: `laneProps` closes over ~40 board values and is
  // rebuilt every render regardless, so a useCallback here would never hit — and
  // `BoardPhaseLanes` is not memoized, so nothing downstream depends on the
  // identity. The per-lane memo that does matter lives on `PhaseLane` itself,
  // and it is preserved because `laneProps` still feeds reference-stable values.
  const renderLane = (lane: LaneShape) => {
    const phase = lane as Phase;
    return <PhaseLane key={phase.id} {...laneProps(phase)} />;
  };

  // Chrome-band inputs (#2378). `tasks ?? []` was defaulted inline at two call
  // sites; hoisting it keeps the absent case resolved once and gives both
  // consumers the same array rather than two fresh ones per render.
  const allTasks = useMemo(() => tasks ?? [], [tasks]);
  const scopePendingCount = activeSprintPendingCount(activeSprint);
  const focusedLanePhaseName = useMemo(
    () => phases.find((p) => p.id === focusedLanePhaseId)?.name ?? null,
    [phases, focusedLanePhaseId],
  );
  const openScopeReview = useCallback(() => setScopeReviewOpen(true), []);
  const clearMyTasksFilter = useCallback(() => myTasksFilter.setEnabled(false), [myTasksFilter]);
  const clearDebtOnly = useCallback(() => setDebtOnly(false), []);

  // A failed tasks fetch must read as broken, not as an empty board — an empty
  // board and a dead request otherwise render identically (issue #1764).
  if (error) {
    return <QueryErrorState message="Couldn't load the board." />;
  }

  if (isLoading) {
    // Column-ghost skeleton — mirror the four-lane board shape the sibling
    // surfaces (Grid/My Work/Overview) skeleton with, so the board no longer
    // flashes a bare "Loading…" line while the other views ghost. The accessible
    // name stays "Loading board…" so the E2E wait-for-paint gate still resolves.
    return (
      <div
        role="status"
        aria-label="Loading board…"
        className="flex h-full gap-4 overflow-hidden p-4"
      >
        {[0, 1, 2, 3].map((col) => (
          <div key={col} aria-hidden="true" className="flex w-72 flex-shrink-0 flex-col gap-3">
            <div className="h-5 w-32 motion-safe:animate-pulse rounded-chip bg-neutral-surface-sunken" />
            {[0, 1, 2].map((card) => (
              <div
                key={card}
                className="h-20 motion-safe:animate-pulse rounded-card border border-neutral-border bg-neutral-surface-sunken"
              />
            ))}
          </div>
        ))}
      </div>
    );
  }

  return (
    <BoardContexts
      crumbs={laneCrumbs}
      colorFor={colorFor}
      copy={copy}
      epicNames={groupMode === 'epic' ? NO_EPIC_CHIPS : epicNameById}
    >
      {/* aria-live region for status change announcements (rule 105) */}
      <div ref={ariaLiveRef} aria-live="polite" className="sr-only" />
      <h1 className="sr-only">Board</h1>

      <DndContext
        sensors={sensors}
        collisionDetection={boardCollisionDetection}
        accessibility={{ announcements: dndAnnouncements }}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <div className="relative flex flex-col h-full overflow-hidden bg-app-canvas">
          {/* Board toolbar — calm refactor (issue #382, epic #361 child B). */}
          <CalmToolbar
            projectId={projectId}
            projectName={projectName}
            activeCount={committedTasks.filter((t) => !t.isSummary).length}
            backlogCount={backlogTasks.length}
            searchQuery={searchQuery}
            onSearchQueryChange={onSearchQueryChange}
            searchMatchCount={searchMatchCount}
            isSearching={isSearching}
            searchInputRef={searchInputRef}
            currentViewConfig={currentViewConfig}
            activeViewId={activeViewId}
            onApplyView={applyViewConfig}
            sprints={sprints}
            selectedSprintId={selectedSprintId}
            onSelectSprint={setSelectedSprintId}
            groupBy={groupMode}
            onGroupByChange={changeGroupBy}
            sprintGroupNoun={sprintGroupingAvailable ? iterationLabel.lower : undefined}
            sort={sort}
            onSortChange={setSort}
            density={density}
            onDensityChange={setDensity}
            zoom={toolbarPrefs.zoom}
            onZoomChange={toolbarPrefs.setZoom}
            backlogDensity={toolbarPrefs.backlogDensity}
            onBacklogDensityChange={toolbarPrefs.setBacklogDensity}
            layout={effectiveLayout}
            onLayoutChange={setLayoutFromMenu}
            myTasksEnabled={myTasksFilter.enabled}
            myTasksLoading={myTasksFilter.isLoading}
            onMyTasksToggle={() => myTasksFilter.setEnabled(!myTasksFilter.enabled)}
            riskLinkedOnly={riskLinkedOnly}
            onRiskLinkedToggle={() => setRiskLinkedOnly((v) => !v)}
            debtOnly={debtOnly}
            onDebtOnlyToggle={() => setDebtOnly((v) => !v)}
            showCost={showCost}
            onShowCostToggle={() => setShowCost((v) => !v)}
            filterControl={
              <BoardFilterControl
                filters={facetFilters}
                assigneeOptions={assigneeOptions}
                labelOptions={labelOptions}
                onChange={onFacetsChange}
                onClearAll={onClearAllFacets}
                open={filterPanelOpen}
                onOpenChange={setFilterPanelOpen}
                triggerRef={filterTriggerRef}
              />
            }
            activityOpen={activityOpen}
            onToggleActivity={toggleActivity}
            onCollapseAll={() => collapseAll(phases.map((p) => p.id))}
            onExpandAll={expandAll}
            showWip={showWip}
            onShowWipToggle={() => setShowWip((v) => !v)}
            showColTints={showColTints}
            onShowColTintsToggle={() => setShowColTints((v) => !v)}
            capCellsOn={toolbarPrefs.cellCap != null}
            onCapCellsToggle={() =>
              toolbarPrefs.setCellCap(toolbarPrefs.cellCap == null ? DEFAULT_CELL_CAP : null)
            }
            evmMode={evmMode}
            onEvmChange={setEvmMode}
            onOpenColumns={() => {
              // Saving writes every column, so the panel never opens on the stand-in defaults.
              if (boardConfigLoading) {
                toast.info("Still loading this board's columns — try again in a moment.");
                return;
              }
              if (boardConfigFailed) {
                retryBoardConfig();
                toast.error("Couldn't load this board's columns — try again.");
                return;
              }
              setShowSettings(true);
            }}
            onOpenCheatsheet={() => setShowCheatsheet(true)}
            onOpenTrash={projectId ? () => setTaskTrashOpen(true) : undefined}
            onShare={canShareBoard && projectId ? () => setShareOpen(true) : undefined}
            onExportPdf={onExportPdf}
            exportingPdf={exportingPdf}
          />
          {activeSavedView && danglingLabelIds.length > 0 && (
            <DeletedLabelNotice
              projectId={projectId}
              viewId={activeSavedView.id}
              viewName={activeSavedView.name}
              config={activeSavedView.config}
              missingIds={danglingLabelIds}
              matchCount={facetMatchCount}
              totalCount={committedTasks.length}
              isRepairing={updateSavedView.isPending}
              canRepair={canEditSavedView(
                boardRole,
                boardRoleIsError,
                activeSavedView.createdBy,
                currentUser?.id,
              )}
              onRepair={(config) => {
                updateSavedView.mutate(
                  { id: activeSavedView.id, config },
                  { onSuccess: (view) => applyViewConfig(view.config, view.id) },
                );
              }}
            />
          )}
          {/* Active-filter chip bar (issue 1091) — keeps the facet lens
              inescapable when the popover is closed; each chip removes its facet. */}
          <BoardFilterChips
            filters={facetFilters}
            assigneeNameById={assigneeNameById}
            labelNameById={labelNameById}
            matchCount={facetMatchCount}
            onChange={onFacetsChange}
            onClearAll={onClearAllFacets}
          />
          <BoardChrome
            projectId={projectId}
            tasks={allTasks}
            exportRequested={exportRequested}
            boardPrintRef={boardPrintRef}
            boardPrintData={boardPrintData}
            scopePendingCount={scopePendingCount}
            canManageScope={canManageScope}
            onReviewScope={openScopeReview}
            mineActive={mineActive}
            onClearMine={clearMyTasksFilter}
            debtOnly={debtOnly}
            onClearDebt={clearDebtOnly}
            selectedSprint={selectedSprint}
            boardCadence={boardCadence}
            onOpenStandup={openStandup}
            sprintClosed={sprintClosed}
            focusedLanePhaseName={focusedLanePhaseName}
            onExitFocusLane={exitFocusLane}
            columns={COLUMNS}
            collapsedColumns={collapsedColumns}
            totalByStatus={totalByStatus}
            myCountByStatus={myCountByStatus}
            onExpandColumn={expandColumn}
            onToggleColumn={toggleColumn}
            onExpandAllColumns={expandAllColumns}
            facetZeroMatch={facetZeroMatch}
            onClearAllFacets={onClearAllFacets}
          />

          <BoardBody
            projectId={projectId}
            facetZeroMatch={facetZeroMatch}
            effectiveLayout={effectiveLayout}
            isMobile={isMobile}
            onSwitchToQueue={() => setMobileQueueOverride(true)}
            columns={TRACKS}
            methodology={methodology}
            boardCadence={boardCadence}
            queueTasks={queueTasks}
            allTasks={tasks ?? []}
            phaseNameFor={(parentId) => phaseNameMap.get(parentId ?? 'root') ?? 'Project'}
            phaseColorFor={(parentId) => colorFor(parentId ?? 'root')}
            canReorder={canManageBacklog}
            onReorderGroup={(entries) => queueReorder.mutate(entries)}
            backlogTasks={backlogTasks}
            isDragActive={activeId !== null}
            isBacklogOver={overCell === BACKLOG_BAND_DROPPABLE_ID}
            backlogDensity={toolbarPrefs.backlogDensity}
            onSchedule={handleScheduleRequest}
            onQuickCapture={canCompose ? handleQuickCaptureBacklog : undefined}
            isQuickCapturePending={createTask.isPending}
            fileUnderTargets={fileUnderTargets}
            onFileUnder={readOnly ? undefined : handleFileUnder}
            onOpenCommandPalette={() => openCommandPalette(true)}
            mobileTasksByStatus={mobileTasksByStatus}
            onActiveStatusChange={setMobileActiveStatus}
            density={density}
            onMenuMove={handleMenuMove}
            focusedCardId={focusedCardId}
            onCardFocus={handleCardFocus}
            onShowDeps={handleShowDeps}
            onShowRisks={handleShowRisks}
            onCardClick={handleCardClick}
            showEvm={evmMode}
            showCost={showCost}
            cardCustomFieldDefs={cardCustomFieldDefs}
            showReadiness={showReadinessOnCards}
            scopeActions={scopeActions}
            readOnly={readOnly}
            canCompose={canCompose}
            facetMatchIds={facetMatchIds}
            setBoardScrollEl={setBoardScrollEl}
            isBoardPanArmed={isBoardPanArmed}
            isBoardPanning={isBoardPanning}
            zoomVars={BOARD_ZOOM_VARS[toolbarPrefs.zoom]}
            hasScrollBelow={hasScrollBelow}
            hasScrollRight={hasScrollRight}
            collapsedColumns={collapsedColumns}
            columnWidths={columnWidths}
            totalByStatus={totalByStatus}
            totalByTrack={totalByTrack}
            myCountByStatus={myCountByStatus}
            showWip={showWip}
            wipTrendSeriesByStatus={wipTrendSeriesByStatus}
            onToggleColumn={toggleColumn}
            onResizeColumn={setColumnWidth}
            lanes={lanes}
            renderLane={renderLane}
            boardReason={boardReason}
            columnReasons={columnReasons}
            iteration={emptyStateIteration(selectedSprintId, selectedSprintName, iterationLabel)}
            onShowAllTasks={() => clearEmptyCauses({ mine: true, iteration: !keepIteration })}
            onShowAllMine={() => clearEmptyCauses({ mine: false, iteration: true })}
            lensActive={lensActive}
            onClearFilters={() => clearEmptyCauses({ mine: true, iteration: false })}
            onOpenSchedule={
              projectId && (tasks ?? []).length > 0
                ? () => void navigate(`/projects/${projectId}/schedule`)
                : undefined
            }
            // An EMPTY board is the one create surface that is genuinely the
            // Designer's job, and the one case 18's table is right about
            // unamended: with no lanes there is no cell, no status default and
            // no container to preserve — "start a plan" is exactly what
            // `?author=` was built for (#2952). The lane `+` keeps its own
            // affordance because it has all three of those things to carry.
            onAddTaskEmptyBoard={() => {
              if (projectId) void navigate(authorLink(projectId, 'task'));
            }}
          />

          {/* Scope-injection drop toast (#1140) — bottom-center, neutral, ephemeral.
              Positioned absolute within this relative board container. */}
          <BoardDropNotice notice={dropNotice} />
        </div>

        {/* Drag overlay — floating card follows the pointer */}
        <DragOverlay dropAnimation={null}>
          <BoardDragPreview task={activeTask} columns={COLUMNS} />
        </DragOverlay>
      </DndContext>

      <MobileComposeControls
        projectId={projectId}
        readOnly={!canCompose}
        composeOpen={composeOpen}
        fabRef={composeFabRef}
        onOpen={handleMobileFabAdd}
        destinationLabel={composeDestinationLabel}
        onCommit={handleMobileCompose}
        isPending={createTask.isPending}
        onClose={() => {
          setComposeOpen(false);
          // The FAB re-mounts in the same commit; focus it once it exists.
          requestAnimationFrame(() => composeFabRef.current?.focus());
        }}
      />

      <BoardConfirmDialogs
        projectId={projectId}
        selectedSprint={selectedSprint}
        backlogDemoteCandidate={backlogDemoteCandidate}
        onBacklogDemoteCancel={() => setBacklogDemoteCandidate(null)}
        onBacklogDemoteConfirm={(target) => {
          setBacklogDemoteCandidate(null);
          updateStatus.mutate({ projectId, taskId: target.id, status: 'BACKLOG' });
          if (ariaLiveRef.current) {
            ariaLiveRef.current.textContent = copy.moved(target.name);
          }
        }}
        wipMoveCandidate={wipMoveCandidate}
        onWipMoveCancel={() => setWipMoveCandidate(null)}
        onWipMoveConfirm={(perform) => {
          setWipMoveCandidate(null);
          perform();
        }}
        scheduleDialogTask={scheduleDialogTask}
        onScheduleDialogClose={handleScheduleDialogClose}
      />

      {taskTrashOpen && projectId && (
        <TaskTrashDialog projectId={projectId} onClose={() => setTaskTrashOpen(false)} />
      )}

      <BoardCardOverlays
        projectId={projectId}
        isMobile={isMobile}
        taskIndex={taskIndex}
        showCheatsheet={showCheatsheet}
        onCloseCheatsheet={() => setShowCheatsheet(false)}
        shareOpen={shareOpen}
        onCloseShare={() => setShareOpen(false)}
        showSettings={showSettings}
        onCloseSettings={() => setShowSettings(false)}
        rawColumns={rawColumns}
        onSaveBoardConfig={saveBoardConfig}
        showCustomFieldsOnCards={toolbarPrefs.showCustomFieldsOnCards}
        onToggleCustomFieldsOnCards={toolbarPrefs.setShowCustomFieldsOnCards}
        canConfigureBoard={canConfigureBoard}
        depTask={depTask}
        onCloseDeps={() => setDepTask(null)}
        onJumpToTask={(taskId) => {
          const target = taskIndex.get(taskId);
          if (target) handleCardFocus(taskId, trackKeyOf(target), target.parentId ?? 'root');
          setDepTask(null);
        }}
        riskTask={riskTask}
        onCloseRisks={() => setRiskTask(null)}
        popoverTask={popoverTask}
        popoverAnchor={popoverAnchor}
        onClosePopover={() => {
          // Return focus to the originating card on close (rule 4 / a11y).
          const anchor = popoverAnchor;
          closeCardPopover();
          if (anchor?.isConnected) anchor.focus();
        }}
        onOpenDetail={(id) => {
          closeCardPopover();
          setSelectedTaskId(id);
        }}
        selectedTaskId={selectedTaskId}
        onCloseDrawer={() => setSelectedTaskId(null)}
        onDrawerSwapCanceled={(keptId) => setSelectedTaskId(keptId)}
      />

      <BoardSidePanels
        projectId={projectId}
        tasks={tasks}
        tasksError={error}
        isTaskOpenable={(taskId) => taskIndex.has(taskId)}
        onOpenTask={(taskId) => setSelectedTaskId(taskId)}
        activityOpen={activityOpen}
        onCloseActivity={toggleActivity}
        activeSprintId={activeSprintId}
        standupOpen={standupOpen}
        onCloseStandup={closeStandup}
        scopeReviewOpen={scopeReviewOpen}
        canManageScope={canManageScope}
        onCloseScopeReview={() => setScopeReviewOpen(false)}
      />
    </BoardContexts>
  );
}
