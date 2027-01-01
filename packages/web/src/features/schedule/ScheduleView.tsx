import { refusedOffline, whenOnline } from '@/lib/offlineUndo';
import {
  applyHideNonMatching,
  classifyScheduleRows,
  type ScheduleFilterClassification,
} from './scheduleRowFilter';
import { ROW_VOCABULARY, countRows, outlineWidthValueText } from './rowVocabulary';
import { useFeatureFlag } from '@/lib/featureFlags';
import {
  HIT_TARGET,
  ScheduleToolbarV2,
  type V2ActionItem,
  type V2ActionSection,
} from './v2/ScheduleToolbarV2';
import { ScheduleLegendV2, type ScheduleLegendV2Props } from './v2/ScheduleLegendV2';
import { ScheduleFeasibilityBanner } from './v2/ScheduleFeasibilityBanner';
import { useCapExemptIds } from './v2/useCapExemptIds';
import { isMissingCommittedStart } from './missingCommittedStart';
import {
  v2HiddenColumns,
  v2TaskWidth,
  capChildren,
  gridFooterText,
  gridWarnings,
  openingCenterAt,
  openingWindow,
} from './v2/scheduleV2Opening';
import { useScheduleV2OpeningStore } from './v2/scheduleV2OpeningStore';
import { useOpeningFolds, useRevealRow } from './v2/useOutlineFolds';
import { collapseRecurring, type RecurringGroup } from './recurringRows';
import { useRecurringRowsStore } from './recurringRowsStore';
import { useScheduleProjectLayout } from '@/hooks/useScheduleProjectLayout';
import { SCHEDULE_SHELL_V2_FLAG, v2ColumnLabel } from './v2/scheduleV2Columns';
import {
  useRef,
  useCallback,
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  type ComponentProps,
  type Dispatch,
  type RefObject,
  type SetStateAction,
  type PointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useLocation, useNavigate } from 'react-router';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { formatChord } from '@/lib/platform';
import { useProjectId } from '@/hooks/useProjectId';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import {
  AUTHOR_PARAM,
  AUTHOR_PARENT_PARAM,
  parseAuthorIntent,
  type AuthorIntent,
} from './authorParam';
import { authorModeWord, projectModeWord, type AuthorModeWord } from './authorModeWord';
import { PlanStateReadout, planStateMenuLabel, planStateSlot } from './PlanStateReadout';
import { nextUndated } from './buildMode/undatedNav';
import { ancestorIdsOf } from './unscheduledSelection';
import type { GanttEngine, GanttScaleData } from './engine';
import { dateToLeft, leftToDate, milestoneX, ZOOM_CONFIGS, ZOOM_STEP_FACTOR } from './engine';
import { computeInitialFraming, type RowBar } from './scheduleUtils';
import { densityAnnouncement, densityPhrase, useScheduleDensity } from './useScheduleDensity';
import {
  resolveOutlineInsertReserve,
  resolveOutlineLeftReserve,
  shownWbsWidth,
  CHART_HEADER_HEIGHT,
  ROW_HEIGHT,
} from './scheduleConstants';
import { useCadenceRail, useChartHeaderHeight, useMarkerLane } from '@/hooks/useChartHeaderHeight';
import { useRowHeight, useRowMetrics, useComfortableRows } from '@/hooks/useRowHeight';
import { useIsCoarsePointer } from '@/hooks/useIsCoarsePointer';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import {
  LinksStateContext,
  TASKS_LOADING_REFUSAL,
  exportBlockFor,
  chainIf,
  linksRefusal,
  resolveLinksState,
} from './linksState';
import { ScheduleLoadingNotice } from './ScheduleLoadingNotice';
import { useCpmLeafSummaryIds } from './useCpmLeafSummaryIds';
import { useProjectResourcePool } from '@/hooks/useProjectResourcePool';
import { LINK_REFUSAL_TOAST_MS, linkRefusalMessage } from '@/hooks/restoreRefusal';
import { useScheduleStore, type ScheduleActionToast } from '@/stores/scheduleStore';
import { applyAssigneeCopies, ownersFromSource, type AssigneeCopy } from './copyAssignees';
import { FilterBar } from '@/components/filters/shared/FilterBar';
import { useSavedViews } from '@/features/savedViews/useSavedViews';
import { useMyTasksFilter } from '@/hooks/useMyTasksFilter';
import { FilterCheck } from '@/components/filters/shared/FilterPanel';
import { SCHEDULE_FILTERS } from '@/components/filters/shared/sharedFilters';
import { useScheduleViewUrl } from './useScheduleViewUrl';
import { useViewFilters } from '@/components/filters/shared/useViewFilters';
import { usePausableAutoDismiss } from '@/components/Toast/usePausableAutoDismiss';
import { useWbsStore } from '@/stores/wbsStore';
import { useDragCpm } from '@/hooks/useDragCpm';
import { useKeyboardReschedule } from '@/hooks/useKeyboardReschedule';
import { useDragStore } from '@/stores/dragStore';
import {
  DEFAULT_COL_WIDTHS,
  DEFAULT_TASK_WIDTH,
  useColumnWidths,
  type ColumnKey,
} from '@/hooks/useColumnWidths';
import { useScheduleChartPrefs, hiddenChartCountForView } from '@/hooks/useScheduleChartPrefs';
import {
  buildWbsTree,
  flattenVisible,
  collectAllIds,
  collectSubtree,
} from '@/features/grid/buildWbsTree';
import { formatToggleAnnouncement } from './wbsAnnouncement';
import type { FoldAllControl } from './TaskListHeader';
import { useFoldAll } from './useFoldAll';
import { TaskListPanel, type TaskDepChips } from './TaskListPanel';
import { CanvasScheduleTimeline } from './CanvasScheduleTimeline';
import { timelineRowIndexAt } from './timelineRowHitTest';
import {
  surfaceColumnVisibility,
  surfaceOutlineWidth,
  surfaceToggleableColumns,
} from './scheduleSurface';
import { useBuildMode } from './buildMode/BuildModeContext';
import { setChangesetSurface } from '@/lib/changesetHints';
import { BuildModeRowMenu, type RowMenuItem } from './buildMode';
import { ZoomControl } from './ZoomControl';
import { QuarterModeControl } from './QuarterModeControl';
import { ScheduleViewModeToggle } from './ScheduleViewModeToggle';
import { ScheduleLegendToggle } from './ScheduleLegendToggle';
import { useScheduleLegendCollapsed } from '@/hooks/useScheduleLegendCollapsed';
import { ScheduleDisplayMenu } from './ScheduleDisplayMenu';
import { ScheduleSummaryChip } from './ScheduleSummaryChip';
import { ScheduleAddMilestoneButton } from './ScheduleAddMilestoneButton';
import { ScheduleAddPhaseButton } from './ScheduleAddPhaseButton';
import { ScheduleViewOnlyBadge } from './ScheduleViewOnlyBadge';
import {
  ScheduleInsertTargetStatement,
  INSERT_TARGET_STATEMENT_ID,
} from './ScheduleInsertTargetStatement';
import {
  deriveInsertTarget,
  describeInsertTarget,
  landingSiblingOf,
  type InsertTarget,
} from './buildMode/insertTarget';
import { MilestonePulseOverlay } from './MilestonePulseOverlay';
import { ScheduleLegend } from './ScheduleLegend';
import { AncestorBreadcrumb } from './AncestorBreadcrumb';
import { RowMinimap } from './RowMinimap';
import { LinkStubLayer, useLinkStubHost, type LinkStubHost } from './LinkStubLayer';
import { baselineMarkItems, useBaselineMarks } from './useBaselineMarks';
import { useScheduleKeyboard } from './useScheduleKeyboard';
import { claimActUndo, claimHelpShortcut, isUndoShortcutClaimed } from '@/hooks/useGlobalShortcut';
import { inferNearestSummaryParent } from './inferMilestoneParent';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useBaselines, useCreateBaseline } from '@/hooks/useBaselines';
import { useSurfaceVisibility } from '@/hooks/useSurfaceVisibility';
import {
  ROLE_ADMIN,
  canAuthorDependencies,
  canAuthorPlan,
  canEditTaskRow,
  progressCompleteAutoStatus,
} from '@/lib/roles';
import { BaselineManagerModal } from './BaselineManagerModal';
import { useDrawnBaselineOverlay } from './useDrawnBaselineOverlay';
import { ChangesetStrip } from './ChangesetIndicator';
import { TaskTrashDialog } from '@/features/project/TaskTrashDialog';
import { BaselinedAuthorConfirmDialog } from './BaselinedAuthorConfirmDialog';
import { CaptureBaselineConfirmDialog } from './CaptureBaselineConfirmDialog';
import { useBaselinedAuthorGate } from './useBaselinedAuthorGate';
import { useTaskDelete } from '@/features/taskDelete/useTaskDelete';
import {
  deleteForTrailHandle,
  deleteTrailHandle,
  isDeleteTrailHandle,
  useDeleteSession,
} from '@/features/taskDelete/deleteSession';
import { MoveToDialog } from './MoveToDialog';
import type { OutlineDragRow, OutlineMovePlan } from './outlineDrag';
import { ScheduleForecastBar } from './ScheduleForecastBar';
import { ScheduleReconcileStrip } from './reconcile/ScheduleReconcileStrip';
import { useScheduleReconciliation } from './reconcile/useScheduleReconciliation';
import { reviewableTaskIds } from './reconcile/reconcileState';
import { MON_FRI_MASK } from './reconcile/reconcileCopy';
import { useReconcileStore } from '@/stores/reconcileStore';
import { MonteCarloGanttMarkers } from './MonteCarloGanttMarkers';
import { TimescaleMarkerLane } from './TimescaleMarkerLane';
import { MobileMonteCarloCard } from './MobileMonteCarloCard';
import { useMonteCarloResult } from '@/hooks/useMonteCarloResult';
import { MilestoneDeltaAnchor } from './MilestoneDeltaTooltip';
import { useElementRef } from '@/hooks/useElementRef';
import { DateInputPopover } from './DateInputPopover';
import { TaskFormModal } from '@/features/board/TaskFormModal';
import { RecalculatingBadge } from '@/features/project/RecalculatingBadge';
import { TaskDetailDrawer } from './TaskDetailDrawer';
import { UnscheduledGutter } from './UnscheduledGutter';
import { useUnscheduled } from './unscheduled/useUnscheduled';
import { isUnscheduledActHandle, undoUnscheduledAct } from './unscheduled/unscheduledActs';
import { MobileSchedule } from './mobile/MobileSchedule';
import { ScheduleSearchButton } from './ScheduleSearchButton';
import { useUnscheduledTasks } from '@/hooks/useUnscheduledTasks';
import { computePlannedByPhase, type PhasePlannedBadge } from './plannedByPhase';
import { computeRowModes, modesPresent, type RowMode } from './deliveryModePresentation';
import { ClassificationPopover } from './classification/ClassificationPopover';
import { BulkEditSheet } from './buildMode/bulkEdit/BulkEditSheet';
import { PlaceByDependenciesSection } from './buildMode/bulkEdit/PlaceByDependenciesSection';
import { useBulkEdit } from './buildMode/bulkEdit/useBulkEdit';
import type { ClassificationApply } from '@/hooks/useTaskClassification';
import {
  useClassificationPopover,
  type ClassificationError,
} from './classification/useClassificationPopover';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useShellStore } from '@/stores/shellStore';
import {
  ToolbarOverflowMenu,
  type ToolbarOverflowItem,
  type ToolbarOverflowSection,
} from '@/components/toolbar/ToolbarOverflowMenu';
import {
  DEMO_TOOLBAR_LADDER,
  TOOLBAR_LADDER,
  pinFooterSentence,
  pinsFromDisplayOptions,
  placementLabel,
  resolveComposition,
  type StructurePlacement,
  type ToolbarComposition,
  type ToolbarPins,
} from './toolbar/toolbarLadder';
import { useToolbarFit } from './toolbar/useToolbarFit';
import { useDemotionAnnounce } from './toolbar/useDemotionAnnounce';
import { ScheduleModeChip } from './toolbar/ScheduleModeChip';
import { ImportModal } from '@/components/import/ImportModal';
import { CsvImportWizard } from '@/components/import/CsvImportWizard';
import { EmptyState } from '@/components/EmptyState';
import { AgileScheduleEmptyState } from './AgileScheduleEmptyState';
import { MethodologyMismatchBanner } from '@/features/shell/MethodologyMismatchBanner';
import { Button } from '@/components/Button';
import { QueryErrorState } from '@/components/QueryErrorState';
import { GanttIcon, FilePdfIcon } from '@/components/Icons';
import { useExportMsProject } from '@/hooks/useMsProjectImportExport';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import type { DeliveryMode, Methodology, Task, TaskLink } from '@/types';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { useDependencyHover } from './useDependencyHover';
import { useTapPin } from './useTapPin';
import { buildChainAdjacency, resolveChain } from './dependencyChain';
import { countSprintCommitted } from './sprintBlastRadius';
import { SprintBlastChip } from './SprintBlastChip';
import { ScheduleDependencyPicker } from './ScheduleDependencyPicker';
import type { DependencyDirection } from './deps/linkTypes';
import { PendingCrossProjectReview } from './PendingCrossProjectReview';
import { BlankProjectStart } from './BlankProjectStart';
import { SeedBanner } from './SeedBanner';
import { SeedFailureBanner } from './SeedFailureBanner';
import { ScheduleStaleBanner } from './ScheduleStaleBanner';
import { ScheduleTaskCeilingBanner, exceedsScheduleTaskCeiling } from './ScheduleTaskCeilingBanner';
import { ScheduleSeedingState } from './ScheduleSeedingState';
import { useTemplateApplication } from '@/hooks/useProjectTemplates';
import { useQueryClient } from '@tanstack/react-query';
import { NextStrip } from './NextStrip';
import { ScheduleCommitPopover } from './ScheduleCommitPopover';
import { BeforeProjectStartDialog } from './BeforeProjectStartDialog';
import { useScheduleCommit } from './useScheduleCommit';
import { useProject, type ApiProjectDetail } from '@/hooks/useProject';
import { useLiveSprints, useSprints } from '@/hooks/useSprints';
import { computeCadenceSegments, computeSprintBands, emptySprintWindows } from './sprintBands';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { SchedulePrintLayout } from './export/SchedulePrintLayout';
import { useScheduleExport } from './export/useScheduleExport';
import { loadSteeringSnapshot } from './export/steeringSnapshot';
import { loadReportFacts } from './export/reportFacts';
import { ScheduleExportDialog } from './export/ScheduleExportDialog';
import { ShareViewDialog } from '@/features/share/ShareViewDialog';
import {
  useScheduleFocus,
  selectionInView,
  BuildModeProvider,
  BuildModeHintStrip,
  BuildModeCheatsheet,
  hasUnresolvedOwnerToken,
  findRowByPredicate,
  usePasteMany,
  rowNeedsPasteAttention,
  PasteReceiptStrip,
  PasteColumnMappingDialog,
  isMultiRowPaste,
  shouldRenderCoachBar,
  shouldRenderHintStrip,
  type BuildModeApi,
  type CanvasTeachingInput,
} from './buildMode';
import { useScheduleAuthorMode, type ScheduleAuthorMode } from '@/hooks/useScheduleAuthorMode';
import { useDemoMode } from '@/hooks/useDemoMode';
import { useAuthorModeLayoutCoupling } from '@/hooks/useAuthorModeLayoutCoupling';
import {
  useScheduleDisplayOptions,
  type ScheduleDisplayOptions,
  type ScheduleDisplayOptionKey,
} from '@/hooks/useScheduleDisplayOptions';
import { ScheduleCoachBar } from './buildMode/ScheduleCoachBar';
import { selectBottomHint } from './buildMode/bottomHint';
import { ConversionNotice } from './buildMode/ConversionNotice';
import { ReforecastPanel } from './reforecast/ReforecastPanel';
import { reforecastPanelVisible } from './reforecast/reforecastVisibility';
import { ineligiblePredecessorIds } from './deps/cycleSafety';
import {
  useIndentTask,
  useOutdentTask,
  useUpdateTask,
  useCreateTask,
  useReorderTasks,
  useReparentTask,
  useAddDependency,
  describeDependencyWriteError,
  parseCyclicDependencyError,
  buildCopyName,
  useBulkCreateTasks,
  type TaskBulkResponse,
} from '@/hooks/useTaskMutations';
import { toast } from '@/components/Toast';
import { UNDO_WINDOW_MS } from '@/components/Toast/toastStore';
import { wbsParentPath, siblingIdsOf } from './buildMode/insertBelow';
import { isPhaseTask } from '@/lib/isPhaseTask';
import { isModalOpen } from '@/lib/dialogKeys';
import {
  indentSentence,
  outdentSentence,
  deleteSentence,
  insertSentence,
  insertMisplacedSentence,
  milestoneSentence,
  MILESTONE_REFUSES_SUMMARY,
  READ_ONLY_REFUSAL,
  movedIntoSentence,
  adoptedPhaseSentence,
  groupSentence,
  ungroupSentence,
  type ActRow,
} from './trail/structuralActs';
import {
  useGroupTasks,
  useUngroupTasks,
  TaskGroupingRefused,
  describeGroupingRefusal,
} from '@/hooks/useTaskGrouping';
import {
  deriveGroupTarget,
  deriveUngroupTarget,
  describeGroupOutcome,
  describeGroupRefusal,
  describeUngroupOutcome,
  describeUngroupRefusal,
  flattenOutcome,
  type GroupingOutcome,
  type GroupTarget,
  type UngroupTarget,
} from './buildMode/groupOutcome';
import { GroupOutcomeNotice } from './GroupOutcomeNotice';
import { MIN_BAR_TRACK, SPLITTER_WIDTH, outlinePaneWidthFor } from './paneFloors';
import { ScheduleStructureButtons } from './ScheduleStructureButtons';
import {
  entriesForProject,
  newestStackEntry,
  newestUndoableEntry,
  useTrailStore,
} from './trail/trailStore';
import { SessionTrail } from './trail/SessionTrail';
import {
  StructuralUndoRefused,
  describeStructuralUndo,
  describeStructuralUndoRefusal,
  useUndoStructuralOperation,
} from '@/hooks/useStructuralUndo';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { previewDataDate } from './previewDataDate';

// ---------------------------------------------------------------------------
// ScheduleEmptyState — shown when tasks.length === 0 (rule 78)
// ---------------------------------------------------------------------------

export function ScheduleEmptyState({
  onAddTask,
  onImport,
  onAddPhase,
}: {
  onAddTask?: () => void;
  /** Shell v2 (#5106): "Import plan" beside the primary action. */
  onImport?: () => void;
  /** Shell v2 (#5106): "Add phase" beside the primary action. */
  onAddPhase?: () => void;
}) {
  return (
    <EmptyState
      className="h-full bg-neutral-surface"
      icon={GanttIcon}
      title={ROW_VOCABULARY.empty.title}
      description={ROW_VOCABULARY.empty.description}
      // A discoverable create CTA (#2044) — mirrors Board's empty state so a new
      // user is never left hunting for the small toolbar "+ Item" button. Omitted
      // for read-only roles (Viewer), who have no create affordance to offer.
      action={
        onAddTask || onImport || onAddPhase ? (
          <div className="flex flex-wrap justify-center gap-2">
            {onAddTask && (
              <Button variant="primary" onClick={onAddTask}>
                {ROW_VOCABULARY.create.emptyStateButton}
              </Button>
            )}
            {onImport && (
              <Button variant="secondary" onClick={onImport} data-testid="schedule-empty-import">
                Import plan
              </Button>
            )}
            {onAddPhase && (
              <Button
                variant="secondary"
                onClick={onAddPhase}
                data-testid="schedule-empty-add-phase"
              >
                Add phase
              </Button>
            )}
          </div>
        ) : undefined
      }
    />
  );
}

// ---------------------------------------------------------------------------
// ScheduleActionToastRenderer — action toast surface for the Duplicate Undo
// affordance (#477) and any future mutation that needs a follow-up button.
// Auto-dismisses on the toast's `durationMs` (default 6000, or the shared Undo window); explicit
// dismissal on Esc and on Undo click.
//
// The dwell is PAUSABLE (#3356). This surface is not the global `ToastHost` — the
// Schedule keeps its own renderer because its toast is the one backed by a session
// trail (see the `trailBacked` discussion in `components/Toast/toastStore.ts`) — but
// the WCAG 2.2.1 pause and web rule 356(d)'s "an element with focus inside it is
// never auto-removed" are a single shared implementation, `usePausableAutoDismiss`,
// not a copy. Two surfaces that have already diverged once on an accessibility
// guarantee will diverge again.
// ---------------------------------------------------------------------------

function ScheduleActionToastRenderer() {
  const toast = useScheduleStore((s) => s.scheduleActionToast);
  const setToast = useScheduleStore((s) => s.setScheduleActionToast);

  // Auto-dismiss timer — restarts whenever the toast identity changes, and stops
  // entirely while the toast is hovered or contains focus. Without the pause, an
  // Admin tabbing toward the cascade's Undo loses the button out from under the
  // focus ring when the dwell elapses — 8s for the classification cascade, 6s for
  // everything else — and focus falls to `<body>` (rule 368, WCAG 2.4.3).
  const { pauseHandlers } = usePausableAutoDismiss({
    active: toast !== null,
    durationMs: toast?.durationMs ?? (toast?.action?.label === 'Undo' ? UNDO_WINDOW_MS : 6000),
    restartKey: toast,
    onDismiss: () => setToast(null),
  });

  // Dismiss on Escape (consistent with other transient surfaces).
  useEffect(() => {
    if (!toast) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setToast(null);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [toast, setToast]);

  if (!toast) return null;
  return (
    <div
      // Named so a spec can reach THIS status region rather than whichever one
      // happens to share a word with it. The Schedule now carries three
      // (#3018): the reconciliation region, the structural-act region, and this
      // toast — and a `getByRole('status').filter({ hasText: 'Deleted' })` picks
      // up both this and the sentence the same act spoke.
      data-testid="schedule-action-toast"
      role="status"
      aria-live="polite"
      {...pauseHandlers}
      className="fixed bottom-[max(3.5rem,calc(var(--offline-banner-top,0px)+8px))] left-1/2 -translate-x-1/2 z-[60] min-w-[280px] max-w-[420px] px-4 py-2 rounded-card border border-neutral-border bg-neutral-surface-raised text-[13px] text-neutral-text-primary flex items-center gap-3"
    >
      <span className="flex-1">{toast.message}</span>
      {toast.action && (
        <button
          type="button"
          // `min-h-[44px]`/`min-w-[44px]`: rule 5's touch floor. The label is as
          // short as "Undo", so height alone does not reach 44×44 the way it does
          // on `ToastHost`'s wider padded pill button.
          className="min-h-[44px] min-w-[44px] px-2 text-brand-primary font-medium hover:underline focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none rounded-control"
          onClick={() => {
            toast.action!.onClick();
            // The handler is responsible for replacing or clearing the toast;
            // if it doesn't replace, fall through to clearing so we don't
            // leave a stuck "Undo" affordance after the action has fired.
            if (useScheduleStore.getState().scheduleActionToast === toast) {
              setToast(null);
            }
          }}
        >
          {toast.action.label}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ScheduleFallbackTable — shown when canvas 2D is not supported (rule 79)
// ---------------------------------------------------------------------------

interface ScheduleFallbackTableProps {
  tasks: Task[];
}

function ScheduleFallbackTable({ tasks }: ScheduleFallbackTableProps) {
  return (
    <div className="flex-1 overflow-auto p-4">
      <table className="w-full text-sm text-neutral-text-primary border-collapse">
        <thead>
          <tr className="border-b border-neutral-border">
            <th className="text-left py-1 pr-4 font-medium">{ROW_VOCABULARY.header.rowColumn}</th>
            <th className="text-left py-1 pr-4 font-medium">Start</th>
            <th className="text-left py-1 pr-4 font-medium">Finish</th>
            <th className="text-left py-1 font-medium">Duration</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((t) => (
            <tr key={t.id} className="border-b border-neutral-border/50">
              <td className="py-1 pr-4">{t.name}</td>
              <td className="py-1 pr-4">{t.start ? fmtUtcMedium(t.start) : ''}</td>
              <td className="py-1 pr-4">{t.finish ? fmtUtcMedium(t.finish) : ''}</td>
              <td className="py-1">{t.duration}d</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Canvas support check
// ---------------------------------------------------------------------------

function canvasIsSupported(): boolean {
  // SSR / no-DOM: treat as supported so the desktop canvas branch renders once
  // hydrated (matches the previous `typeof document !== 'undefined' ? … : true`).
  if (typeof document === 'undefined') return true;
  try {
    const c = document.createElement('canvas');
    return c.getContext('2d') !== null;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// PanelSplitter — drag handle between task list and timeline
// ---------------------------------------------------------------------------

interface PanelSplitterProps {
  currentTaskWidth: number;
  setWidth: (col: 'task', width: number) => void;
  /**
   * Upper bound on the name column, resolved ONCE by the host from the measured
   * pane (see `useSplitPaneMaxTaskWidth`) and shared with `TaskListHeader`'s own
   * Task handle. Two separators over one quantity must enforce and announce the
   * same range, or the narrower one is a decorative promise and the wider one is
   * the escape hatch.
   */
  maxTaskWidth: number;
}

/**
 * Re-exported so existing callers and `scheduleSurface.test.tsx` keep one import
 * site; the definitions live in `paneFloors.ts` because the E2E spec has to read
 * them without pulling this module's graph into the e2e tsconfig.
 */
export { MIN_BAR_TRACK, SPLITTER_WIDTH, outlinePaneWidthFor } from './paneFloors';

/** Lower bound on the name column; mirrors the store's `MIN_COL_WIDTHS.task`. */
const MIN_TASK_WIDTH = 120;
/** Absolute upper bound, before the container's own room narrows it further. */
const MAX_TASK_WIDTH = 600;

/**
 * How wide the name column may get, given the room on screen (#2960).
 *
 * `containerWidth` is the whole split pane and `nonTaskOutlineWidth` is what the
 * outline's other columns already take, so the difference is what is left for
 * the name column once the bar track keeps its floor.
 *
 * Two floors, and the second is the one that is easy to miss. A container of 0
 * (not yet measured, or jsdom) falls back to the absolute bound rather than
 * collapsing the column on first paint. And **the bound never reaches backwards
 * past the width the user already holds**: the Grid's default outline is 600px,
 * so in a ~780px pane the computed room is *negative* — a ceiling of 120 against
 * a current 220 would announce `valuemax < valuenow` (a WCAG 4.1.2 failure no
 * visual check sees) and collapse the column 220 → 120 on the first ArrowLeft.
 * An upper bound is permission to grow, never an instruction to shrink.
 *
 * This governs GROWING only. What stops the outline crowding the bar track out
 * of existence when the pane shrinks is `outlinePaneWidthFor` in `paneFloors.ts`
 * — a separate clamp precisely because this one must not reach backwards (#3279).
 */
export function maxTaskWidthFor(
  containerWidth: number,
  nonTaskOutlineWidth: number,
  currentTaskWidth: number,
): number {
  if (containerWidth <= 0) return Math.max(MAX_TASK_WIDTH, currentTaskWidth);
  const room = containerWidth - MIN_BAR_TRACK - nonTaskOutlineWidth;
  return Math.max(MIN_TASK_WIDTH, Math.min(MAX_TASK_WIDTH, room), currentTaskWidth);
}

/**
 * The one clamp EVERY writer of `widths.task` resolves through.
 *
 * Before #2960 only `PanelSplitter`'s keyboard path clamped: its pointer drag
 * could set any width at all, and `TaskListHeader`'s own Task resize handle —
 * a second, wider hit zone over the same persisted value — clamped to a local
 * constant of its own. On the Grid that merely looked wrong, because the data
 * columns still marked where the outline ended. On the Timeline everything
 * right of the outline IS the bar track, so an unbounded drag pushes the
 * surface off the viewport with nothing left to grab — and Task is the last
 * column there, which puts the two hit zones side by side.
 */
export function clampTaskWidth(next: number, max: number): number {
  return Math.min(Math.max(max, MIN_TASK_WIDTH), Math.max(MIN_TASK_WIDTH, next));
}

/** The width of `el`, measured before paint and then observed. 0 until it mounts. */
function useElementWidth(el: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === 'number') setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return width;
}

/**
 * The split pane's width, **observed** rather than measured on demand (#2960).
 *
 * The clamp needs the room on screen, and the obvious way to get it —
 * `getBoundingClientRect()` where it is needed — puts a forced synchronous
 * layout in two places it must never be. Inside a pointer-move handler it is a
 * write-then-read cycle at pointer rate: the previous move committed a new panel
 * width, so reading the pane's box flushes layout for the virtualized outline
 * and the canvas stack 60–120 times a second, on the one gesture whose entire
 * job is to feel direct. In the JSX (`aria-valuemax`) it is a layout read during
 * the *render phase*, on a component that re-renders whenever the engine reports
 * a bar hover — and on the very first render the ref is still null, so the
 * fallback constant gets announced to assistive tech as fact.
 *
 * A ResizeObserver answers both: the value is known before the drag starts, the
 * drag reads no layout at all, and the announced bound tracks a window resize or
 * a sidebar collapse without anybody asking it to. Returns 0 until measured,
 * which `maxTaskWidthFor` reads as "not laid out yet".
 */
function useObservedWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === 'number') setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

function PanelSplitter({ currentTaskWidth, setWidth, maxTaskWidth }: PanelSplitterProps) {
  const startXRef = useRef<number | null>(null);
  const startWidthRef = useRef<number>(currentTaskWidth);
  const coarsePointer = useIsCoarsePointer();

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    startXRef.current = e.clientX;
    startWidthRef.current = currentTaskWidth;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    if (startXRef.current === null) return;
    const delta = e.clientX - startXRef.current;
    setWidth('task', clampTaskWidth(startWidthRef.current + delta, maxTaskWidth));
  }

  function onPointerUp() {
    startXRef.current = null;
  }

  // Keyboard-operable alternative to pointer drag (WCAG 2.1.1). Arrow keys nudge
  // by 16px, Home/End jump to the min/max. Lower bound matches the store's
  // MIN_COL_WIDTHS.task clamp.
  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = currentTaskWidth - 16;
    else if (e.key === 'ArrowRight') next = currentTaskWidth + 16;
    else if (e.key === 'Home') next = MIN_TASK_WIDTH;
    else if (e.key === 'End') next = maxTaskWidth;
    if (next === null) return;
    e.preventDefault();
    setWidth('task', clampTaskWidth(next, maxTaskWidth));
  }

  // WAI-ARIA window-splitter pattern: a `separator` exposing aria-valuenow is a
  // focusable, keyboard-operable control (the standard resizable-pane idiom).
  // jsx-a11y models `separator` as static, so its focusability rules are disabled
  // for this element with intent rather than degrading the ARIA semantics.
  /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ROW_VOCABULARY.outline.resizePanel}
      tabIndex={0}
      aria-valuenow={Math.round(currentTaskWidth)}
      aria-valuemin={MIN_TASK_WIDTH}
      aria-valuemax={Math.round(maxTaskWidth)}
      aria-valuetext={outlineWidthValueText(Math.round(currentTaskWidth))}
      // `focus:`, not `focus-visible:` — this control takes focus from a pointer
      // drag on every single use, and Firefox and desktop Safari paint no
      // `:focus-visible` for pointer-driven focus (web rule 6.1).
      className="relative w-1 flex-shrink-0 cursor-col-resize bg-brand-primary/10 hover:bg-brand-primary/60 focus:bg-brand-primary focus:outline-none transition-colors z-10"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onKeyDown={onKeyDown}
    >
      {/* Coarse-pointer hit zone (web rule 5 / WCAG 2.5.5). A 4px rule is the
          right VISUAL weight for a pane divider and an unreachable target for a
          finger, so the target grows and the mark does not — `-inset-x-5` puts
          44px of grabbable width around a 4px line. Fine pointers keep the 4px
          target: a mouse can aim at it, and a 44px invisible band there would
          swallow clicks meant for the outline's last column or the first bar. */}
      {coarsePointer && <span aria-hidden="true" className="absolute -inset-x-5 inset-y-0" />}
    </div>
  );
  /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
}

// Display-menu labels for the toggleable task-list columns (#2097). The `task`
// column is always visible (locked) so it is deliberately absent.
// The key union is `Exclude<ColumnKey, 'task'>` rather than a hand-written list:
// a hand-written one lets a new column reach `surfaceToggleableColumns` with no
// label, which is an `undefined` menu row rather than a compile error (#3344).
const COLUMN_MENU_LABELS: Record<Exclude<ColumnKey, 'task'>, string> = {
  wbs: 'WBS',
  mode: 'Mode',
  links: 'Links',
  dur: 'Duration',
  start: 'Start',
  finish: 'Finish',
  progress: '% Complete',
  owner: 'Owner',
  totalFloat: 'Total float',
  freeFloat: 'Free float',
};

// ---------------------------------------------------------------------------
// ScheduleView — extracted callback bodies (#2081). Moving the branch-heavy
// effect/handler logic to module scope keeps ScheduleView's own cognitive
// complexity in budget; behavior is verbatim.
// ---------------------------------------------------------------------------

/** Each row's delivery mode, the mode a blank stands for, and the legend's key to both. */
function useScheduleModes(tasks: Task[], project: ApiProjectDetail | undefined) {
  const defaultMode = project?.default_delivery_mode;
  const rowModes = useMemo(() => computeRowModes(tasks, defaultMode), [tasks, defaultMode]);
  const legendModes = useMemo(
    () => defaultMode && { defaultMode, present: modesPresent(rowModes) },
    [defaultMode, rowModes],
  );
  return { defaultMode, rowModes, legendModes };
}

type DomRef = { current: HTMLDivElement | null };
type AddDependencyMutation = ReturnType<typeof useAddDependency>;

/**
 * Horizontal offset for canvas overlays — the width of the outline panel the
 * canvas starts to the right of.
 *
 * Both desktop surfaces render the outline since #2960, so the only case that
 * still resolves to 0 is the mobile full-width override (#1670), where
 * `ScheduleMainArea` returns the dedicated `MobileSchedule` surface and there is
 * no panel at all. Reading it off `isMobile` rather than off the view mode is
 * what keeps the Timeline's legend and unscheduled gutter anchored to the real
 * left edge of the bar track instead of to the container (#1221 shipped the
 * `viewMode === 'timeline' → 0` rule when Timeline genuinely had no panel).
 */
export function schedulePanelWidth(outlineRendered: boolean, outlineWidth: number): number {
  return outlineRendered ? outlineWidth : 0;
}

/**
 * Is a just-dispatched template apply still writing this project's rows? (#3312)
 *
 * ONE predicate, so the three surfaces that answer it — the desktop canvas, the
 * outline's draft row, and the mobile body — cannot disagree. They disagreeing is
 * the failure this replaces: each rendered its own empty state independently, and
 * every one of them was wrong in the same window.
 *
 * Four inputs, and each is load-bearing:
 *
 * - `applicationLoading` covers the window BEFORE the first poll resolves.
 *   Without it the blank canvas paints for one render and `BlankOutlineDraftRow`'s
 *   mount effect steals the caret — the exact invitation this state exists to
 *   withhold, just briefly enough to be unreproducible.
 * - `timedOut` is the bounded exit. `pending`/`running` has no terminal condition
 *   when the worker dies without writing one: the query keeps SUCCEEDING with a
 *   non-terminal value, so nothing errors and the skeleton would pulse forever over
 *   a surface offering no row to type and no template to apply.
 * - `taskCount` gates on ALL tasks, never the visible subset. A filter that hides
 *   every row of a populated project is a filter result, and keeps its own state.
 * - A terminal `failed` is still NOT seeding, and that stayed right when the failure
 *   finally got a surface (#3348): a failed apply is a total rollback, so the
 *   project really is empty and a live first row is the correct affordance for it.
 *   What was missing was never this predicate — it was that nothing else read the
 *   status. `SeedFailureBanner` states the failure ABOVE an untouched canvas, which
 *   is why this stayed a boolean instead of widening to a three-state union its four
 *   consumers would each have had to grow an arm for without acting on it.
 */
export function resolveScheduleSeeding(input: {
  applicationId: string | null;
  status: string | undefined;
  applicationLoading: boolean;
  timedOut: boolean;
  taskCount: number;
}): boolean {
  if (input.applicationId === null || input.timedOut || input.taskCount > 0) return false;
  return input.applicationLoading || input.status === 'pending' || input.status === 'running';
}

/**
 * Is the outline panel on screen at all? (#2960)
 *
 * ONE predicate, feeding both the render guard and `schedulePanelWidth`, because
 * the two disagreeing is invisible: the legend and the unscheduled gutter are
 * positioned by adding `panelWidth` to their left edge, so a panel that is not
 * rendered while the offset still reads 600 floats them into the middle of the
 * surface with nothing looking broken.
 *
 * Two cases answer no. **Mobile** returns the dedicated `MobileSchedule` surface
 * instead of the split pane (#1670), so there is no panel. And an **AGILE
 * project with nothing scheduled** gets `AgileScheduleEmptyState` full-width: the
 * card says there is nothing to draw yet and points at where agile work is
 * planned, and a live draft row beside it would invite the author to fill in a
 * form the card did not offer.
 */
export function scheduleOutlineRendered(
  isMobile: boolean,
  taskCount: number,
  methodology: Methodology,
): boolean {
  if (isMobile) return false;
  return !(taskCount === 0 && methodology === 'AGILE');
}

/**
 * Focus a row by id once it mounts, retrying across animation frames — F8 /
 * Shift+F8 (#2727, ADR-0776 §3) can jump to a row far outside the
 * virtualized window, so a single `querySelector` right after triggering the
 * scroll usually misses (the row hasn't rendered yet). Bounded to ~10 frames
 * (~160ms at 60fps) so a stale/removed id can't spin forever.
 */
function focusRowByIdSoon(id: string, attemptsLeft = 10): void {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`[data-row-id="${id}"]`);
    if (el) {
      el.focus();
      return;
    }
    if (attemptsLeft > 0) focusRowByIdSoon(id, attemptsLeft - 1);
  });
}

/**
 * The view mode to actually paint. Below md the desktop split-pane is unusable,
 * so phones are forced to full-width Timeline (#1670) without mutating the stored
 * `viewMode` — a rotate back to desktop restores the user's Grid/Timeline choice.
 */
function resolveEffectiveViewMode(
  isMobile: boolean,
  viewMode: 'grid' | 'timeline',
): 'grid' | 'timeline' {
  return isMobile ? 'timeline' : viewMode;
}

/**
 * What the blank canvas needs to offer "Apply a template" (#3423), or `undefined` for a
 * reader `POST /project-templates/{id}/apply/` would refuse: below Admin, or archived.
 *
 * `taskCount` is every row, not the visible ones: a filter that hides them all also draws
 * the blank canvas, and a template is not offered to that project (ADR-1720).
 *
 * The wait on an in-flight application outlasts the seeding skeleton's 60s exit on purpose: a stalled
 * worker writes its rows when it recovers, and the server queues a second, different
 * template rather than refusing it, so both would be written. An unknown status (the read
 * and its retry failed) withholds it too. A permanent 404 or 403 on the followed
 * application therefore keeps the entry away until a reload.
 */
function resolveTemplateApply(
  project: ReturnType<typeof useProject>['data'],
  {
    currentRole,
    taskCount,
    isDemoReadOnly,
    applicationId,
    application,
    onApplied,
  }: {
    currentRole: number | null;
    taskCount: number;
    isDemoReadOnly: boolean;
    applicationId: string | null;
    application: { status: string } | undefined;
    onApplied: (applicationId: string) => void;
  },
): ComponentProps<typeof BlankProjectStart>['templateApply'] {
  if (!project || project.is_archived || taskCount > 0 || isDemoReadOnly) return undefined;
  const mayBeWriting =
    application === undefined ||
    application.status === 'pending' ||
    application.status === 'running';
  if (applicationId !== null && mayBeWriting) return undefined;
  if (currentRole === null || currentRole < ROLE_ADMIN) return undefined;
  return {
    projectId: project.id,
    projectName: project.name,
    programId: project.program ?? null,
    onApplied,
  };
}

/**
 * The template application this page is following, tied to the project it was followed on.
 * The router keeps this view mounted across a switch between two resolved projects, so an
 * untagged id would show project A's banner on project B and withhold B's gallery.
 */
function useFollowedApplication(
  projectId: string | null,
): [string | null, (applicationId: string | null) => void] {
  const [followed, setFollowed] = useState<{ projectId: string | null; id: string } | null>(null);
  const follow = useCallback(
    (id: string | null) => setFollowed(id === null ? null : { projectId, id }),
    [projectId],
  );
  return [followed?.projectId === projectId ? followed.id : null, follow];
}

/** Project start + effective scheduling floor for the before-start prompt (#868/#884). */
function resolveProjectFloor(projectDetail: ReturnType<typeof useProject>['data']): {
  projectStartDate: string | null;
  effectiveFloorDate: string | null;
} {
  const projectStartDate = projectDetail?.start_date ?? null;
  return { projectStartDate, effectiveFloorDate: projectDetail?.start_floor ?? projectStartDate };
}

/**
 * Commit a canvas drag-to-link gesture (#1666) as an FS/0-lag dependency. Reads
 * the latest tasks + role from a ref so the effect can subscribe once per engine.
 * Server enforces cycle detection (400 cyclic_dependency) and self-link rejection.
 */
function commitCreateLink(
  { sourceId, targetId }: { sourceId: string; targetId: string },
  ctx: {
    createLinkStateRef: { current: { tasks: Task[]; dependenciesReadOnly: boolean } };
    addDep: AddDependencyMutation;
    ariaLiveRef: DomRef;
  },
) {
  const { tasks, dependenciesReadOnly } = ctx.createLinkStateRef.current;
  // `dependenciesReadOnly`, NOT the task-content `readOnly` (#3053) — a Scheduler
  // may author edges and may not author rows, so gating this on the row rule
  // withheld a gesture the server accepts. Belt to the engine's braces: since
  // #3053 the engine does not emit `create-link` at all without the authority,
  // but the commit path keeps its own guard so a future caller of the event
  // cannot reintroduce the write without re-deciding the permission.
  if (dependenciesReadOnly) return;
  const nameOf = (id: string) => tasks.find((t) => t.id === id)?.name ?? 'task';
  const sourceName = nameOf(sourceId);
  const targetName = nameOf(targetId);
  // Offline guard (rule 29): skip the mutation, stay calm — the preview was
  // already cleared on pointerup. One info toast, no arrow.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    toast.info('You’re offline — link not saved.');
    return;
  }
  ctx.addDep.mutate(
    { predecessor: sourceId, successor: targetId, dep_type: 'FS', lag: 0 },
    {
      onSuccess: () => {
        // Success is confirmed by the arrow itself (no visual toast); the
        // aria-live status is the accessible equivalent (rule 30).
        if (ctx.ariaLiveRef.current) {
          ctx.ariaLiveRef.current.textContent = `Linked ${sourceName} → ${targetName}.`;
        }
      },
      onError: (err) => {
        const cyc = parseCyclicDependencyError(err);
        if (cyc) {
          toast.error('Can’t link these — it would create a circular dependency.');
          if (ctx.ariaLiveRef.current) {
            ctx.ariaLiveRef.current.textContent = 'Could not link — circular dependency.';
          }
        } else {
          toast.error(describeDependencyWriteError(err, 'Could not create the link. Try again.'));
        }
      },
    },
  );
}

/** The task a `#task-<id>` deep link names, or null. */
function taskIdFromHash(hash: string): string | null {
  return /^#task-(.+)$/.exec(hash)?.[1] ?? null;
}

/**
 * The row a `#task-<id>` link names, which is exempt from the child-row cap for as long
 * as this page is open. The store's scroll target cannot carry that: the list clears it on
 * its next pass, often before the canvas is ready to scroll, and the row would be capped
 * again. `linkedRowId` is kept after the hash goes, so opening a drawer does not take the
 * row away; `hashTaskId` is only what the URL names now.
 */
function useHashLinkedRow() {
  const { hash } = useLocation();
  const hashTaskId = taskIdFromHash(hash);
  const [linkedRowId, setLinkedRowId] = useState(hashTaskId);
  if (hashTaskId !== null && hashTaskId !== linkedRowId) setLinkedRowId(hashTaskId);
  return { hash, hashTaskId, linkedRowId };
}

/**
 * Deep-link scroll + pulse (issue 734). Scrolls the `#task-<id>` target into view
 * (horizontally to its date, vertically to its row) and fires the milestone pulse.
 * Guarded by a ref so it fires once per hash, only after tree + scales are ready.
 */
function runTaskHashDeepLink(ctx: {
  hash: string;
  engine: GanttEngine | null;
  scheduleScales: GanttScaleData | null;
  visibleTasks: Task[];
  allTasks: Task[];
  canvasScrollRef: DomRef;
  handledHashRef: { current: string | null };
  setPulsingMilestoneAt: (v: { x: number; y: number }) => void;
  setPulsingMilestoneId: (id: string) => void;
}) {
  const taskId = taskIdFromHash(ctx.hash);
  if (!taskId) {
    ctx.handledHashRef.current = null;
    return;
  }
  if (ctx.handledHashRef.current === ctx.hash) return;
  if (!ctx.engine || !ctx.scheduleScales) return;
  // The opening frame can change the zoom in this same pass. Wait for the render that
  // carries the new scale: until then the canvas is the old width, so the scroll would
  // clamp and the pulse would be placed on the old scale.
  // Compared by zoom, not identity: a task load rebuilds the engine's scale unannounced.
  if (ctx.engine.scales?.pxPerMs !== ctx.scheduleScales.pxPerMs) return;
  const rowIdx = ctx.visibleTasks.findIndex((t) => t.id === taskId);
  if (rowIdx < 0) return; // task/tree not loaded yet — retry on next render
  const target = ctx.allTasks.find((t) => t.id === taskId);
  const dateIso = target?.plannedStart ?? target?.finish ?? null;
  // Latch now so a later visibleTasks identity change can't re-fire the pulse.
  ctx.handledHashRef.current = ctx.hash;

  // Vertical: center the target row in the scroll viewport. Instant so the
  // pulse coordinates below read the settled scrollTop (a smooth animation
  // would leave the diamond ring anchored on a stale row position).
  const canvas = ctx.canvasScrollRef.current;
  let scrollTop = 0;
  if (canvas) {
    scrollTop = Math.max(0, rowIdx * ROW_HEIGHT + ROW_HEIGHT / 2 - canvas.clientHeight / 2);
    canvas.scrollTop = scrollTop;
  }

  // Horizontal + pulse: center the target date and ring the diamond. Instant
  // horizontal scroll keeps scrollLeft settled before the pulse re-renders
  // (the overlay subtracts scrollLeft at render time, rule §57).
  if (dateIso) {
    ctx.engine.scrollToDate(dateIso, 'instant');
    // Ring the diamond where it is drawn (#4079): a milestone that follows work
    // sits at the end of its day, not at its planned_start.
    const x =
      target?.isMilestone && target.start
        ? milestoneX(target.start, target.milestoneAtDayEnd, ctx.scheduleScales)
        : dateToLeft(dateIso, ctx.scheduleScales);
    const y = CHART_HEADER_HEIGHT + rowIdx * ROW_HEIGHT + ROW_HEIGHT / 2 - scrollTop;
    // Guard on the value, not on an exception. This was a try/catch commented
    // "dateToLeft can throw on out-of-range dates" — it cannot: it is
    // `parseUTCDate(iso).getTime() - start.getTime()` times a scalar, and an
    // unparseable date yields `Invalid Date` whose `getTime()` is NaN. So the
    // catch never fired and the case it claimed to handle fell straight
    // through, positioning the pulse at NaN (#2380).
    if (Number.isFinite(x)) {
      ctx.setPulsingMilestoneAt({ x, y });
      ctx.setPulsingMilestoneId(taskId);
    }
  }
}

/**
 * True once the task rows exist to draw: not the loading skeleton, and not the first
 * filtered load. Lives outside `ScheduleView` so its `||` chain does not count
 * against that function's complexity ceiling.
 */
function areRowsReady(isLoading: boolean, rawTasks: unknown, filterStatus: string): boolean {
  return !(isLoading || !rawTasks || filterStatus === 'first-load');
}

/** The task list is on screen only with rows, no load error, and an outline to hold it. */
function isTaskListMounted(rowsReady: boolean, error: unknown, outlineRendered: boolean): boolean {
  return rowsReady && !error && outlineRendered;
}

/**
 * `?task=<id>` deep-link → open-drawer consume (issues #2031, #2232). Opens +
 * scrolls to a task the live param names when it isn't already the selection,
 * latching on `lastConsumedTaskParamRef` so a just-closed drawer never reopens.
 */
function consumeTaskParam(ctx: {
  taskParam: string | null;
  selectedTaskId: string | null;
  allTasks: Task[];
  /** `undefined` until the first run after mount, which is what tells an arrival apart. */
  lastConsumedTaskParamRef: { current: string | null | undefined };
  setSelectedTaskId: (id: string | null) => void;
  expand: (ids: string[]) => void;
  scrollToTask: (id: string) => void;
}) {
  const { taskParam } = ctx;
  // A row inside a folded phase is not in the list, so a scroll alone finds nothing.
  const revealTask = (id: string) => {
    const ancestors = ancestorIdsOf(ctx.allTasks, [id]);
    if (ancestors.length > 0) ctx.expand(ancestors);
    ctx.scrollToTask(id);
  };
  if (!taskParam) {
    // Param cleared (drawer closed) — reset so a later re-link to the SAME
    // task is treated as a fresh deep-link and opens again.
    ctx.lastConsumedTaskParamRef.current = null;
    return;
  }
  if (taskParam === ctx.selectedTaskId) {
    // Drawer already reflects the param (mount consume, or our own mirror
    // after an in-app selection). Record it so the close→null transition
    // below doesn't reopen it.
    // The selection outlives this view, so a second arrival on the same link finds
    // it already set. The list is new and at its top, so it still has to scroll, once
    // the tasks are here to say which phases the row sits in.
    if (ctx.lastConsumedTaskParamRef.current === undefined) {
      if (ctx.allTasks.length === 0) return;
      revealTask(taskParam);
    }
    ctx.lastConsumedTaskParamRef.current = taskParam;
    return;
  }
  if (taskParam === ctx.lastConsumedTaskParamRef.current) return; // handled already
  // Wait for the task tree to load before deciding the id is unknown.
  if (ctx.allTasks.length === 0) return;
  ctx.lastConsumedTaskParamRef.current = taskParam;
  if (ctx.allTasks.some((t) => t.id === taskParam)) {
    ctx.setSelectedTaskId(taskParam);
    revealTask(taskParam);
  }
  // Unknown id: latch (don't retry) and leave the drawer closed.
}

/** Closing toast copy for a duplicate — names what the clone does NOT carry (#2919). */
export const DUPLICATE_NOT_CLONED_MESSAGE =
  'Duplicated. Assignees and dependencies were not copied.';

/**
 * The async work behind `buildModeApi.duplicateSubtree` (⌘D / Ctrl+D / row
 * menu Duplicate, #2727, ADR-0776 §2, amending ADR-0066 §Q1): create each
 * root's subtree top-down so every descendant's new parent id is already
 * known, then surface the Duplicate-into-an-active-sprint Undo affordance.
 *
 * Dependencies and assignees are never cloned (assignees can be copied afterwards, onto leaf clones only) — extended uniformly to every
 * duplicated node, including edges internal to the duplicated subtree. Only the
 * root's name gets the "(copy)" suffix; descendants move with the subtree
 * unchanged. A clone with no allocation is invisible to every capacity number,
 * so the closing toast names what was left behind (#2919) and, when a source
 * row had assignees, offers to copy them across.
 */
async function duplicateSubtreeRoots(
  rootIds: string[],
  tree: ReturnType<typeof buildWbsTree>,
  allTasks: Task[],
  sprintsById: Map<string, { id: string; name: string; state: string }>,
  createTaskMut: ReturnType<typeof useCreateTask>,
  updateTaskMut: ReturnType<typeof useUpdateTask>,
  projectId: string,
  setScheduleActionToast: (toast: ScheduleActionToast | null) => void,
): Promise<void> {
  // Clones whose source carried assignees, for the "Copy assignees" action.
  const assigneeCopies: AssigneeCopy[] = [];
  // The active-sprint Undo, kept so the closing toast does not displace it.
  let sprintUndo: ScheduleActionToast['action'];
  for (const rootId of rootIds) {
    const subtree = collectSubtree(tree, rootId);
    if (subtree.length === 0) continue;
    const [rootNode, ...descendants] = subtree;
    const rootSiblingNames = allTasks
      .filter((t) => t.parentId === rootNode.task.parentId)
      .map((t) => t.name);
    const idMap = new Map<string, string>();
    try {
      const rootCreated = await createTaskMut.mutateAsync({
        name: buildCopyName(rootNode.task.name, rootSiblingNames),
        duration: rootNode.task.duration,
        parent_id: rootNode.task.parentId,
        sprint: rootNode.task.sprintId ?? null,
        is_milestone: rootNode.task.isMilestone,
        ...(rootNode.task.deliveryMode ? { delivery_mode: rootNode.task.deliveryMode } : {}),
      });
      idMap.set(rootNode.task.id, rootCreated.id);
      if (descendants.length === 0) noteAssignees(rootNode.task, rootCreated.id);
      const rootSprint = rootNode.task.sprintId
        ? sprintsById.get(rootNode.task.sprintId)
        : undefined;
      if (rootSprint?.state === 'ACTIVE') {
        sprintUndo = {
          label: 'Undo',
          onClick: whenOnline(
            () => {
              updateTaskMut.mutate({ id: rootCreated.id, projectId, sprint: null });
              setScheduleActionToast({ message: 'Moved to backlog', durationMs: 2000 });
            },
            (onClick) =>
              setScheduleActionToast({
                message: `Added to ${rootSprint.name}`,
                action: { label: 'Undo', onClick },
              }),
          ),
        };
        setScheduleActionToast({ message: `Added to ${rootSprint.name}`, action: sprintUndo });
      }
      for (const node of descendants) {
        if (!node.task.parentId) continue; // unreachable — every descendant has a parent within the subtree
        const newParentId = idMap.get(node.task.parentId);
        if (!newParentId) continue;
        const created = await createTaskMut.mutateAsync({
          name: node.task.name,
          duration: node.task.duration,
          parent_id: newParentId,
          sprint: node.task.sprintId ?? null,
          is_milestone: node.task.isMilestone,
          ...(node.task.deliveryMode ? { delivery_mode: node.task.deliveryMode } : {}),
        });
        idMap.set(node.task.id, created.id);
        if (node.children.length === 0) noteAssignees(node.task, created.id);
      }
    } catch (error) {
      // Each copy is a create under a parent, refused like any other (#4830, #5046).
      toast.error(
        linkRefusalMessage(error) ?? "Couldn't duplicate the task — try again.",
        LINK_REFUSAL_TOAST_MS,
      );
      return;
    }
  }
  const hasAssignees = assigneeCopies.length > 0;
  // One toast slot: the sprint Undo outranks Copy assignees because it reverses
  // a side effect the user did not ask for, while copying is opt-in and the
  // owners can still be set from the row.
  const copyAssignees = hasAssignees
    ? {
        label: 'Copy assignees',
        onClick: () => {
          void applyAssigneeCopies(
            assigneeCopies,
            projectId,
            updateTaskMut.mutateAsync,
            setScheduleActionToast,
          );
        },
      }
    : undefined;
  setScheduleActionToast({
    message: DUPLICATE_NOT_CLONED_MESSAGE,
    action: sprintUndo ?? copyAssignees,
  });

  // Leaf clones only: the server refuses `owners` on a summary task, and every
  // cloned parent has children by the time the action is clicked.
  function noteAssignees(source: Task, cloneId: string): void {
    const owners = ownersFromSource(source);
    if (owners) assigneeCopies.push({ cloneId, owners });
  }
}

// ---------------------------------------------------------------------------
// ScheduleView
// ---------------------------------------------------------------------------

/** Sprint windows are on the chart only when there are sprints and the switch is on. */
function drawsSprintWindows(bandCount: number, switchedOn: boolean): boolean {
  return bandCount > 0 && switchedOn;
}

export function ScheduleView() {
  // Subscribe to the pointer class (#2997). The value is the same one the canvas
  // engine and the hit index read through the `ROW_HEIGHT` live binding — the
  // subscription is what turns a coarse/fine flip into a re-render, so the
  // scroll spacer below is resized in the same commit the engine repaints in.
  const { rowHeight, coarse: coarsePointer } = useRowMetrics();
  // document.title for this route is set at the router level (router.tsx
  // `handle.title`) — see RouteTitle (issue 1915, completes #1327 A4).
  const projectId = useProjectId() ?? null;
  // `string | undefined` variant reused by the many hooks/props that want an
  // optional (rather than nullable) project id — computed once so each call site
  // isn't its own `?? undefined` expression.
  const projectIdUndef = projectId ?? undefined;
  const itl = useIterationLabel(projectIdUndef);
  // First paint from the slim bootstrap (#3382).
  // `isSlim` is true while those rows are still the projection: the drawer, which
  // seeds a draft from the whole row (notes, estimates, custom fields), and the
  // per-row edit verdicts (`can_edit`, which the projection omits) wait for the full
  // rows; the bars and the outline do not.
  const {
    tasks: rawTasks,
    links: rawLinks,
    externalLinks,
    isLoading,
    error,
    isSlim,
    linksStatus,
    retryLinks,
  } = useScheduleTasks(undefined, { bootstrap: true });
  const { linksState, linksReady } = resolveLinksState(linksStatus);
  const { data: mcResult } = useMonteCarloResult(projectIdUndef);
  const allTasks = useMemo(() => rawTasks ?? [], [rawTasks]);
  const cpmLeafSummaryIds = useCpmLeafSummaryIds(projectIdUndef, allTasks);

  // The hosted read-only demo (ADR-1197). Everything gated on this is #4050's
  // first-screen work: five strips collapse into one bar, the tray starts
  // collapsed, the opening framing is Fit, and the landing mode is Read. A
  // normal install reads `false` here and renders exactly as it did before.
  const { isDemoReadOnly } = useDemoMode();
  const allLinks = useMemo(() => rawLinks ?? [], [rawLinks]);
  const { expandedIds, toggle: toggleExpandRaw, expandAll, expand } = useWbsStore();
  // Shell v2 Schedule (#4796): declared here, ahead of the row derivation, because
  // the opening-state cap and the no-committed-start filter (#5106) are part of it.
  const shellV2 = useFeatureFlag(SCHEDULE_SHELL_V2_FLAG);
  const showAllChildren = useScheduleV2OpeningStore((s) => s.showAll);
  const setHiddenByCap = useScheduleV2OpeningStore((s) => s.setHidden);
  const [noStartOnly, setNoStartOnly] = useState(false);
  // Today on a phone scrolls the list, not a canvas (#5106): a counter the list watches.
  const [mobileTodaySignal, setMobileTodaySignal] = useState(0);
  // Rows the 10-child cap is hiding right now (#5106). A selection or jump to a row
  // that is ALREADY on screen needs no exemption, so these selectors stay null for it
  // and a click in the capped v2 list does not rebuild the row list; only a reach for
  // a hidden row (search, deep link, keyboard jump) changes the memo's input.
  const capHiddenIdsRef = useRef<ReadonlySet<string>>(new Set());
  const { selectedForCap: selectedTaskIdForCap, scrollTargetForCap: scrollTargetIdForCap } =
    useCapExemptIds(!noStartOnly, capHiddenIdsRef);
  // Recurring series folded into one row each (#4503), in both shells.
  const openRecurringIds = useRecurringRowsStore((s) => s.openIds);
  const openRecurring = useRecurringRowsStore((s) => s.open);
  const setRecurringGroups = useRecurringRowsStore((s) => s.setGroups);
  const { hash, hashTaskId, linkedRowId } = useHashLinkedRow();

  // Sprint lookup for the Duplicate Undo affordance (#477) and the blast-radius
  // hint (#480). The first page holds the oldest sprints, so the live ones are
  // read separately and win over any stale copy in it.
  const { sprints } = useSprints(projectId);
  const liveSprints = useLiveSprints(projectId);
  const sprintsById = useMemo(() => {
    const m = new Map<string, { id: string; name: string; state: string }>();
    for (const s of [...sprints, ...liveSprints]) {
      m.set(s.id, { id: s.id, name: s.name, state: s.state });
    }
    return m;
  }, [sprints, liveSprints]);

  // Hover-chain state (#475) — driven by TaskListRow.onMouseEnter / onFocus.
  // `useDependencyHover` coalesces through rAF and resolves predecessor +
  // successor sets via BFS over the unfiltered link graph.
  const [hoveredTaskId, setHoveredTaskId] = useState<string | null>(null);
  // Touch has no hover: a tap pins the same chain (#481). Hover wins while present.
  const { pinnedTaskId, tap, clearPin, onHover, onOutlineClickCapture } =
    useTapPin(setHoveredTaskId);
  const chainOriginId = hoveredTaskId ?? pinnedTaskId;
  // No chain while the links are unknown: a chain of one would dim every other row.
  const hoverChain = useDependencyHover(chainIf(linksReady, chainOriginId), allLinks, allTasks);

  // Sprint blast-radius hint (#480): read-only, never gates an action.
  const hoverSprintDownstream = useMemo(
    () => countSprintCommitted(hoverChain.successors, allTasks, sprintsById),
    [hoverChain, allTasks, sprintsById],
  );
  // Identity-stable so memoized rows do not re-render on every data change; a row
  // calls it only while its menu is open.
  const blastInputsRef = useRef({ allLinks, allTasks, sprintsById });
  useLayoutEffect(() => {
    blastInputsRef.current = { allLinks, allTasks, sprintsById };
  }, [allLinks, allTasks, sprintsById]);
  const getSprintDownstream = useCallback((taskId: string) => {
    const { allLinks, allTasks, sprintsById } = blastInputsRef.current;
    if (sprintsById.size === 0) return 0;
    const { successors } = resolveChain(taskId, buildChainAdjacency(allLinks, allTasks));
    return countSprintCommitted(successors, allTasks, sprintsById);
  }, []);

  // #806: if the currently-hovered task is removed from the list (delete,
  // server-side prune, etc.), React's `onMouseLeave` never fires on the
  // unmounted row, so `hoveredTaskId` stays pinned to the dead id. That keeps
  // `focusChainIds = {deletedId}` active and every other row renders with
  // `dimmed` (opacity-0.22 + pointer-events-none) until the next mouse move.
  // Result: right-click on the next row is silently swallowed. Clear the hover
  // explicitly whenever its target task disappears.
  useEffect(() => {
    if (hoveredTaskId && !allTasks.some((t) => t.id === hoveredTaskId)) {
      setHoveredTaskId(null);
    }
  }, [hoveredTaskId, allTasks]);
  useEffect(() => {
    if (pinnedTaskId && !allTasks.some((t) => t.id === pinnedTaskId)) clearPin();
  }, [pinnedTaskId, allTasks, clearPin]);

  // URL-synced view state (issue #2046). Zoom/view-mode/column-widths already
  // persist (rule 43) but the display filters below were session-ephemeral — so
  // "send the stakeholder the critical-path-only view" was impossible as a link.
  // The display filters are mirrored into shareable query params; `?task=` (the
  // open drawer, issue #2031) round-trips through the same params object below.
  const [searchParams, setSearchParams] = usePageSearchParams();

  // Focus mode and CP-only filter (issue #131) — seeded from / mirrored to URL.
  // These two, and Critical path below, are shell v1 controls. Shell v2 has no switch for
  // them, so a link that carries one must not narrow the page with no way to undo it.
  const [focusToggle, setFocusModeEnabled] = useState(() => searchParams.get('focus') === '1');
  const focusModeEnabled = focusToggle && !shellV2;
  const [cpToggle, setShowCpOnly] = useState(() => searchParams.get('cp') === '1');
  const showCpOnly = cpToggle && !shellV2;

  // Render filters (#248) — toggle which bar types are drawn on the canvas.
  // Both keep summary tasks visible so the WBS hierarchy doesn't collapse.
  const [criticalToggle, setShowCriticalOnly] = useState(() => searchParams.get('crit') === '1');
  const showCriticalOnly = criticalToggle && !shellV2;
  const [showMilestonesOnly, setShowMilestonesOnly] = useState(
    () => searchParams.get('ms') === '1',
  );
  // Mirror the display filters back into the URL so the filtered view is
  // shareable. Booleans are presence-encoded (`?cp=1`); false drops the key.
  const displayParamsRef = useRef(searchParams);
  displayParamsRef.current = searchParams;
  useEffect(() => {
    // A write that changes nothing still navigates, and a navigation drops the
    // `#task-<id>` hash a deep link arrived with before the scroll has read it.
    const current = displayParamsRef.current;
    const wanted = new URLSearchParams(current);
    const flag = (key: string, on: boolean) => (on ? wanted.set(key, '1') : wanted.delete(key));
    flag('focus', focusModeEnabled);
    flag('cp', showCpOnly);
    if (!shellV2) flag('crit', showCriticalOnly);
    flag('ms', showMilestonesOnly);
    if (wanted.toString() === current.toString()) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        const setFlag = (key: string, on: boolean) => {
          if (on) next.set(key, '1');
          else next.delete(key);
        };
        setFlag('focus', focusModeEnabled);
        setFlag('cp', showCpOnly);
        // Under shell v2 this key is an old spelling of the shared `critical` filter,
        // which reads and retires it.
        if (!shellV2) setFlag('crit', showCriticalOnly);
        setFlag('ms', showMilestonesOnly);
        return next;
      },
      { replace: true },
    );
  }, [
    shellV2,
    focusModeEnabled,
    showCpOnly,
    showCriticalOnly,
    showMilestonesOnly,
    setSearchParams,
  ]);

  // The shared filter (ADR-1697), shell v2 only. A null project turns the hook off, so the
  // v1 page keeps its own toggles and leaves the shared keys in the URL untouched.
  const filterableRows = useMemo(
    () => (showMilestonesOnly ? allTasks.filter((t) => t.isSummary || t.isMilestone) : allTasks),
    [allTasks, showMilestonesOnly],
  );
  // Turning Mine on or off here is remembered for the Board, which carried it in
  // (#5614). The filter below is off in v1, so this is never called there.
  const { setEnabled: setMine } = useMyTasksFilter(projectId ?? undefined);
  const filter = useViewFilters({
    projectId: shellV2 ? (projectId ?? null) : null,
    capability: SCHEDULE_FILTERS,
    rows: rawTasks ?? undefined,
    drawn: filterableRows,
    onMineChange: setMine,
  });
  const savedViews = useSavedViews({ projectId, home: 'schedule', off: !shellV2 });
  const rowFilter = useMemo(
    () => classifyScheduleRows(filterableRows, shellV2 ? filter.ids : null),
    [filterableRows, shellV2, filter.ids],
  );
  // Off on every visit: hiding rows also hides the predecessors that explain a date.
  const [onlyMatching, setOnlyMatching] = useState(false);
  const hidingNonMatching = onlyMatching && rowFilter.stateById.size > 0;

  // Chart presentation prefs (#2097) — dependency-line visibility, on-bar task
  // name placement, and progress-pill visibility. localStorage-backed, never URL
  // (URL stays reserved for shareable *data* filters focus/cp/crit/ms).
  const {
    prefs: chartPrefs,
    setDependencyLinesVisible,
    setTaskNamePlacement,
    setProgressPillsVisible,
    setSprintBandsVisible,
    setBaselineBarsVisible,
    setShowAllAtAnyDensity,
    setBaselineMoveThreshold,
    setAllBaselineBars,
  } = useScheduleChartPrefs();

  // Ghost bars need a baseline to draw (#3821, #5609). The menu item follows
  // `hasBaseline`; the canvas flag and the legend row follow `dates !== null` too.
  const {
    hasBaseline,
    activeBaselineDates,
    drawnBaselineId,
    drawnBaselineName,
    baselineLabel: baselineName,
    drawnBaselineChip,
  } = useDrawnBaselineOverlay(projectId, chartPrefs.baselineBarsVisible, setBaselineBarsVisible);

  // Filter links to critical-path only when showCpOnly is active, and drop them
  // entirely when the Chart menu hides dependency lines (#2097) — passing [] also
  // removes hidden arrows from hit-testing, not just paint.
  const links = useMemo(() => {
    if (!chartPrefs.dependencyLinesVisible) return [];
    return showCpOnly ? allLinks.filter((l) => l.isCritical) : allLinks;
  }, [allLinks, showCpOnly, chartPrefs.dependencyLinesVisible]);

  const recordTrailAct = useTrailStore((st) => st.record);
  const attachTrailOperation = useTrailStore((st) => st.attachOperation);
  const markTrailUndone = useTrailStore((st) => st.markUndone);
  const trailEntries = useTrailStore((st) => entriesForProject(st, projectId));
  const undoStructuralMut = useUndoStructuralOperation(projectId);

  // aria-live (polite) — drag announcements via DOM ref (rule 30)
  const ariaLiveRef = useRef<HTMLDivElement>(null);
  // aria-live (assertive) — keyboard nudge announcements; must interrupt immediately (rule 53)
  const ariaAssertiveRef = useRef<HTMLDivElement>(null);

  // Server-reconciliation markers (ADR-0784, #2725). The hook feeds the
  // full-snapshot path; the WebSocket delta path is wired in useProjectWebSocket.
  useScheduleReconciliation(projectId, allTasks);
  const reviewFilterActive = useReconcileStore((s) => s.reviewFilterActive);
  const reconcileEntries = useReconcileStore((s) => s.entries);
  const unitemizedRun = useReconcileStore((s) => s.unitemizedRun);
  // Dismissal is a timestamp, not a per-visit latch (#4947): a moved row, a run too
  // large to itemize (#3158) or a reload (#4949) that lands after the Dismiss
  // re-opens the panel — see `reforecastPanelVisible`.
  const [reforecastDismissedAt, setReforecastDismissedAt] = useState<number | null>(null);
  // #3388: dismissed for this mount only, like the reforecast panel above —
  // reopening the Schedule (or another tab) is a fresh "you're near the tested
  // ceiling" moment worth restating, not a preference to remember forever.
  const [taskCeilingDismissed, setTaskCeilingDismissed] = useState(false);
  const setWorkingDaysMask = useReconcileStore((s) => s.setWorkingDaysMask);
  const setReviewFilter = useReconcileStore((s) => s.setReviewFilter);
  const reviewTaskIds = useMemo(() => reviewableTaskIds(reconcileEntries), [reconcileEntries]);

  /** False while the loading skeleton stands in for the task list and the chart. */
  const rowsReady = areRowsReady(isLoading, rawTasks, filter.status);

  // Build tree and compute visible tasks for collapse/expand
  const {
    visibleTasks,
    countedTasks,
    summaryIds,
    childCountById,
    hiddenByCap,
    recurringGroups,
    reachedTemplateId,
  } = useMemo(() => {
    if (allTasks.length === 0)
      return {
        visibleTasks: allTasks,
        countedTasks: allTasks,
        summaryIds: new Set<string>(),
        childCountById: new Map<string, { name: string; count: number }>(),
        hiddenByCap: new Map<string, number>(),
        recurringGroups: new Map<string, RecurringGroup>(),
        reachedTemplateId: null,
      };
    const tree = buildWbsTree(allTasks);
    const sIds = new Set(allTasks.filter((t) => t.isSummary).map((t) => t.id));
    // The no-committed-start filter looks at every row, not just the unfolded
    // ones: the footer counts the whole project, so the list it opens must too.
    const visible = flattenVisible(tree, shellV2 && noStartOnly ? sIds : expandedIds).map(
      (n) => n.task,
    );
    // Rows in each summary's SUBTREE. Descendants rather than direct children
    // because folding hides the whole subtree, so that is what "N hidden" —
    // and therefore "N inside" — is counting (#3025). Read by the fold
    // announcement, the row's own statement, and the group/ungroup notices.
    const counts = new Map<string, { name: string; count: number }>();
    const walk = (nodes: ReturnType<typeof buildWbsTree>): number => {
      let total = 0;
      for (const n of nodes) {
        const descendants = walk(n.children);
        total += 1 + descendants;
        if (n.task.isSummary) counts.set(n.task.id, { name: n.task.name, count: descendants });
      }
      return total;
    };
    walk(tree);
    // Render filters (#248) — keep summaries so the WBS hierarchy stays intact;
    // only filter leaf rows. When both toggles are on we OR (matching either).
    let filtered = visible;
    if (showCriticalOnly || showMilestonesOnly) {
      filtered = visible.filter((t) => {
        if (t.isSummary) return true;
        if (showCriticalOnly && t.isCritical) return true;
        if (showMilestonesOnly && t.isMilestone) return true;
        return false;
      });
    }
    // "Show N changes" (ADR-0784 §D8) — narrow to rows the server moved or
    // refused. Applied AFTER the render filters and, like them, keeping
    // summaries so the WBS hierarchy a reviewed row sits in stays legible.
    if (reviewFilterActive && reviewTaskIds.size > 0) {
      filtered = filtered.filter((t) => t.isSummary || reviewTaskIds.has(t.id));
    }
    // "Only matching rows". Before the cap, so its ten are ten matches.
    filtered = applyHideNonMatching(filtered, rowFilter, onlyMatching);
    // Shell v2 (#5106): the header roll-up's filter, then the 10-child cap.
    // Both keep summaries, so the hierarchy a surviving row sits in stays legible.
    let hiddenByCap = new Map<string, number>();
    if (shellV2 && noStartOnly) {
      // Keep each match's ancestor summaries (so it sits in its phase) and drop
      // summaries with no match beneath them.
      const byId = new Map(filtered.map((t) => [t.id, t]));
      const keep = new Set<string>();
      for (const t of filtered) {
        if (t.isSummary || !isMissingCommittedStart(t)) continue;
        for (let cur: Task | undefined = t; cur && !keep.has(cur.id); ) {
          keep.add(cur.id);
          cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
      }
      filtered = filtered.filter((t) => keep.has(t.id));
    }
    if (shellV2 && !noStartOnly) {
      // A row the reader selected or jumped to is never hidden by the cap, nor
      // are the ancestors it hangs from. Nor is a row the filter matched, or the
      // `context` rows leading to it: the filter must not report a match nobody can see.
      const exempt = new Set<string>();
      for (const [id, state] of rowFilter.stateById) if (state !== 'dim') exempt.add(id);
      const byId = new Map(filtered.map((t) => [t.id, t]));
      for (const id of [selectedTaskIdForCap, scrollTargetIdForCap, linkedRowId]) {
        for (let cur = id ? byId.get(id) : undefined; cur; ) {
          exempt.add(cur.id);
          cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
      }
      const capped = capChildren(
        filtered,
        (t) => t.parentId ?? null,
        showAllChildren,
        undefined,
        exempt,
      );
      filtered = capped.rows;
      hiddenByCap = capped.hiddenByParent;
    }
    // Last, so a series is folded onto a row that is really on the list. Not under the
    // no-committed-start filter: its count and its rows have to agree.
    let recurringGroups = new Map<string, RecurringGroup>();
    let reachedTemplateId: string | null = null;
    let foldedIds: ReadonlySet<string> = new Set();
    // Folding is layout, so the summary chip counts the list as it was before it.
    const unfolded = filtered;
    if (!noStartOnly) {
      // A jump to a folded occurrence opens its series in this same render: the list
      // spends the scroll target on the commit that carries it.
      reachedTemplateId =
        allTasks.find((t) => t.id === scrollTargetIdForCap)?.recurrenceTemplateId ?? null;
      const folded = collapseRecurring(
        filtered,
        reachedTemplateId ? new Set([...openRecurringIds, reachedTemplateId]) : openRecurringIds,
        (id) => id === linkedRowId || (rowFilter.stateById.get(id) ?? 'dim') !== 'dim',
      );
      filtered = folded.rows;
      recurringGroups = folded.groupByRowId;
      foldedIds = folded.hiddenIds;
    }
    if (shellV2 && !noStartOnly) {
      // Every row off the list, plus the rows being exempted now: those stay in the
      // set so the selectors keep returning them and the exemption holds while the
      // row stays selected, rather than flickering away on the next store write. A
      // row in a folded phase counts too: a task link unfolds the phase and selects
      // the row in one step, and the cap must already know to leave it.
      const shown = new Set(filtered.map((t) => t.id));
      const hidden = new Set(allTasks.filter((t) => !shown.has(t.id)).map((t) => t.id));
      for (const id of [selectedTaskIdForCap, scrollTargetIdForCap]) if (id) hidden.add(id);
      capHiddenIdsRef.current = hidden;
    } else {
      // Shell v1 has no cap: a folded series is all it can hide from a jump.
      capHiddenIdsRef.current = foldedIds;
    }
    return {
      visibleTasks: filtered,
      countedTasks: unfolded,
      summaryIds: sIds,
      childCountById: counts,
      hiddenByCap,
      recurringGroups,
      reachedTemplateId,
    };
  }, [
    openRecurringIds,
    shellV2,
    noStartOnly,
    showAllChildren,
    selectedTaskIdForCap,
    scrollTargetIdForCap,
    linkedRowId,
    allTasks,
    expandedIds,
    showCriticalOnly,
    showMilestonesOnly,
    reviewFilterActive,
    reviewTaskIds,
    rowFilter,
    onlyMatching,
  ]);

  useEffect(() => {
    setRecurringGroups(recurringGroups);
  }, [recurringGroups, setRecurringGroups]);
  // The scroll target is spent at once; the series it opened stays open.
  useEffect(() => {
    if (reachedTemplateId) openRecurring([reachedTemplateId]);
  }, [reachedTemplateId, openRecurring]);

  // Anything that takes rows out of the outline, as opposed to dimming them.
  const rowsAreHidden =
    showCriticalOnly || showMilestonesOnly || reviewFilterActive || hidingNonMatching;
  const showHiddenRows = useCallback(() => {
    setShowCriticalOnly(false);
    setShowMilestonesOnly(false);
    setOnlyMatching(false);
    setReviewFilter(false);
  }, [setReviewFilter]);

  /**
   * Sprint-window bands for the canvas (#2738, ADR-0803).
   *
   * Computed from `visibleTasks` — the SAME array handed to the engine — because
   * bands are addressed by row index. Deriving them from `allTasks` would put a
   * band over the wrong rows the moment a filter, a collapsed phase, or the
   * milestones-only view changes what the canvas is actually drawing.
   *
   * Memoized so the identity is stable between renders: the engine compares by
   * reference and would otherwise restart the fade on every unrelated re-render.
   */
  const sprintBands = useMemo(
    () => computeSprintBands(visibleTasks, sprints),
    [visibleTasks, sprints],
  );

  /**
   * The cadence rail's cells (#3012) — the named sprint windows on the time axis.
   *
   * Derived from `sprints` ALONE, not from `visibleTasks`, and that is the whole
   * point of the rail: a window exists whether or not any row is committed to
   * it, so an empty sprint — a planning fact the row bands structurally cannot
   * show — appears here. It also means filtering the outline cannot silently
   * rewrite the cadence.
   *
   * Memoized for the same reason the bands are: the engine compares by
   * reference.
   */
  const cadenceSegments = useMemo(() => computeCadenceSegments(sprints), [sprints]);

  /**
   * The rail cells with no band under them (#3060) — the text channel for the
   * one fact the rail adds over the bands.
   *
   * Derived from `sprintBands`, NOT from `sprints` alone, so "empty" means empty
   * on this screen: a sprint whose only rows a filter or a collapsed phase has
   * hidden is announced as empty, which is what the rail beside it is showing.
   */
  const emptySprints = useMemo(
    () => emptySprintWindows(sprints, sprintBands),
    [sprints, sprintBands],
  );

  /**
   * Install the rail's height into the row model (#3012).
   *
   * Two conditions, both required: there has to be a drawable window, and the
   * "Sprint windows" display option has to be on. It is the SAME toggle the row
   * bands use — the rail and the bands are two readings of one fact, and a
   * second control for one fact is how two controls drift apart.
   *
   * When either is false the rail's height is 0 and the chart's geometry is
   * byte-identical to a waterfall project's, which is what lets this ship
   * without a visual diff on every non-agile plan.
   */
  useCadenceRail(cadenceSegments.length > 0 && chartPrefs.sprintBandsVisible !== false);
  // The Today / P80 / Target marker lane under the timescale tiers (#4068).
  useMarkerLane(true);

  // Wrap toggle to announce the new state to the polite aria-live region.
  // Written via DOM ref (rule 30) — avoids a state-driven re-render on every toggle.
  const toggleExpand = useCallback(
    (id: string) => {
      const wasExpanded = expandedIds.has(id);
      toggleExpandRaw(id);
      const meta = childCountById.get(id);
      if (meta && ariaLiveRef.current) {
        ariaLiveRef.current.textContent = formatToggleAnnouncement(
          wasExpanded,
          meta.name,
          meta.count,
        );
      }
    },
    [expandedIds, toggleExpandRaw, childCountById],
  );

  useEffect(() => {
    setHiddenByCap(hiddenByCap);
  }, [hiddenByCap, setHiddenByCap]);

  // Shell v2 opens on today's phase, once; the rest are one caret away (#5106). The demo
  // takes the same opening: today's phase IS the live work its done-phase collapse below
  // was approximating.
  useOpeningFolds(shellV2, projectId, allTasks);

  // Auto-expand root-level summary nodes on first load (shell v1).
  //
  // In the demo a phase whose work is FINISHED opens collapsed (#4050 A6b).
  // Atlas's Migration Tooling opens with Assess and Build both at 100% — nine
  // completed rows above the fold, all of them dark and none of them the thing
  // the visitor came to look at. A done phase is a summary line; an open one is
  // nine rows of history pushing the live work off screen. Everything still in
  // flight stays expanded, so nothing is hidden that anyone would act on, and a
  // normal install is untouched: the whole tree expands there exactly as before.
  useEffect(() => {
    if (shellV2 || allTasks.length === 0) return;
    const tree = buildWbsTree(allTasks);
    const rootSummaryIds = tree.filter((n) => n.task.isSummary).map((n) => n.task.id);
    if (rootSummaryIds.length === 0) return;
    const allIds = collectAllIds(tree);
    if (!isDemoReadOnly) {
      expandAll(allIds);
      return;
    }
    const doneSummaryIds = new Set(
      allTasks.filter((t) => t.isSummary && (t.progress ?? 0) >= 100).map((t) => t.id),
    );
    expandAll(allIds.filter((id) => !doneSummaryIds.has(id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTasks.length, isDemoReadOnly]);

  // Open the phases above a deep-linked row. Must stay below the effect above and share
  // its deps: that one replaces the whole expanded set, so each time it runs the linked
  // row's phases have to be opened again. Never on a plain collapse, which is the user's.
  useEffect(() => {
    if (hashTaskId === null) return;
    const ancestors = ancestorIdsOf(allTasks, [hashTaskId]);
    if (ancestors.length > 0) expand(ancestors);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hashTaskId, allTasks.length, isDemoReadOnly]);

  const unscheduledTasks = useUnscheduledTasks(allTasks);
  const { data: unscheduled } = useUnscheduled(projectId);

  // "N planned" phase badges (#1798). Attribute the sprint-assigned backlog
  // subset of the unscheduled set to its ancestor phase rows, then resolve
  // sprint ids to display names ordered to match the gutter's group ordering
  // (earliest-starting sprint first, so the badge's click target is the topmost
  // group). A phase with no such work is absent from the map → no badge.
  const plannedByPhase = useMemo(() => {
    const planned = unscheduledTasks.filter((t) => t.sprintId);
    const raw = computePlannedByPhase(planned, allTasks);
    const startOf = (id: string) => sprints.find((s) => s.id === id)?.start_date ?? '￿';
    const nameOf = (id: string) => sprintsById.get(id)?.name ?? 'Sprint';
    const out = new Map<string, PhasePlannedBadge>();
    for (const [phaseId, info] of raw) {
      const ordered = [...info.sprintIds].sort((a, b) => startOf(a).localeCompare(startOf(b)));
      out.set(phaseId, {
        count: info.count,
        primarySprintId: ordered[0] ?? null,
        sprintNames: ordered.map(nameOf),
      });
    }
    return out;
  }, [unscheduledTasks, allTasks, sprints, sprintsById]);

  const zoomLevel = useScheduleStore((s) => s.zoomLevel);
  const selectedTaskId = useScheduleStore((s) => s.selectedTaskId);
  const setSelectedTaskId = useScheduleStore((s) => s.setSelectedTaskId);
  const scrollToTask = useScheduleStore((s) => s.scrollToTask);
  const viewMode = useScheduleStore((s) => s.viewMode);
  const switchViewMode = useScheduleStore((s) => s.switchViewMode);
  // The changeset's grouping key (ADR-1477 §3): Grid and Timeline are separate
  // surfaces, so switching between them closes the open group.
  useEffect(() => {
    setChangesetSurface(viewMode === 'timeline' ? 'gantt' : 'grid', viewMode);
  }, [viewMode]);

  // Adjacency + per-task dep-chip data — only depends on `allLinks`, so the
  // identity stays stable across hover transitions. This matters for
  // TaskListRow's React.memo: the `depChips` prop must not get a fresh
  // object identity on every hover change or every row re-renders.
  const { chipsById, succs, preds } = useMemo(() => {
    const c = new Map<string, TaskDepChips>();
    const s = new Map<string, string[]>();
    const p = new Map<string, string[]>();
    // One pass over the whole link graph, not one per row: the Links cell
    // (#3023) renders on every row of a virtualised list, so anything it needs
    // has to be indexed by task id here rather than derived per render.
    for (const link of allLinks) {
      const srcChip = c.get(link.sourceId) ?? {
        preds: [],
        succs: [],
        predsCritical: false,
        succsCritical: false,
      };
      srcChip.succs.push({ type: link.type, lag: link.lag });
      if (link.isCritical) srcChip.succsCritical = true;
      c.set(link.sourceId, srcChip);

      const tgtChip = c.get(link.targetId) ?? {
        preds: [],
        succs: [],
        predsCritical: false,
        succsCritical: false,
      };
      tgtChip.preds.push({ type: link.type, lag: link.lag });
      if (link.isCritical) tgtChip.predsCritical = true;
      c.set(link.targetId, tgtChip);

      (s.get(link.sourceId) ?? s.set(link.sourceId, []).get(link.sourceId)!).push(link.targetId);
      (p.get(link.targetId) ?? p.set(link.targetId, []).get(link.targetId)!).push(link.sourceId);
    }
    return { chipsById: c, succs: s, preds: p };
  }, [allLinks]);

  // Focus chain — hover wins over selection-driven focus mode (ADR-0066 Q7).
  // Only depends on the chain-driving inputs, so when the user is just
  // sweeping the cursor across rows the depChipsById identity above stays
  // stable (no row re-render on chip prop).
  const focusChainIds = useMemo<Set<string> | undefined>(() => {
    if (hoverChain.hoveredId) return hoverChain.chain as Set<string>;
    // An unknown graph would make a chain of one and dim every other row (#3382).
    if (!linksReady || !focusModeEnabled || !selectedTaskId) return undefined;
    const chain = new Set<string>([selectedTaskId]);
    const queue = [selectedTaskId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const next of succs.get(id) ?? []) {
        if (!chain.has(next)) {
          chain.add(next);
          queue.push(next);
        }
      }
      for (const prev of preds.get(id) ?? []) {
        if (!chain.has(prev)) {
          chain.add(prev);
          queue.push(prev);
        }
      }
    }
    return chain;
  }, [linksReady, focusModeEnabled, selectedTaskId, hoverChain, succs, preds]);
  const depChipsById = chipsById;

  const [showAddForm, setShowAddForm] = useState(false);
  const [showAddMilestone, setShowAddMilestone] = useState(false);

  // Mobile breakpoint detection for the unified task form modal — matches the
  // pattern in BoardView's useBoardDensity (matchMedia at < md / 768px).
  const [isMobile, setIsMobile] = useState<boolean>(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches,
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // Mobile Schedule layout (#1670): below md the desktop split-pane Gantt is
  // unusable — the ~220px task-list table crowds the canvas off the right edge.
  // Force full-width Timeline mode on phones (task names render inline on the
  // bars) so the canvas owns the whole width. This is a render-time layout
  // override only; it deliberately does not mutate the stored `viewMode`, so a
  // rotate back to desktop restores the user's Grid/Timeline preference. A
  // dedicated mobile-first surface is tracked in #1671.
  const effectiveViewMode = resolveEffectiveViewMode(isMobile, viewMode);

  // On-bar task-name placement is independent per view (#2107): resolve the
  // active view's choice here, then hand a single scalar to the engine and the
  // Display menu. (`effectiveViewMode`, not the stored `viewMode`, so mobile's
  // forced-Timeline layout paints and edits Timeline's placement.)
  const activeNamePlacement = chartPrefs.taskNamePlacementByView[effectiveViewMode];
  const hiddenChartCount = hiddenChartCountForView(chartPrefs, sprintBands.length > 0, hasBaseline);

  // Engine chart options (name placement + progress pills). Dependency-line
  // visibility is handled by the `links` filter above, not here. The canvas no
  // longer draws a name column of its own (#2960) — the outline renders on both
  // surfaces, so the name is always two cells to the left of the track.
  const { data: projectDetail } = useProject(projectIdUndef);

  // Delivery-mode gutters and chips (#2737). Computed over `allTasks`, not the
  // visible slice: a phase's mode is the union of its descendants' modes, so a
  // collapsed subtree still has to be walked or the parent would read as the
  // mode of whatever happens to be expanded.
  const { defaultMode, rowModes, legendModes } = useScheduleModes(allTasks, projectDetail);

  // Shell v2 Schedule (#4796): a different toolbar, a persistent legend and no
  // docked forecast strip. Off, v1's Schedule is untouched.
  const [legendV2Placement, setLegendV2Placement] = useState<'bar' | 'timeline-header'>('bar');
  const [engine, setEngine] = useState<GanttEngine | null>(null);
  // Reads `visibleTasks`, the rows the engine gets: a folded or filtered row draws nothing.
  const {
    drawable: baselineBarsDrawn,
    label: baselineLabel,
    note: baselineNote,
    entry: baselineEntry,
    slipShown: baselineSlipShown,
    moves: baselineMoves,
  } = useBaselineMarks({
    enabled: shellV2,
    engine,
    projectId: projectIdUndef,
    baselineId: drawnBaselineId,
    baselineLabel: baselineName,
    dates: activeBaselineDates,
    tasks: visibleTasks,
    threshold: chartPrefs.baselineMoveThreshold,
    showAll: chartPrefs.allBaselineBars,
  });
  const chartOptions = useMemo(
    () => ({
      taskNamePlacement: activeNamePlacement,
      showProgressPills: chartPrefs.progressPillsVisible,
      showSprintBands: chartPrefs.sprintBandsVisible,
      showBaselineBars: baselineBarsDrawn,
      criticalAtRest: shellV2
        ? { nearCriticalDays: projectDetail?.effective_near_critical_threshold_days ?? null }
        : null,
      density: shellV2 ? { showAll: chartPrefs.showAllAtAnyDensity } : null,
    }),
    [
      shellV2,
      chartPrefs.showAllAtAnyDensity,
      projectDetail?.effective_near_critical_threshold_days,
      activeNamePlacement,
      chartPrefs.progressPillsVisible,
      chartPrefs.sprintBandsVisible,
      baselineBarsDrawn,
    ],
  );

  // Tracks tasks created but not yet scheduled (null dates filtered from Gantt).
  // Entries are removed when the task appears in the scheduled tasks list.
  const [pendingTaskIds, setPendingTaskIds] = useState<Map<string, string>>(new Map());

  // Remove pending entries once the scheduler assigns them dates
  useEffect(() => {
    if (!rawTasks || pendingTaskIds.size === 0) return;
    const taskIds = new Set(rawTasks.map((t) => t.id));
    setPendingTaskIds((prev) => {
      const next = new Map(prev);
      for (const id of prev.keys()) {
        if (taskIds.has(id)) next.delete(id);
      }
      return next;
    });
  }, [rawTasks, pendingTaskIds.size]);

  const taskListScrollRef = useRef<HTMLDivElement>(null);

  // #2997: the pointer class changed the row pitch. React has already
  // re-rendered the outline, the overlay and the scroll spacer from the same
  // value — the canvas has not, because it paints from an imperative rAF loop
  // that only re-arms when a mutator marks it dirty, and its hit index bakes
  // each row's `rowTop` at build time. Until this fires, a tap resolves against
  // the OLD pitch while the DOM shows the new one, which opens the wrong task
  // and looks like nothing is wrong.
  useEffect(() => {
    engine?.rowMetricsChanged();
  }, [engine, rowHeight]);

  // Push the hover chain to the canvas whenever it changes — drives dep-arrow
  // recoloring (blue/green) and out-of-chain bar dimming (#475).
  useEffect(() => {
    if (!engine) return;
    if (hoverChain.hoveredId) {
      engine.setHoverChain({
        hoveredId: hoverChain.hoveredId,
        predecessors: hoverChain.predecessors,
        successors: hoverChain.successors,
      });
    } else {
      engine.setHoverChain(null);
    }
  }, [engine, hoverChain]);

  // Canvas-side hover (#475): the engine fires `task-hover` when the pointer
  // moves across a bar / milestone / summary endcap on the timeline. Wire it
  // into the same state used by the task-list rows so both surfaces drive
  // the chain identically.
  useEffect(() => {
    if (!engine) return;
    const off = engine.on('task-hover', ({ taskId }) => onHover(taskId));
    return off;
  }, [engine, onHover]);

  // Canvas-side tap (#481). Unpinning also drops the selection ring the tap drew.
  useEffect(() => {
    if (!engine) return;
    return engine.on('task-tap', ({ taskId }) => {
      if (tap(taskId) === null) engine.selectTask(null);
    });
  }, [engine, tap]);

  // Canvas double-click opens the task detail drawer. The bar cursor is `grab`
  // (rule 84), so the timeline reads as drag-only; double-click is the
  // affordance for "show me the details" (single-click stays selection-only,
  // drawing the ring + dependency chain). The engine emits a typed `task-open`
  // on dblclick over any bar/milestone/summary; route it into the same
  // `selectedTaskId` store the drawer renders from, and select the bar so its
  // ring is visible behind the open drawer.
  useEffect(() => {
    if (!engine) return;
    const off = engine.on('task-open', ({ id }) => {
      setSelectedTaskId(id);
      engine.selectTask(id);
    });
    return off;
  }, [engine, setSelectedTaskId]);

  // Dependency picker state (#477) — opened from TaskListRow.onAddDependencyRequest.
  const [depPickerState, setDepPickerState] = useState<{
    task: Task;
    /** Seeded by the Links cell's own predecessor/successor chips; the row menu
     *  passes nothing and the dialog defaults to successor (#3113). */
    direction?: DependencyDirection;
  } | null>(null);

  const handleAddDependencyRequest = useCallback(
    (taskId: string, direction?: DependencyDirection) => {
      // The picker excludes existing links and cycles, which it cannot know yet.
      if (linksState !== 'ready') {
        useScheduleStore.getState().setScheduleActionToast({ message: linksRefusal(linksState) });
        return;
      }
      const task = allTasks.find((t) => t.id === taskId);
      if (task) setDepPickerState({ task, direction });
    },
    [allTasks, linksState],
  );

  // Existing dependencies for the open task — pass to the picker to exclude
  // tasks already linked in that direction.
  const depPickerExcludedIds = useMemo(() => {
    const empty = { predecessor: new Set<string>(), successor: new Set<string>() };
    if (!depPickerState) return empty;
    // BOTH directions, because the picker can now flip between them without
    // closing (#3113). Computing only the one it opened in would leave the other
    // set stale the moment the user switches — offering a task already linked,
    // or hiding one that is not.
    const ids = new Set<string>();
    const succIds = new Set<string>();
    for (const link of allLinks) {
      if (link.targetId === depPickerState.task.id) ids.add(link.sourceId);
      if (link.sourceId === depPickerState.task.id) succIds.add(link.targetId);
    }
    // Structural ineligibility (#2958): the row itself, its own subtree, and
    // anything that would close a loop — INCLUDING through the implicit edges a
    // gate and a phase carry, which have no dependency row to walk. Previously
    // the picker offered these and the server's cycle-detection 400 was the
    // first the user heard of it, with no way to tell which options were real.
    for (const id of ineligiblePredecessorIds(
      depPickerState.task,
      allTasks,
      allLinks.map((l) => ({ sourceId: l.sourceId, targetId: l.targetId })),
    )) {
      ids.add(id);
    }
    return { predecessor: ids, successor: succIds };
  }, [depPickerState, allLinks, allTasks]);
  // Reactive scales — updated via scales-change so totalCanvasWidth stays in sync
  // when setTasks rebuilds the scale after a project switch or task edit (issue #96).
  const [scheduleScales, setScheduleScales] = useState<GanttScaleData | null>(null);
  // Fetched HERE, ahead of `useColumnWidths` and of the two preview hooks far
  // below, because three things need it and the earliest wins: the float
  // columns' default visibility is methodology-dependent (#3344) and a hook
  // argument cannot be read from below its own call; the preview hooks need the
  // project's data date; and the project-start floor prompt (#868) needs
  // `start_date`. Passing `undefined` while the query is in flight is safe —
  // `useColumnWidths` derives visibility every render instead of latching it.
  // `projectDetail` (useProject) is declared above `chartOptions`, which reads
  // its near-critical threshold for the shell v2 at-rest frames (#4796).
  // The calendar every client-side working-day step and count on this page uses
  // (#4170): the composed calendar the server schedules with, or — from a server
  // that predates `scheduling_calendar` — the base weekday mask alone. One value
  // fed to the drag/keyboard preview, the resize count and the resize commit, so
  // none of them can pick a different calendar from the others. Memoized: the
  // worker and the predicate cache key on its identity.
  const effectiveMask = projectDetail?.effective_calendar?.working_days ?? null;
  const schedulingCalendar = projectDetail?.scheduling_calendar;
  const previewCalendar = useMemo(
    () =>
      schedulingCalendar ??
      (effectiveMask != null ? { working_days: effectiveMask, exceptions: [] } : null),
    [schedulingCalendar, effectiveMask],
  );
  // Ref to the split-pane container for MilestoneDeltaTooltip positioning (rule 31)
  const timelineContainerRef = useRef<HTMLDivElement>(null);
  // The same node tracked as state (web rule 279): the overlay layer positions the
  // milestone-delta tooltip from its rect, and a RefObject read in render is null
  // on the first commit and never prompts a re-render when the node mounts.
  const { el: timelineEl, setEl: setTimelineEl } = useElementRef<HTMLDivElement>();
  const setTimelineContainer = useCallback(
    (node: HTMLDivElement | null) => {
      timelineContainerRef.current = node;
      setTimelineEl(node);
    },
    [setTimelineEl],
  );

  // Shell v2 opens the grid at 40% of the split pane (#4503), dropping default
  // columns when that cannot hold a readable name (#5368). All derived: nothing
  // is stored, so a window resize refits and only the reader's own acts persist.
  const splitPaneWidth = useElementWidth(timelineEl);
  const planAuthorable = canAuthorPlan(projectDetail?.can_author);
  const gridReserve = resolveOutlineLeftReserve(
    coarsePointer,
    planAuthorable,
    DEFAULT_COL_WIDTHS.wbs,
  );
  const autoHiddenColumns = useMemo(
    () => v2HiddenColumns(splitPaneWidth, gridReserve, effectiveViewMode),
    [splitPaneWidth, gridReserve, effectiveViewMode],
  );
  const {
    widths: storedWidths,
    visible,
    setWidth: setSharedWidth,
    toggleColumn,
    totalWidth,
    hasCustomWidths,
    explicitVisible,
  } = useColumnWidths(projectDetail?.effective_methodology, {
    shellV2,
    autoHidden: shellV2 ? autoHiddenColumns : undefined,
  });
  // The divider is this project's own (#4503). A width dragged before it was, or with
  // nobody signed in to keep it for, is the shared one and still applies as the default.
  const {
    isReady: layoutReady,
    taskWidth: projectTaskWidth,
    setTaskWidth: setProjectTaskWidth,
    readPxPerDay,
    writePxPerDay,
  } = useScheduleProjectLayout(projectId);
  const linkedPx = useScheduleViewUrl({
    projectId,
    enabled: shellV2,
    hasScale: scheduleScales !== null,
    readPxPerDay,
  });
  const setWidth = useCallback<ColWidthsHook['setWidth']>(
    (col, width) => {
      if (col === 'task' && setProjectTaskWidth(Math.max(width, MIN_TASK_WIDTH))) return;
      setSharedWidth(col, width);
    },
    [setProjectTaskWidth, setSharedWidth],
  );
  // The row's lane for its insert `+` when the WBS column is hidden (#5660).
  const gridInsertReserve = resolveOutlineInsertReserve(
    coarsePointer,
    planAuthorable,
    shownWbsWidth(visible, storedWidths),
  );
  // The Task column takes what the 40% leaves. A divider dragged on this project
  // wins, as does a shared Task width from before the divider was per project.
  const widths = useMemo(() => {
    const own = projectTaskWidth === null ? {} : { task: projectTaskWidth };
    const sharedTask = hasCustomWidths && storedWidths.task !== DEFAULT_TASK_WIDTH;
    if (!shellV2 || sharedTask) return { ...storedWidths, ...own };
    const taskWidth = v2TaskWidth(
      splitPaneWidth,
      gridReserve,
      explicitVisible,
      effectiveViewMode,
      gridInsertReserve,
    );
    return { ...storedWidths, task: taskWidth, ...own };
  }, [
    shellV2,
    hasCustomWidths,
    storedWidths,
    projectTaskWidth,
    splitPaneWidth,
    gridReserve,
    gridInsertReserve,
    explicitVisible,
    effectiveViewMode,
  ]);

  /**
   * The active surface's column profile (#2960).
   *
   * Grid and Timeline are two surfaces over ONE row model: the same
   * `TaskListPanel`, fed the same `visibleTasks` and the same `expandedIds`.
   * What differs is only which columns the outline draws — Timeline swaps
   * Dur / Start / Finish / % / Owner for the bar track and keeps WBS + Task.
   * Narrowing the user's persisted visibility here (rather than branching the
   * render) is what makes "the timeline renders the same rows" true by
   * construction rather than by convention: there is one `TaskListPanel`, and a
   * surface cannot re-derive rows it is never asked to derive.
   */
  const surfaceVisible = useMemo(
    () => surfaceColumnVisibility(effectiveViewMode, visible),
    [effectiveViewMode, visible],
  );
  const surfaceWidth = useMemo(
    () => surfaceOutlineWidth(effectiveViewMode, widths, visible),
    [effectiveViewMode, widths, visible],
  );
  // "Blank = X" explains the Mode column's empty cells, so it goes when the column does.
  const columnLegendModes = useMemo(
    () => legendModes && { ...legendModes, blankShown: surfaceVisible.mode },
    [legendModes, surfaceVisible.mode],
  );

  // Scrollable container that the canvases sit inside
  const canvasScrollRef = useRef<HTMLDivElement>(null);
  const { foldAll, foldDisabled, setAllFolds } = useFoldAll({
    allTasks,
    visibleTasks,
    summaryIds,
    hiddenByCap,
    recurringGroups,
    rowsReady,
    shellV2,
    noStartOnly,
    rowHeight,
    listRef: taskListScrollRef,
    canvasRef: canvasScrollRef,
    liveRef: ariaLiveRef,
  });

  // Ref set true while keyboard reschedule mode is active — read by useDragCpm
  // to prevent its Escape handler from double-cancelling (issue #34)
  const keyboardModeRef = useRef<boolean>(false);

  // Task shown in the date input popover (null = popover closed)
  const [datePopoverTask, setDatePopoverTask] = useState<Task | null>(null);

  // CPM finish for Monte Carlo delta. The server owns this value and returns it
  // on the MC latest payload (#987 — `cpm_finish` is the deterministic project
  // finish, max early-finish of committed tasks). Prefer it so the panel/row
  // deltas line up exactly with the server-computed `delta_vs_cpm`. Fall back to
  // the client max(task.finish) only when no MC result is available yet, so the
  // schedule still shows a finish before the first simulation run.
  const cpmFinish = useMemo<string | null>(() => {
    if (mcResult?.cpmFinish) return mcResult.cpmFinish;
    const finishes = allTasks.filter((t) => !t.isMilestone && t.finish).map((t) => t.finish);
    if (finishes.length === 0) return null;
    // Seeded with the first element (guaranteed present by the guard above) so
    // the max-fold never runs against an empty array.
    return finishes.reduce((a, b) => (a > b ? a : b), finishes[0]);
  }, [mcResult?.cpmFinish, allTasks]);

  // Sync vertical scroll between task list and canvas container
  const isSyncingRef = useRef(false);
  // The canvas offset the task list was last put in step with. A sideways scroll fires
  // the same event with `scrollTop` unchanged: the opening move to today does, in the
  // frame where a deep link has just scrolled the list, and copying the canvas's old
  // offset then would send the list back to the top. The canvas follows the list
  // instead: it may not have been tall enough to when the list first moved.
  const syncedCanvasTopRef = useRef(0);

  const handleCanvasScroll = useCallback(() => {
    if (isSyncingRef.current) return;
    const canvasContainer = canvasScrollRef.current;
    const taskList = taskListScrollRef.current;
    if (!canvasContainer || !taskList) return;
    if (canvasContainer.scrollTop === syncedCanvasTopRef.current) {
      canvasContainer.scrollTop = taskList.scrollTop;
      return;
    }
    syncedCanvasTopRef.current = canvasContainer.scrollTop;
    isSyncingRef.current = true;
    taskList.scrollTop = canvasContainer.scrollTop;
    isSyncingRef.current = false;
  }, []);

  // The canvas engine mounts only on the desktop branch (below `md` the
  // dedicated MobileSchedule surface renders instead, #1671/ADR-0348), so the
  // former #1787 mobile fitToProject special case is gone with the mobile canvas.
  //
  // Initial viewport framing (today at 25% from left, rule 81) is NOT done here.
  // onEngineReady fires at engine-construction time — before the React-driven
  // scroll spacer (`totalCanvasWidth`, from `scheduleScales`) has grown to its
  // full width — so `scrollWidth ≈ clientWidth`, `maxScroll` is ~0, and the
  // browser clamped the assignment to 0: the schedule opened at the project
  // start with all current/upcoming work scrolled off the right edge (#2004).
  // The framing now runs in a dedicated once-per-project effect below, gated on
  // `scheduleScales` (i.e. the spacer at full width).
  const handleEngineReady = useCallback((eng: GanttEngine) => {
    setEngine(eng);
  }, []);

  // Re-arm the one-shot initial framing whenever the project changes, so
  // switching projects re-frames on today rather than inheriting the prior
  // project's scroll (or a stale "already framed" flag).
  const didInitialFrameRef = useRef(false);
  // The opening zoom is applied once per project, ahead of the framing that measures
  // against it. Zoom changes are the reader's own from then on, and are remembered.
  const didSeedZoomRef = useRef(false);
  const isOpeningZoomRef = useRef(false);
  useEffect(() => {
    didInitialFrameRef.current = false;
    didSeedZoomRef.current = false;
    useScheduleV2OpeningStore.getState().reset();
    useRecurringRowsStore.getState().reset();
  }, [projectId]);
  useEffect(
    () =>
      useScheduleStore.subscribe((s, prev) => {
        if (s.pxPerDay === prev.pxPerDay) return;
        if (didSeedZoomRef.current && !isOpeningZoomRef.current) writePxPerDay(s.pxPerDay);
      }),
    [writePxPerDay],
  );

  // Apply the rule-81 "today at 25% from left" framing exactly once, after the
  // scale is built AND the scroll spacer has reached its full width. Keying on
  // `scheduleScales` guarantees the container is scrollable before we assign
  // `scrollLeft` (otherwise the browser clamps it to 0 — the #2004 race). The
  // ref makes it one-shot per project, so later `scales-change` emits (zoom,
  // pan) never yank the user back to today.
  useEffect(() => {
    if (didInitialFrameRef.current) return;
    if (!engine || !scheduleScales || !layoutReady) return;
    const container = canvasScrollRef.current;
    if (!container) return;

    // The engine reports a zoom synchronously, so this brackets exactly the changes the
    // opening makes; without it the default view would be stored as the reader's choice.
    const zoomForOpening = (apply: () => void) => {
      isOpeningZoomRef.current = true;
      try {
        apply();
      } finally {
        isOpeningZoomRef.current = false;
      }
    };
    // A link's zoom outranks the stored one, and is not saved over it (#3886).
    const rememberedPx = linkedPx ?? readPxPerDay();
    if (!didSeedZoomRef.current) {
      didSeedZoomRef.current = true;
      const before = engine.pxPerDay;
      // The zoom lives in a store that outlives the project. With nothing remembered
      // here, v1 starts from its default rather than from the last project's zoom (v2
      // sets its own window below).
      const seedPx = rememberedPx ?? (shellV2 || !before ? null : ZOOM_CONFIGS.week.pxPerDay);
      if (seedPx !== null) zoomForOpening(() => engine.setPxPerDay(seedPx));
      // The scale changed: this effect runs again with it.
      if (engine.pxPerDay !== before) return;
    }

    // Two readiness gates, both of which must leave the effect ARMED rather than
    // decide on incomplete input — deciding early and disarming would frame the
    // wrong way permanently, and deciding early without disarming is the race
    // that let a late fitToProject() yank a viewport the user had already zoomed.
    //
    // 1. Not scrollable yet: the scroll spacer has not reached full width (#2004),
    //    so maxScroll reads 0 and every offset would clamp to it.
    const maxScroll = container.scrollWidth - container.clientWidth;
    if (maxScroll <= 0) return;
    // 2. No tasks yet: coverage is a statement about the rows the user will see,
    //    which cannot be judged against an empty grid.
    if (visibleTasks.length === 0) return;

    const todayIso = new Date().toISOString().slice(0, 10);
    // Shell v2 (#5106): open on a 12-week window that starts 16 days before today,
    // so today sits in the left fifth. Independent of where the work is — the Fit
    // fallback below is v1's answer to an empty opening canvas.
    if (shellV2) {
      didInitialFrameRef.current = true;
      const w = openingWindow(todayIso, container.clientWidth);
      if (rememberedPx === null) zoomForOpening(() => engine.setPxPerDay(w.pxPerDay));
      const centerIso =
        rememberedPx === null
          ? w.centerIso
          : openingCenterAt(todayIso, container.clientWidth, rememberedPx);
      // A deep link scrolls to its own task's dates; centering on today would undo it.
      const linked = allTasks.find((t) => t.id === hashTaskId);
      if (linked?.plannedStart ?? linked?.finish) return;
      // The spacer grows on the scales-change re-render; scroll after it lands or
      // the browser clamps the assignment (#2004).
      requestAnimationFrame(() => requestAnimationFrame(() => engine.scrollToDate(centerIso)));
      return;
    }
    const todayX = dateToLeft(todayIso, scheduleScales);

    // The rows that will actually be on screen at scrollTop = 0 — the ones whose
    // emptiness the user reads as "the schedule is broken" (#2423).
    const rowsInView = Math.max(
      1,
      Math.ceil((container.clientHeight - CHART_HEADER_HEIGHT) / rowHeight),
    );
    const bars: (RowBar | null)[] = visibleTasks.slice(0, rowsInView).map((t) => {
      if (!t.start || !t.finish) return null;
      return { x0: dateToLeft(t.start, scheduleScales), x1: dateToLeft(t.finish, scheduleScales) };
    });

    // #4050 A4 — the demo always opens on Fit. `computeInitialFraming` is right
    // for a working session: it frames today at 25% and only falls back to Fit
    // when that would open on empty canvas. But its input is "what does this
    // planner want to see next", and a first-time visitor's answer is different
    // — they have no next, they want the shape of the plan. On the Atlas seed
    // the today-framing lands mid-Migrate at 25% zoom, which is a sliver of a
    // multi-year span. Fit resolves to the coarsest unit that still gives each
    // unit room, which is the readable view A5's label ladder was built for.
    const framing =
      isDemoReadOnly && rememberedPx === null
        ? ({ kind: 'fit' } as const)
        : computeInitialFraming(todayX, container.clientWidth, maxScroll, bars);

    // Past the gates every outcome is a real decision, so disarm before acting on
    // it: a later `visibleTasks` change must not re-frame and steal a viewport the
    // user has since zoomed or panned.
    didInitialFrameRef.current = true;

    // 'none' → today is entirely off the chart (a finished project); leave the
    // default project-start view.
    if (framing.kind === 'none') return;
    if (framing.kind === 'fit') {
      // Framing on today would have opened on mostly-empty canvas, so show the
      // project instead. fitToProject drives the engine's own scale, so the
      // container's scrollLeft is not ours to set here. A remembered zoom outranks it:
      // that opens on the project start, where the work behind today is.
      if (rememberedPx === null) zoomForOpening(() => engine.fitToProject());
    } else {
      container.scrollLeft = framing.scrollLeft;
    }
  }, [
    engine,
    scheduleScales,
    visibleTasks,
    allTasks,
    hashTaskId,
    rowHeight,
    isDemoReadOnly,
    linkedPx,
    shellV2,
    layoutReady,
    readPxPerDay,
  ]);

  // ADR-0132's data date (#2813): the floor the server applies to every
  // not-yet-finished task on the next CPM run. Read from the server's resolved
  // `data_date` (#5212) rather than computed here, so the preview's `?? today`
  // is the project's local today, not the browser's UTC one.
  const statusDate = previewDataDate(projectDetail);
  // The server applies no incoming cross-project link to a project that is itself
  // a draft, so neither preview path anchors on one.
  const previewExternalLinks = projectDetail?.lifecycle === 'draft' ? undefined : externalLinks;

  // Drag CPM preview — wires engine events + Web Worker (issue #19). Uses the
  // full dependency graph (`allLinks`), NOT the paint-filtered `links`: the live
  // CPM ripple is a function of the real schedule, so hiding dependency lines or
  // applying CP-only (both presentation) must not blank the cascade preview (#2097).
  useDragCpm({
    engine,
    tasks: allTasks,
    links: allLinks,
    linksUnknown: !linksReady,
    externalLinks: previewExternalLinks,
    ariaLiveRef,
    keyboardModeRef,
    statusDate,
    // #5045: gates the completed-no-actuals data-date cap, as on the server.
    projectStart: projectDetail?.start_date ?? null,
    // #4237: the resize preview's pixel→duration conversion needs the
    // project's real weekday mask — same field `useScheduleCommit` already
    // reads for the resize-commit path's working-day count (#2561/#1987).
    workingDaysMask: previewCalendar?.working_days ?? null,
    // #4170: the composed calendar the server schedules with, so the cascade
    // steps through holidays and a custom week instead of a fixed Mon–Fri.
    calendar: previewCalendar,
  });

  // Keyboard rescheduling — Enter/Arrow/d/Escape (issue #34)
  const handleOpenDatePopover = useCallback(
    (taskId: string) => {
      const task = allTasks.find((t) => t.id === taskId) ?? null;
      setDatePopoverTask(task);
    },
    [allTasks],
  );

  // Pull-to-commit gate (ADR-0067 / #492). Drag-end and resize-end no longer
  // fire the PATCH directly: the bar visually moves via engine.updateTask, and
  // the popover holds the change until Confirm. Cancel/Esc/click-outside revert.
  // `projectStartDate` feeds the floor prompt; `effectiveFloorDate` is the first
  // working day >= start_date (#884), falling back to the literal start when the
  // detail field is absent (older payloads / list cache).
  const { projectStartDate, effectiveFloorDate } = resolveProjectFloor(projectDetail);
  // Server-resolved preset (web-rule 196) — AGILE hides this view's nav entry
  // (methodologyTabs.ts), but the route stays reachable by direct URL on purpose
  // (issue #2619). Drives the explanatory empty state below.
  const effectiveMethodology = projectDetail?.effective_methodology ?? 'HYBRID';

  // Publish the project's weekday mask to the reconciliation store so the two
  // leaf date cells can reach it without a prop chain through TaskListRow. It is
  // the only cause the client can actually prove (ADR-0784 §D5).
  // The composed mask (base AND layers, #4170) — the week CPM actually uses —
  // when the server sends it; the base mask from an older server otherwise.
  const reconcileMask = previewCalendar?.working_days ?? MON_FRI_MASK;
  useEffect(() => {
    setWorkingDaysMask(reconcileMask);
  }, [reconcileMask, setWorkingDaysMask]);

  const scheduleCommit = useScheduleCommit({
    engine,
    projectId,
    projectStartDate,
    effectiveFloorDate,
    // #2561: the resize popover's working-day count and its no-op guard need the
    // project's real weekday mask (ADR-0441 / #1987), not a Mon–Fri constant.
    workingDaysMask: previewCalendar?.working_days ?? null,
    // #4170: the resize label and no-op guard count on the composed calendar,
    // the same rule the server uses to turn `planned_finish` into `duration`.
    calendar: previewCalendar,
    visibleTasks,
    allTasks,
    sprints,
    canvasContainerRef: canvasScrollRef,
    ariaAssertiveRef,
  });

  const dragPhase = useDragStore((s) => s.phase);
  const scheduleError = useScheduleStore((s) => s.scheduleError);

  const handleDatePopoverClose = useCallback(() => {
    setDatePopoverTask(null);
  }, []);

  // Subscribe to scales-change so totalCanvasWidth stays current when tasks update (issue #96)
  useEffect(() => {
    if (!engine) return;
    setScheduleScales(engine.scales);
    return engine.on('scales-change', ({ scales }) => setScheduleScales(scales));
  }, [engine]);

  // "Today" button handler (rule 82)
  const handleScrollToToday = useCallback(() => {
    if (!engine) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    engine.scrollToDate(
      new Date().toISOString().slice(0, 10),
      reducedMotion ? 'instant' : 'smooth',
    );
  }, [engine]);

  // Engine scroll → task list sync
  // We pass canvasScrollRef as containerRef for CanvasScheduleTimeline.
  // The engine's scroll events come from canvasScrollRef, not the engine.on('scroll').
  // We attach a DOM scroll listener instead.

  // Canvas support check (rule 79)
  const canvasSupported = canvasIsSupported();

  // ──────────────────────────────────────────────────────────────────────
  // Build-mode (issues #338/#339/#341/#342, default since #2682/ADR-0054)
  // Hooks must be declared above all early returns. The provider + UI mount
  // whenever we are on the desktop happy path — mobile keeps the legacy
  // tap-to-edit surface (build mode's keyboard model doesn't map to touch).
  // ──────────────────────────────────────────────────────────────────────
  const buildModeActive = !isMobile;

  // Roster for the `@owner` authoring token (ADR-0774, #2718). Fetched only while build
  // mode is active — passing '' disables the query, so a plain read of the schedule does
  // not pay for a roster it has no surface to use. The rows resolve `@ana` against this
  // and nothing else: the scoping is what stops a name typed here binding work to
  // somebody who is a member of no project the author can see.
  const { data: resourcePool } = useProjectResourcePool(buildModeActive ? (projectId ?? '') : '');

  // Toolbar responsive tier (issue #568 / #1741, rules 110–114).
  //   lg → the Display trigger shows its full "Display ▾" label
  //   md/sm → the Display trigger collapses to icon-only (`iconOnly`)
  // The filters + column visibility live in the Display popover at every width
  // (web rule 243); only the Display trigger label collapses.
  const breakpoint = useBreakpoint();

  // Dragging or resizing a bar is desktop-only (ADR-0064, ADR-0067): below `lg`
  // the gesture does not start, so no change is left waiting for a confirm.
  // Keyboard reschedule and the task drawer still work at every width.
  useEffect(() => {
    // A slim row (#3382) carries no `can_edit`, so no bar moves until the full rows land.
    engine?.setBarEditing(breakpoint === 'lg' && !isSlim);
  }, [engine, breakpoint, isSlim]);

  // Role gate for milestone insert (#340) — VIEWER cannot author.
  const {
    role: currentRole,
    isLoading: roleLoading,
    isError: roleError,
  } = useCurrentUserRole(projectIdUndef);
  // `currentRole` still drives the per-row gate (`canEditRow` below) and the
  // Scheduler-band affordances; it no longer decides `hasEditRights`, which now
  // reads the server's own verdict — see the block at `hasEditRights` (#3034).
  // Pessimistic while it loads (#2145): every create control (+ Item /
  // + Milestone / + Phase) stays disabled until the answer arrives — matching
  // the pessimistic `canImport`/`canShare`/`canCaptureBaseline` gates below
  // rather than flashing enabled for the non-member majority. The server is
  // authoritative; this is the UX gate.
  // Alt+A Author/Read toggle (#2727, ADR-0776 §5) — a client-only, per-user
  // per-project preference layered on top of the server role gate below, not
  // a replacement for it. "Read" mode forces readOnly regardless of role.
  const authorMode = useScheduleAuthorMode(projectIdUndef);

  // Grid is the layout you author in; Timeline is the one you read in. Move the
  // layout with the mode on the transition, and let a manual choice win (#3114).
  useAuthorModeLayoutCoupling({
    authorMode: authorMode.mode,
    isLoading: authorMode.isLoading,
    isMobile,
    viewMode,
    setViewMode: switchViewMode,
  });
  // Where focus goes when the how-to bar is dismissed (#3134) — see `onDismiss` below.
  const displayTriggerRef = useRef<HTMLButtonElement>(null);
  // Where focus goes when the legend's own close control unmounts it (#3614)
  // — same pattern, see `ScheduleLegend`'s `closeFocusRef`.
  const legendTriggerRef = useRef<HTMLButtonElement>(null);
  const { options: displayOptions, toggle: toggleDisplayOption } =
    useScheduleDisplayOptions(projectIdUndef);
  // Comfortable rows (#3019). The Display menu's toggle persisted this and
  // nothing read it — the row model has one owner, so the preference is fed to
  // that owner as a second input here rather than resolved anywhere else. The
  // `useRowMetrics()` call at the top of this component subscribes, so this
  // flipping re-renders the outline and the canvas in the same commit.
  useComfortableRows(displayOptions.comfortableRows);
  const { toggle: toggleAuthorMode } = authorMode;
  //
  // Two states that must never collapse into one (#2949, design handoff
  // "No edit rights"):
  //
  //   hasEditRights=false  a viewer. There is no mode to be in, because nothing
  //                        is on offer — the authoring apparatus is ABSENT, not
  //                        disabled, and a refused gesture stays silent.
  //   hasEditRights=true,  an editor who pressed ⌥A. The mode chip is PRESENT
  //   mode==='read'        and says how to get back; the toolbar's create and
  //                        structure controls are absent (#3748), while row-level
  //                        refusals still explain themselves.
  //
  // Offering a control and then refusing it teaches a viewer the product is
  // broken; explaining a refusal to someone who never should have seen the
  // button is noise. `readOnly` still governs BEHAVIOR for both — this is
  // presentation only, and the server remains the thing that actually refuses.
  // ADR-0773 §(d): the server's `can_author`, NOT a client-side ordinal test.
  // `canEditTask(currentRole)` (`role >= ROLE_MEMBER`) used to stand here and was
  // wrong for exactly one band — Scheduler (200) is ordinally above Member and is
  // refused task content by the server — which handed a Scheduler the whole
  // authoring apparatus and then refused it two different ways: paste-many and the
  // classification cascade 403 outright, while a single row COMMITS and every
  // subsequent keystroke 403s (#3034). `canAuthorPlan` resolves the same rule the
  // server enforces, and returns false until the project query lands.
  const hasEditRights = canAuthorPlan(projectDetail?.can_author);
  // `Author` before the plan is committed, `Amend` after (#3260).
  const modeWord = projectModeWord(projectDetail);
  // Task CONTENT only (#3053). This flag used to front two server permissions that
  // are not the same rule, and was therefore wrong for one band whichever way it
  // resolved — see `dependenciesReadOnly` below for the split and the ruling.
  const readOnly = !hasEditRights || authorMode.mode === 'read';

  /**
   * May this reader author dependency EDGES right now? (#3053, ADR-0773 §7)
   *
   * The second half of the flag `readOnly` used to be. The two acts have different
   * server gates and neither is a superset of the other:
   *
   *   readOnly              task content — `IsProjectPlanAuthor`, `role >= MEMBER`
   *                         minus the 200–299 band. EXCLUDES Scheduler.
   *   dependenciesReadOnly  dependency edges — `IsProjectScheduler`,
   *                         `role >= SCHEDULER`. EXCLUDES Member.
   *
   * So one boolean was wrong for one band in whichever direction it resolved. It
   * resolved as task content, which cost a Scheduler canvas drag-to-link that the
   * server would have accepted (#3034 narrowed the gate to `can_author` to stop a
   * Scheduler's task edits 403-ing, and took the edge gesture with it), and it
   * offered the gesture to a Member, whom the server refuses.
   *
   * Ruling recorded on #3053 (2026-08-25): a Scheduler **may** author dependencies.
   * `DependencyViewSet` is not narrowed — the published RBAC matrix already
   * promises `Create/edit dependencies ✓` for the role and narrowing it would be a
   * breaking permission change for anyone who staffed the role as documented.
   *
   * Author/Read (⌥A) overlays this gate too — but ONLY for a reader who can reach
   * the toggle. It is the user's own "don't let me edit" choice, and a choice you
   * cannot reverse is not one: the mode pill and the ⌥A binding are both behind
   * `hasEditRights`, so a Scheduler sees the View-only badge and no toggle. Their
   * stored preference is not always 'author' either — it is per-user-per-project
   * localStorage, so an Admin who pressed ⌥A and was later moved to Scheduler
   * carries 'read' in with them. Without this clause that reader would lose
   * drag-to-link permanently, with nothing on screen naming the reason or offering
   * a way back — the exact stranding this issue is about, reintroduced through the
   * fix for it.
   *
   * A FAILED role read is not a refusal (#2961, and `useCurrentUserRole`'s own
   * `isError` docstring). `retry: false` makes one blip terminal and nothing here
   * wires `refetch`, so reading `role === null` as "no" would take drag-to-link
   * away from an Admin for the rest of the page's life over a dropped request —
   * and `canEditTaskRow` twelve lines below assumes rights in exactly that state,
   * so the same canvas would keep row editing while silently losing the link.
   * Capability stranding with no recourse is the failure this issue is about.
   *
   * LOADING is deliberately NOT folded in with it. The two are different
   * questions: a pending read resolves in milliseconds, so staying pessimistic
   * costs a beat of absence, while an errored read never resolves at all. This is
   * the same distinction the `?author=` effect draws a few hundred lines down —
   * "unsettled — decide, don't guess" — applied to a control instead of a param.
   */
  const roleUnsettled = roleError === true;
  const dependenciesReadOnly =
    !(roleUnsettled || canAuthorDependencies(currentRole)) ||
    (hasEditRights && authorMode.mode === 'read');

  /**
   * May this reader author THIS row? (#2960)
   *
   * `hasEditRights` above is the project-level answer; the server also sends a
   * per-task `can_edit`, and that one is settled and wins outright. The Schedule
   * canvas's right-click menu and the outline's own row menu must resolve it the
   * same way, or a row the outline refuses to author stays authorable over its
   * bar — the divergence this issue exists to close. One resolver, threaded down
   * rather than re-derived at the call site.
   */
  const canEditRow = useCallback(
    (task: Task) =>
      // A slim bootstrap row (#3382) carries no `can_edit`, so the resolver would fall
      // through to the ROLE and show a Member an affordance the server refuses on an
      // owner-restricted row. Read-only until the full rows settle the verdict; the
      // outline's layout does not depend on this, only its row menus and handlers.
      !isSlim && canEditTaskRow(task.canEdit, currentRole, roleLoading || roleError === true),
    [isSlim, currentRole, roleLoading, roleError],
  );

  /**
   * Is the Enter family the row-creation trio right now? (#2784)
   *
   * Build mode has to be mounted AND this reader has to be able to author at
   * least one row — `BuildModeProvider` is mounted for every desktop user,
   * viewers included, so its presence is not an entitlement check.
   *
   * `useKeyboardReschedule` reads this to drop `Shift+Enter` from its initiation
   * set while authoring, because there `Shift+Enter` inserts a row above. The
   * two handlers live on different elements — the overlay's React handler on the
   * bar, this listener on `document`, firing after it in bubble order and
   * keyed on the *selection* rather than the event target — so without the gate
   * one press would insert a row and start a reschedule on the previously
   * selected task. `r` / `R` is unaffected and remains the reschedule key.
   */
  const authoringActive = buildModeActive && !readOnly;

  // Uses the full `allLinks` graph (not the paint-filtered `links`) so keyboard
  // rescheduling cascades through every real dependency regardless of view filters.
  //
  // Called here rather than earlier in the component because `authoringActive`
  // resolves from the role state above; the call is still unconditional and its
  // position is stable across renders, which is what the rules of hooks require.
  const { commitReschedule } = useKeyboardReschedule({
    engine,
    tasks: allTasks,
    links: allLinks,
    externalLinks: previewExternalLinks,
    ariaLiveRef,
    ariaAssertiveRef,
    keyboardModeRef,
    statusDate,
    linksUnknown: !linksReady,
    tasksSlim: isSlim,
    calendar: previewCalendar,
    projectStart: projectDetail?.start_date ?? null,
    authoringActive,
    onOpenDatePopover: handleOpenDatePopover,
    // The keyboard path's PATCH (#3141). Shares the pointer path's floor guard and
    // payload so the two cannot disagree about what a reschedule is; only the
    // confirmation gesture differs (Enter vs popover).
    onCommitReschedule: scheduleCommit.commitKeyboardReschedule,
  });

  // An exact date saves through the same commit as Enter after a nudge, which previews
  // the date first and announces the outcome: the drag store alone writes nothing.
  const handleDatePopoverConfirm = useCallback(
    (newStart: string) => {
      const taskId = datePopoverTask?.id;
      setDatePopoverTask(null);
      keyboardModeRef.current = false;
      if (!navigator.onLine) {
        useDragStore.getState().cancelDrag();
        useScheduleStore.getState().setScheduleError("You're offline — change not saved.");
        return;
      }
      if (taskId) commitReschedule(taskId, newStart);
    },
    [datePopoverTask, commitReschedule],
  );

  /**
   * The outline panel's real box on the active surface (#2960).
   *
   * `surfaceWidth` is the sum of the columns; the ⋮⋮ grip's lane (#2997) and the
   * ⇤/⇥ structural-nudge lane (#3026) are both rendered *inside* the panel and
   * subtracted from no column, so they have to be added or the row content
   * overruns its own box. Resolved through the same helper `TaskListPanel` uses,
   * and gated on the same "authorable at all" question its `onMoveRow` answers
   * (line ~3375) — one function returns both lanes, so a reader cannot learn
   * about one and miss the other.
   */
  const outlineWidth =
    surfaceWidth +
    resolveOutlineLeftReserve(coarsePointer, !readOnly, shownWbsWidth(surfaceVisible, widths));

  /** Is the outline on screen at all? One predicate — see the function. */
  const outlineRendered = scheduleOutlineRendered(
    isMobile,
    visibleTasks.length,
    effectiveMethodology,
  );

  // Wire task list → canvas vertical scroll sync (rule 10: no row height)
  const taskListMounted = isTaskListMounted(rowsReady, error, outlineRendered);
  useEffect(() => {
    const taskList = taskListScrollRef.current;
    if (!taskList) return;
    // A new list starts at its top, wherever the canvas is.
    syncedCanvasTopRef.current = 0;
    const handler = () => {
      if (isSyncingRef.current) return;
      const canvasContainer = canvasScrollRef.current;
      if (!canvasContainer) return;
      isSyncingRef.current = true;
      canvasContainer.scrollTop = taskList.scrollTop;
      isSyncingRef.current = false;
    };
    taskList.addEventListener('scroll', handler, { passive: true });
    return () => taskList.removeEventListener('scroll', handler);
    // The listener must bind to the node on screen. The list is absent on a cold load
    // (the skeleton), after an error, below `md` and on an empty AGILE project, and a
    // new node replaces it each time it comes back.
  }, [effectiveViewMode, taskListMounted]);

  // Per-project leaf-surface visibility (ADR-0193, issue 956): the in-Schedule
  // Monte-Carlo sub-surface reads the server-resolved values. Hide-only
  // (ADR-0041) — a false value hides the chrome; the underlying data is still computed
  // and the section stays reachable by direct URL.
  const surfaces = useSurfaceVisibility(projectIdUndef);
  const focus = useScheduleFocus();
  const density = useScheduleDensity({
    enabled: shellV2,
    engine,
    tasks: visibleTasks,
    links,
    scales: scheduleScales,
    showAll: chartPrefs.showAllAtAnyDensity,
    chart: chartOptions,
    outline: focus.state,
  });
  const goToLinkedTask = useCallback(
    (task: Task, date = task.start) => {
      focus.focusRow(task.id);
      useScheduleStore.getState().scrollToTask(task.id);
      engine?.scrollToDate(date);
      focusRowByIdSoon(task.id);
    },
    [focus, engine],
  );
  const linkStubs = useLinkStubHost({
    shellV2,
    linksVisible: chartPrefs.dependencyLinesVisible,
    engine,
    outline: focus.state,
    showAll: chartPrefs.showAllAtAnyDensity,
    onGoTo: goToLinkedTask,
    drawnBaselineId,
    baselineDates: activeBaselineDates,
    baselineMoves,
  });
  const revealRow = useRevealRow({
    active: shellV2,
    rowId: focus.state.rowId,
    tasks: allTasks,
    visibleTasks,
    hiddenByCap,
  });
  /**
   * The one input both canvas teaching surfaces are decided from (web rule 363).
   *
   * Assembled once so the two render conditions provably read the same values —
   * two call sites each spelling their own conjunction is how the column ended
   * up with three surfaces on it (#3134).
   */
  const canvasTeaching: CanvasTeachingInput = {
    buildModeActive,
    hasEditRights,
    coachEnabled: displayOptions.coach,
    focusMode: focus.state.mode,
    visibleRowCount: visibleTasks.length,
  };
  const setScheduleActionToast = useScheduleStore((s) => s.setScheduleActionToast);
  const [conversionPending, setConversionPending] = useState(false);
  // Classification popover (#2736). The controller is shared with the product
  // backlog, which grew the same entry point in #3035 — this surface owns only the
  // anchor and the keybinding, which are the two genuinely surface-specific parts.
  const classify = useClassificationPopover({
    projectId: projectId ?? undefined,
    tasks: allTasks,
    readOnly,
    announce: setScheduleActionToast,
  });
  const indentTask = useIndentTask(projectId);
  const outdentTask = useOutdentTask(projectId);
  const updateTaskMut = useUpdateTask();
  const { deleteTasks: sendTaskDelete, undo: undoTaskDelete } = useTaskDelete(projectId);
  const createTaskMut = useCreateTask(projectId);
  const reorderTaskMut = useReorderTasks(projectId);
  const reparentTaskMut = useReparentTask(projectId);
  // Group / Ungroup (#2955). Server endpoints rather than a client-side compose of
  // `reparent` N times, and that is the whole design: each act is ONE transaction and
  // therefore one undo step. Composing it here would be N+1 un-transacted calls whose
  // partial failure leaves a half-made phase — the defect already filed as #2914.
  const groupTasksMut = useGroupTasks(projectId);
  // One batch call is what makes the #2951 gesture a single commit and a single undo step.
  const bulkCreateTasksMut = useBulkCreateTasks(projectId);
  const ungroupTasksMut = useUngroupTasks(projectId);
  // Drag-to-link (#1666): the canvas `create-link` gesture lands here as an
  // FS/0-lag dependency create. Server enforces cycle detection (400
  // cyclic_dependency) and self-link rejection (ADR-0055); the arrow appears
  // via the mutation's cache invalidation, not an optimistic canvas draw.
  const addDep = useAddDependency(projectId);

  // Drag-to-link commit (#1666). The engine emits `create-link` on a valid
  // drop; turn it into an FS/0-lag dependency. Reads resolve from the latest
  // task list + role via a ref so the effect subscribes once per engine and
  // never goes stale.
  const createLinkStateRef = useRef({ tasks: allTasks, dependenciesReadOnly });
  createLinkStateRef.current = { tasks: allTasks, dependenciesReadOnly };
  useEffect(() => {
    if (!engine) return;
    return engine.on('create-link', (payload) =>
      commitCreateLink(payload, { createLinkStateRef, addDep, ariaLiveRef }),
    );
  }, [engine, addDep]);

  // Withhold the gesture, don't swallow it (#3053). Before this the handle was
  // painted and the crosshair offered for every reader, and the drop was dropped
  // at commit — so a Member (whom the server refuses) and a Viewer both aimed at
  // a grab point that did nothing. The engine now declines to arm, which is the
  // "absent, not disabled" rule #2949 settled applied to a canvas gesture.
  useEffect(() => {
    // Nor before the links are known (#3382): a drag would draw over an unknown graph.
    engine?.setLinkAuthoring(linksReady && !dependenciesReadOnly);
  }, [engine, linksReady, dependenciesReadOnly]);

  const [cheatsheetOpen, setCheatsheetOpen] = useState(false);

  // MS Project import/export (#68). Import is gated on Project Admin to match
  // the server; export is allowed for any member. Admin is a high bar, so we
  // hide Import pessimistically while the role loads (currentRole === null) to
  // avoid flashing a forbidden action to the non-admin majority — per the
  // useCurrentUserRole pessimistic-gating contract. The server is authoritative.
  const [importOpen, setImportOpen] = useState(false);
  const canImport = currentRole !== null && currentRole >= ROLE_ADMIN;
  // CSV/Excel import (#746) has the same Admin floor as MS Project import, because
  // that is what its server requires since #2748 (IsProjectAdmin, ADR-0773's
  // "Import into an existing project"). Kept as its own flag because the deep
  // link below gates on it.
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const canImportCsv = currentRole !== null && currentRole >= ROLE_ADMIN;
  // `?import=csv` deep link (#2710) — how "Create & import spreadsheet" in the
  // new-project flow lands the user in the wizard instead of on an empty project.
  //
  // An effect rather than a useState initializer, because the permission gate is
  // the point: `currentRole` is null on first render, so an initializer would
  // either open the wizard before the role is known or need the same gate anyway.
  // Waiting for the role means a pasted link cannot get a Viewer past
  // `canImportCsv` — the deep link is a shortcut through the *navigation*, never
  // through the authorization (the server gate at IsProjectAdmin is the real
  // boundary; this keeps the UI from disagreeing with it).
  //
  // The ref makes it one-shot: without it, closing the wizard while the param is
  // still in the URL for a commit would immediately reopen it — the same trap
  // `?task=` documents just below.
  const importParamConsumedRef = useRef(false);
  useEffect(() => {
    if (importParamConsumedRef.current) return;
    if (searchParams.get('import') !== 'csv') return;
    if (currentRole === null) return; // role still resolving — decide, don't guess
    importParamConsumedRef.current = true;
    if (canImportCsv) setCsvImportOpen(true);
    // Strip the param either way, so a refresh (or a back-navigation after the
    // import finishes) does not reopen the wizard, and a denied link does not
    // sit in the URL looking like it might still work.
    setSearchParam(setSearchParams, 'import', null);
  }, [searchParams, currentRole, canImportCsv, setSearchParams]);

  // `?templateApplication=` deep link (#2731, ADR-0799 §1) — how a waterfall/
  // hybrid template apply lands the user on the Schedule with the seed banner
  // already polling, instead of the CSV wizard's Overview fallback. One-shot,
  // same reasoning as the `?import=csv` param above: consumed into local state
  // once, then stripped so a refresh does not reopen a banner for an apply the
  // user may have already dismissed or undone.
  const seedQueryClient = useQueryClient();
  const [seedApplicationId, setSeedApplicationId] = useFollowedApplication(projectId);
  const seedParamConsumedRef = useRef<string | null>(null);
  useEffect(() => {
    const applicationId = searchParams.get('templateApplication');
    if (!applicationId || seedParamConsumedRef.current === applicationId) return;
    seedParamConsumedRef.current = applicationId;
    setSeedApplicationId(applicationId);
    setSearchParam(setSearchParams, 'templateApplication', null);
  }, [searchParams, setSearchParams, setSeedApplicationId]);

  // The same polled application the seed banner reads (#3312) — same query key,
  // so this shares its cache entry and adds no request. The banner summarizes a
  // FINISHED apply; this answers the question it deliberately does not: is one
  // still running, and should this project's empty state therefore say "filling"
  // rather than "start typing"?
  const { data: seedApplication, isPending: seedApplicationLoading } =
    useTemplateApplication(seedApplicationId);

  // The bounded exit `resolveScheduleSeeding` consumes as `timedOut`. Mirrors
  // `ProductBacklogPage`'s `seedingTimedOut` fallback; longer than its 10s because
  // this one polls real status rather than guessing from a URL flag, so the timer
  // is the last resort rather than the primary exit.
  const [seedingTimedOut, setSeedingTimedOut] = useState(false);
  // The failure banner gets its OWN dismissal rather than sharing `SeedBanner`'s
  // `setSeedApplicationId(null)` (#3348). On the success banner that handler is
  // free — it discards a summary of rows still on screen. Here the same handler
  // would be destructive and unrecoverable: this banner is the only reader of
  // `error_detail` in the web, and the id it needs was stripped from the URL
  // one-shot on consume, so nothing can bring the reason back.
  const [seedFailureDismissed, setSeedFailureDismissed] = useState(false);
  useEffect(() => {
    if (!seedApplicationId) return;
    const timer = setTimeout(() => setSeedingTimedOut(true), 60_000);
    return () => clearTimeout(timer);
  }, [seedApplicationId]);

  // The apply reporting `success` does NOT mean the rows are on screen: they ride
  // `task_created` WS events, and `useScheduleTasks` drops its fallback poll to 120s
  // when the socket is healthy — so on a degraded socket the seeding state would
  // clear at the next fallback poll and hand the user straight back to the caret-stealing
  // draft row this whole change exists to withhold. Re-derive the rows ourselves on
  // the terminal transition instead of waiting for an event that may not come.
  const seedTerminalHandledRef = useRef(false);
  useEffect(() => {
    if (seedTerminalHandledRef.current || !projectId) return;
    if (seedApplication?.status !== 'success') return;
    seedTerminalHandledRef.current = true;
    void seedQueryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
    void seedQueryClient.invalidateQueries({ queryKey: ['dependencies', projectId] });
  }, [seedApplication?.status, projectId, seedQueryClient]);

  // Also the landing for a template applied from the blank canvas (#3423).
  // A retry from `SeedFailureBanner` (#3348) mints a NEW application, so both of the
  // one-shot latches above have to be released with it. `seedTerminalHandledRef` is
  // a ref that has already fired for the failed apply, so without the reset the
  // retried one would never invalidate the task cache on success; `seedingTimedOut`
  // is sticky state whose effect only restarts a timer, so past 60s the retry would
  // never show the seeding skeleton at all. Both are invisible when wrong — the
  // retry appears to work and then quietly lands on an empty canvas.
  const handleSeedStarted = useCallback(
    (nextApplicationId: string) => {
      seedTerminalHandledRef.current = false;
      setSeedingTimedOut(false);
      setSeedFailureDismissed(false);
      setSeedApplicationId(nextApplicationId);
    },
    [setSeedApplicationId],
  );

  const templateApply = resolveTemplateApply(projectDetail, {
    currentRole,
    taskCount: allTasks.length,
    isDemoReadOnly,
    applicationId: seedApplicationId,
    application: seedApplication,
    onApplied: handleSeedStarted,
  });

  const scheduleSeeding = resolveScheduleSeeding({
    applicationId: seedApplicationId,
    status: seedApplication?.status,
    applicationLoading: seedApplicationLoading,
    timedOut: seedingTimedOut,
    taskCount: allTasks.length,
  });
  // Public share links (#1486): mint/manage is Admin+ (mirrors board sharing). The
  // instance/workspace kill switch is enforced server-side — the dialog surfaces the
  // verbatim 403 detail if sharing is off, so the button never silently no-ops.
  const [shareOpen, setShareOpen] = useState(false);
  const canShare = currentRole !== null && currentRole >= ROLE_ADMIN;

  // Baselines (#1864, ADR-0376) — capture is an Admin+ Actions-menu action;
  // the manager (list/activate/delete) is reachable by any project member. The
  // client gate is UX only; the server is authoritative (create → IsProjectAdmin).
  const [baselineManagerOpen, setBaselineManagerOpen] = useState(false);
  const [captureBaselineConfirmOpen, setCaptureBaselineConfirmOpen] = useState(false);
  // "Recently deleted" task Trash (#2494, ADR-0689) — the durable counterpart to the
  // delete Undo toast. Any member may open it; per-row Restore is server-gated.
  const [taskTrashOpen, setTaskTrashOpen] = useState(false);
  const canCaptureBaseline = currentRole !== null && currentRole >= ROLE_ADMIN;
  const createBaselineMut = useCreateBaseline(projectIdUndef);
  // Name of the current active baseline (if any) so the capture confirm dialog
  // tells the truth: the FIRST baseline auto-activates, but capturing while one
  // is already active is a plain snapshot that does not reactivate (#2215).
  const { data: baselines } = useBaselines(projectIdUndef);
  const activeBaselineName = baselines?.find((b) => b.is_active)?.name;
  // Read → Author on a baselined plan asks once per baseline (#3748). Both
  // entry points — the chip and ⌥A — go through `requestToggle`, so neither can
  // skip the sentence the other shows.
  const baselinedAuthorGate = useBaselinedAuthorGate(
    projectIdUndef,
    authorMode.mode,
    toggleAuthorMode,
  );
  const { requestToggle: requestAuthorToggle } = baselinedAuthorGate;
  const handleCaptureBaseline = useCallback(() => {
    // The overflow menu closes on select, so the educational confirm dialog
    // (not the menu item) carries the in-flight "Capturing…" state (web-rule
    // 209); the toast carries the end state (web-rule 183).
    if (!navigator.onLine) {
      toast.info("You're offline — reconnect to capture a baseline.");
      return;
    }
    createBaselineMut.mutate(
      {},
      {
        onSuccess: (b) => {
          toast.success(`Captured ${b.name}`);
          setCaptureBaselineConfirmOpen(false);
        },
        onError: () => toast.error("Couldn't capture baseline — try again."),
      },
    );
  }, [createBaselineMut]);
  const { exportProject, isExporting, error: exportError } = useExportMsProject(projectId);

  // Schedule PDF export (issue 1438, ADR-0233; builds on issue 1437). The button,
  // options dialog, and generation states live in `useScheduleExport`; ScheduleView
  // only renders them and the off-screen print surface below. Options thread into
  // the same buildSchedulePrintData / SchedulePrintLayout / exportSchedulePdf
  // pipeline — no re-fetch, no new compute (ADR-0188).
  const { user: currentUser } = useCurrentUser();

  // "Visible window" range: clip the export to whatever is scrolled into view when
  // Export is opened, derived from the engine scale + the scroll-container width
  // (no engine method needed, ADR-0233 §4).
  const getVisibleWindow = useCallback(() => {
    const eng = engine;
    const el = canvasScrollRef.current;
    if (!eng?.scales || !el) return null;
    const width = el.clientWidth;
    if (width <= 0) return null;
    return {
      start: leftToDate(eng.scrollLeft, eng.scales).toISOString().slice(0, 10),
      end: leftToDate(eng.scrollLeft + width, eng.scales)
        .toISOString()
        .slice(0, 10),
    };
  }, [engine]);

  // The PDF draws links and row fields the first paint does not have (#3382).
  const exportBlocked = useMemo(() => exportBlockFor(linksState, isSlim), [linksState, isSlim]);
  const scheduleExport = useScheduleExport({
    // The one data-date rule the live Schedule uses (#5212), never the client clock.
    dataDate: previewDataDate(projectDetail),
    blocked: exportBlocked,
    projectName: projectDetail?.name ?? 'Schedule',
    projectKey: projectDetail?.code || null,
    workspaceUrl: typeof window !== 'undefined' ? window.location.origin : null,
    userName: currentUser?.display_name ?? null,
    tasks: allTasks,
    links: allLinks,
    sprints,
    forecast: mcResult ?? null,
    baselineName: activeBaselineName,
    getVisibleWindow,
    visibleWindowAvailable: engine?.scales != null,
    // WYSIWYG: if dependency lines are hidden in-app, open export with arrows off (#2097).
    initialArrows: chartPrefs.dependencyLinesVisible,
    loadSteering: () => loadSteeringSnapshot(seedQueryClient, projectIdUndef ?? ''),
    loadReportFacts: () => loadReportFacts(projectIdUndef ?? '', mcResult ?? null, allTasks),
  });
  const { openDialog: openExportDialog, canExport: canExportSchedule } = scheduleExport;

  // ⌘⇧E / Ctrl+Shift+E opens the export dialog. Ignored while typing in a field
  // and below `md` (export is a desk task, hidden on phones).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'e' || e.key === 'E'))) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return;
      }
      if (breakpoint === 'sm') return;
      if (exportBlocked) {
        e.preventDefault();
        setScheduleActionToast({ message: exportBlocked.reason });
        return;
      }
      if (!canExportSchedule) return;
      e.preventDefault();
      openExportDialog();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [breakpoint, canExportSchedule, exportBlocked, openExportDialog, setScheduleActionToast]);

  /**
   * Say what a structural act did — once, to both audiences (#2948).
   *
   * The screen reader hears it through the existing polite region (rule 30 —
   * deliberately reusing that channel rather than adding a second one, which
   * would double-announce), and it joins the session trail so the change is
   * still there to inspect after three more edits.
   *
   * One helper rather than a call at each site precisely so the two can never
   * drift: an act that announces but leaves no trail entry, or the reverse, is
   * the failure this is meant to prevent.
   */
  const recordAct = useCallback(
    (sentence: string, trailText?: string, blocksUndo = true): number | null => {
      if (ariaLiveRef.current) {
        // Rewriting a live region with the SAME string is not a mutation, and most
        // screen readers do not re-announce it (#3018). That is not an edge case
        // here: the footer's sentence never varies, and repeated ⌘⏎ under one parent
        // produces an identical one — so a user adding five rows in a row would hear
        // the first and nothing after it, on the very act this channel exists for.
        // A trailing zero-width space, alternated, makes each write a real change
        // while remaining inaudible and invisible to `toHaveTextContent`.
        const alternated =
          ariaLiveRef.current.textContent === sentence ? `${sentence}\u200B` : sentence;
        ariaLiveRef.current.textContent = alternated;
      }
      // Returns the trail entry's id so a structural act can bind its server
      // `operation_id` on response — the sentence is announced before the request
      // lands, and waiting for the ledger handle would delay the announcement.
      //
      // `trailText` exists for one case and is deliberately narrow (#2955): Group and
      // Ungroup have an *outcome* worth three sentences — what the phase now derives,
      // which rows were left alone, what to do next — and a screen-reader user must
      // hear all of it, because the notice strip that shows it to a sighted user is not
      // a live region. Ten of those in the trail is a list nobody can scan. Passing the
      // shorter form here keeps this the single site that serves both audiences, which
      // is the property this helper exists for: an act that announces but leaves no
      // trail entry (or the reverse) is what it prevents, not one that says the same
      // thing at two lengths.
      //
      // `blocksUndo` is the third narrow case (#3018): an insert appends a row that did
      // not exist when any older act ran, so it must not become an undo barrier the way
      // an unreversible edit to an EXISTING row does. See `TrailEntry.blocksUndo`.
      return projectId
        ? recordTrailAct(projectId, trailText ?? sentence, undefined, blocksUndo)
        : null;
    },
    [projectId, recordTrailAct],
  );

  /**
   * Reverse one structural act (ADR-0880, #2974).
   *
   * A `409` is the *designed* outcome when a collaborator has been working in the same
   * place, not a failure — the server refuses rather than reverting partially, because a
   * partial WBS restore can mint a duplicate path that corrupts the next structural
   * write. So the refusal gets its own sentence rather than a generic error toast.
   */
  const undoStructuralAct = useCallback(
    (entryId: number, operationId: string) => {
      // Offline the write would be paused and sent later (#5618).
      if (
        !isDeleteTrailHandle(operationId) &&
        !isUnscheduledActHandle(operationId) &&
        refusedOffline()
      )
        return;
      if (isDeleteTrailHandle(operationId)) {
        const deletion = deleteForTrailHandle(operationId);
        if (deletion) undoTaskDelete(deletion);
        // The undo was tried and refused; Trash is where that task can be dealt with.
        else if (projectId) useDeleteSession.getState().openTrash(projectId);
        return;
      }
      if (isUnscheduledActHandle(operationId)) {
        const gone = undoUnscheduledAct(operationId);
        if (gone) setScheduleActionToast({ message: gone });
        return;
      }
      undoStructuralMut.mutate(operationId, {
        onSuccess: (data) => {
          markTrailUndone(entryId);
          setScheduleActionToast({ message: describeStructuralUndo(data.undo) });
        },
        onError: (error) => {
          setScheduleActionToast({
            message:
              error instanceof StructuralUndoRefused
                ? describeStructuralUndoRefusal(error.refusal)
                : 'Couldn’t undo that. Nothing changed.',
          });
        },
      });
    },
    [undoStructuralMut, undoTaskDelete, projectId, markTrailUndone, setScheduleActionToast],
  );

  /** A row reduced to what a sentence needs: its name and what travels with it. */
  // Prior estimate stashed at milestone conversion so the reverse can restore it
  // (#3256). Client-side and therefore session-scoped: `own_estimate` is read-only
  // on the serializer and already owned by the container-shadow lifecycle (#2950),
  // so parking it server-side needs a field of its own.
  const priorEstimateRef = useRef<Map<string, number>>(new Map());

  const actRow = useCallback(
    (taskId: string): ActRow => {
      const task = allTasks.find((t) => t.id === taskId);
      return {
        name: task?.name ?? '',
        descendantCount: childCountById.get(taskId)?.count ?? 0,
      };
    },
    [allTasks, childCountById],
  );

  /**
   * Commit a pointer drag or a "Move to…" pick (#2954).
   *
   * Two endpoints, because neither one can do this alone: `reparent/` changes
   * the parent but always appends the row **last** among its new siblings, and
   * `reorder/` positions within a level but cannot cross one. A drop that names
   * both a parent and a position is therefore reparent-then-reorder, in that
   * order.
   *
   * Three details that are not obvious and each cost a 400 if got wrong:
   *
   *  - **The sibling list is resolved here, from `allTasks`.** `reorder/`
   *    rejects a partial list ("Missing siblings from ordered_ids"), and the
   *    panel only sees the *visible* rows — a filter or a collapsed branch would
   *    silently hand it an incomplete level. That is why the plan carries a
   *    position anchor rather than a finished array.
   *  - **The destination's own WBS path can move during the reparent.** Pulling
   *    the row out of its old level renumbers what is left, and if that level is
   *    an ancestor of the destination, the destination's path shifts under it.
   *    The response lists every rewritten path, so the follow-up reorder reads
   *    the parent's new path from there rather than trusting the pre-move one.
   *  - **A same-parent move is a reorder only.** `reparent/` treats an unchanged
   *    parent as a no-op and returns 200 with nothing updated, so routing it
   *    through there would drop the reposition on the floor.
   */
  const moveRow = useCallback(
    (plan: OutlineMovePlan) => {
      if (!projectId) return;
      const dragged = allTasks.find((t) => t.id === plan.taskId);
      if (!dragged) return;
      const currentParentId = dragged.parentId ?? null;
      const parentUnchanged = currentParentId === plan.newParentId;

      // Final order of the destination level: every live sibling, with the
      // dragged row placed at the anchor (or appended when there is none).
      const destinationSiblings = siblingIdsOf(allTasks, plan.newParentId).filter(
        (id) => id !== plan.taskId,
      );
      const anchorIdx = plan.beforeSiblingId
        ? destinationSiblings.indexOf(plan.beforeSiblingId)
        : -1;
      const orderedIds = [...destinationSiblings];
      orderedIds.splice(anchorIdx === -1 ? orderedIds.length : anchorIdx, 0, plan.taskId);

      const row = actRow(plan.taskId);
      const destination = plan.newParentId
        ? { name: allTasks.find((t) => t.id === plan.newParentId)?.name ?? '' }
        : null;

      // A refusal the server raised (a permission on some sibling in the level,
      // a race with another editor) is the one thing the drag preview could not
      // predict, so it is the one thing that must say so out loud.
      const announceFailure = (error?: unknown) => {
        setScheduleActionToast({
          message: linkRefusalMessage(error) ?? 'Couldn’t move that row. Nothing changed.',
          durationMs: LINK_REFUSAL_TOAST_MS,
        });
      };

      if (parentUnchanged) {
        const currentOrder = siblingIdsOf(allTasks, plan.newParentId);
        if (currentOrder.join() === orderedIds.join()) return;
        const entryId = recordAct(movedIntoSentence(row, destination, false));
        reorderTaskMut.mutate(
          { parent_path: wbsParentPath(dragged.wbs), ordered_ids: orderedIds },
          {
            onSuccess: (data) => {
              if (entryId !== null) attachTrailOperation(entryId, data.operation_id);
            },
            onError: announceFailure,
          },
        );
        return;
      }

      reparentTaskMut.mutate(
        { taskId: plan.taskId, newParentId: plan.newParentId },
        {
          onSuccess: (data) => {
            const entryId = recordAct(movedIntoSentence(row, destination, plan.becomesPhase));
            // Already last, which is where the reparent left it.
            if (!plan.beforeSiblingId) {
              if (entryId !== null) attachTrailOperation(entryId, data.operation_id);
              return;
            }
            const rewritten = new Map(data.updated.map((u) => [u.id, u.wbs_path]));
            const parentPath = plan.newParentId
              ? (rewritten.get(plan.newParentId) ??
                allTasks.find((t) => t.id === plan.newParentId)?.wbs ??
                '')
              : '';
            // A cross-level drop is reparent-then-reorder, so it leaves TWO ledger
            // rows. The trail entry binds to the reorder — the later of the two, and
            // therefore the one the server will accept as top-of-stack. Undoing it puts
            // the level's order back; a second ⌘Z then reverses the reparent. Binding
            // to the reparent instead would 409 every time, which is the failure mode
            // this whole design exists to avoid.
            reorderTaskMut.mutate(
              { parent_path: parentPath, ordered_ids: orderedIds },
              {
                onSuccess: (reorderData) => {
                  if (entryId !== null) attachTrailOperation(entryId, reorderData.operation_id);
                },
                onError: announceFailure,
              },
            );
          },
          onError: announceFailure,
        },
      );
    },
    [
      projectId,
      allTasks,
      actRow,
      recordAct,
      attachTrailOperation,
      reorderTaskMut,
      reparentTaskMut,
      setScheduleActionToast,
    ],
  );

  /** The row whose "Move to…" picker is open (#2954), or null. */
  const [moveToTaskId, setMoveToTaskId] = useState<string | null>(null);

  /**
   * Destination candidates for "Move to…" — built from **`allTasks`**, not the
   * visible rows the drag reasons over. A collapsed or filtered-out phase is a
   * perfectly good home; the drag cannot offer it only because a pointer cannot
   * land on a row that is not drawn, and reproducing that limit in a chooser
   * would be copying an accident.
   */
  const moveDestinationRows = useMemo<OutlineDragRow[]>(
    () =>
      allTasks.map((t) => ({
        id: t.id,
        name: t.name,
        wbs: t.wbs,
        parentId: t.parentId ?? null,
        isMilestone: t.isMilestone,
        hasChildren: isPhaseTask(t, allTasks),
      })),
    [allTasks],
  );

  // Delete rows at once, subtree or not. The toast and its Undo are the shared ones
  // (ADR-1719); the trail entry carries the same undo, so ⌘Z reaches it later.
  const performBuildModeDelete = useCallback(
    (taskIds: readonly string[], onDeleted?: () => void) => {
      if (!projectId) return;
      const rows = taskIds.flatMap((id) => allTasks.find((t) => t.id === id) ?? []);
      sendTaskDelete(rows, {
        onDeleted: (receipt) => {
          onDeleted?.();
          const roots = receipt.deleted.filter((t) => !t.cascaded);
          // Written on success, not on the click: a refused delete must not leave a
          // record claiming it happened (#2948). `recordTrailAct` and not `recordAct`,
          // because the toast already speaks and a second live region would repeat it.
          recordTrailAct(
            projectId,
            roots.length === 1
              ? deleteSentence({
                  name: roots[0].name,
                  descendantCount: receipt.deleted.length - 1,
                })
              : `${countRows(receipt.deleted.length)} deleted.`,
            deleteTrailHandle(receipt),
          );
        },
        onUndone: (receipt) => {
          const handle = deleteTrailHandle(receipt);
          const entry = useTrailStore.getState().entries.find((e) => e.operationId === handle);
          if (entry) markTrailUndone(entry.id);
          if (rows[0]) focus.focusRow(rows[0].id);
        },
      });
    },
    [projectId, allTasks, sendTaskDelete, recordTrailAct, markTrailUndone, focus],
  );

  // The one task, if any, that `insertBelow`/`insertAbove`/`insertChild` just
  // created and whose Name cell hasn't been touched yet — see
  // `isPristineNewRow` on BuildModeApi.
  const [pristineNewRowId, setPristineNewRowId] = useState<string | null>(null);

  // The one task, if any, whose Name cell should focus with the caret at the
  // END of its text rather than the usual select-all — set right after
  // `mergeIntoPreviousRow` deletes an empty row and lands here (#2727).
  const [caretAtEndRowId, setCaretAtEndRowId] = useState<string | null>(null);

  // Shared create step for the three Enter variants (#2727). Non-blank
  // placeholder name (mirrors handleAddFirstTask / handleAddPhaseFirstChild):
  // the API rejects a blank name at create (Task.name has no blank=True) —
  // a blank-name payload made Enter silently create nothing against a real
  // backend (#2682 follow-up finding). Inherits the source row's delivery
  // mode so the new row doesn't silently fall back to the server default; a
  // per-task calendar override doesn't exist on the wire today, so there is
  // nothing to inherit there (ADR-0776).
  //
  // `sentence` is REQUIRED, not optional, and that is the fix for #3018 rather
  // than a style preference. Insert is the most frequent structural act on this
  // surface and was the only silent one: `insertSentence` had been written and
  // imported by nothing, so a screen-reader user heard nothing and the row never
  // reached the session trail. An optional argument would have left the next
  // insert path free to reintroduce exactly that. Every caller must now say what
  // it did to get a row created.
  const createNewTask = useCallback(
    (
      parentId: string | null,
      sourceTask: Task | undefined,
      sentence: string,
      onCreated?: (created: { id: string }) => void,
    ) => {
      createTaskMut.mutate(
        {
          name: ROW_VOCABULARY.minted.newRow,
          duration: 1,
          parent_id: parentId,
          ...(sourceTask?.deliveryMode ? { delivery_mode: sourceTask.deliveryMode } : {}),
        },
        {
          // Drop straight into the new row's Name cell in edit mode so Enter
          // always ends with the cursor in an editable Name cell. The row
          // mounts after the tasks cache invalidates; the focus reducer state
          // is applied when TaskListRow renders and reads it.
          onSuccess: (created) => {
            focus.focusRow(created.id);
            focus.enterCellEdit(created.id, 'name');
            setPristineNewRowId(created.id);
            // Announced and recorded on SUCCESS, not on the keystroke — same rule
            // delete follows: a create the server refused must not leave a trail
            // entry claiming a row exists (#2948, #3018). No `operation_id` to
            // attach; a single-row insert has no ledger row, so the entry renders
            // without an Undo control rather than offering one it cannot honour —
            // and `blocksUndo: false` keeps it from becoming an undo BARRIER for the
            // reversible acts behind it, which for the surface's most frequent
            // gesture would mean ⌘Z dies the moment anyone adds a row.
            recordAct(sentence, undefined, false);
            onCreated?.(created);
          },
          onError: (error) =>
            toast.error(
              linkRefusalMessage(error) ?? "Couldn't add a new task — try again.",
              LINK_REFUSAL_TOAST_MS,
            ),
        },
      );
    },
    [createTaskMut, focus, recordAct],
  );

  const buildModeApi = useMemo<BuildModeApi>(
    () => ({
      focus,
      // #3079 — whether a plain Enter also inserts a row, or just commits.
      enterCreatesRow: displayOptions.enterCreatesRow,
      indent: (taskId) => {
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        // Capture BEFORE the mutation: the sentence describes the tree as it
        // was, and whether the row above is about to change identity is only
        // knowable from the pre-move state.
        const row = actRow(taskId);
        const idx = allTasks.findIndex((t) => t.id === taskId);
        const prev = idx > 0 ? allTasks[idx - 1] : undefined;
        const prevBecomesPhase = prev != null && !prev.isSummary;
        const entryId = prev
          ? recordAct(indentSentence(row, { name: prev.name }, prevBecomesPhase))
          : null;
        indentTask.mutate(taskId, {
          onSuccess: (data) => {
            if (entryId !== null) attachTrailOperation(entryId, data.operation_id);
          },
          onError: (error) => {
            const message = linkRefusalMessage(error);
            if (message) setScheduleActionToast({ message, durationMs: LINK_REFUSAL_TOAST_MS });
          },
        });
      },
      outdent: (taskId) => {
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        const row = actRow(taskId);
        const parent = allTasks.find(
          (t) => t.id === allTasks.find((x) => x.id === taskId)?.parentId,
        );
        const entryId = parent ? recordAct(outdentSentence(row, { name: parent.name })) : null;
        outdentTask.mutate(taskId, {
          onSuccess: (data) => {
            if (entryId !== null) attachTrailOperation(entryId, data.operation_id);
          },
          onError: (error) => {
            const message = linkRefusalMessage(error);
            if (message) setScheduleActionToast({ message, durationMs: LINK_REFUSAL_TOAST_MS });
          },
        });
      },
      insertBelow: (taskId) => {
        // Enter creates a SIBLING of the focused row — same parent, same depth
        // (#1666). The previous behavior ignored the arg and created at the WBS
        // root, which was the "broken Enter binding" this fixes. Position within
        // the parent is append-only for v1: the server appends the new row at the
        // end of the parent's children (no `after_id` positioning yet) — which is
        // where a plain "below" sibling belongs anyway, no reorder needed.
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        if (!projectId) return;
        const focused = allTasks.find((t) => t.id === taskId);
        const parentId = focused?.parentId ?? null;
        // The sentence names the row the new one actually FOLLOWS, which is the
        // last sibling — not the focused row, except on the common path of typing
        // down a list where they are the same. Same derivation the toolbar's own
        // statement uses (#2957), so the trail entry cannot contradict the sentence
        // the user read beside the button before they pressed it (#3018).
        const anchor = focused ? landingSiblingOf(allTasks, focused) : null;
        createNewTask(
          parentId,
          focused,
          insertSentence('below', anchor ? { name: anchor.name } : null),
        );
      },
      insertAbove: (taskId) => {
        // Shift+Enter (#2727): same depth as insertBelow, but the new row must
        // land immediately BEFORE the focused row. The create endpoint only
        // appends at the end of the parent's children (v1, no `after_id`), so
        // this composes create + the existing reorder endpoint — same pattern
        // Alt+↑/↓ already uses for moving a row among its siblings.
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        if (!projectId) return;
        const focused = allTasks.find((t) => t.id === taskId);
        if (!focused) return;
        const parentId = focused.parentId ?? null;
        const siblingIdsBeforeCreate = siblingIdsOf(allTasks, parentId);
        createNewTask(parentId, focused, insertSentence('above', actRow(taskId)), (created) => {
          const idx = siblingIdsBeforeCreate.indexOf(taskId);
          const ordered =
            idx === -1
              ? [...siblingIdsBeforeCreate, created.id]
              : [
                  ...siblingIdsBeforeCreate.slice(0, idx),
                  created.id,
                  ...siblingIdsBeforeCreate.slice(idx),
                ];
          reorderTaskMut.mutate(
            { parent_path: wbsParentPath(focused.wbs), ordered_ids: ordered },
            {
              // "Added above X" is only true once THIS request lands — the create
              // endpoint appended at the end of the level. A failure here used to be
              // silent (the row simply sat in the wrong place); now that the act also
              // announces itself, silence would leave a spoken claim and a permanent
              // trail entry that are both false. So the correction is announced and
              // recorded beside the claim rather than replacing it — the trail is a
              // log, and a user who heard the first sentence needs to hear the second
              // (#3018).
              onError: () => {
                const sentence = insertMisplacedSentence(actRow(taskId));
                recordAct(sentence, undefined, false);
                setScheduleActionToast({ message: sentence });
              },
            },
          );
        });
      },
      insertChild: (taskId) => {
        // ⌘/Ctrl+Enter (#2727): one level deeper than the focused row, which
        // becomes that child's parent. The focused row becomes a summary as a
        // side effect of gaining a child — `isSummary` is server-derived from
        // having children, not a settable flag, so nothing else to toggle.
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        if (!projectId) return;
        const focused = allTasks.find((t) => t.id === taskId);
        createNewTask(taskId, focused, insertSentence('child', actRow(taskId)));
      },
      isPristineNewRow: (taskId) => taskId === pristineNewRowId,
      clearPristineNewRow: (taskId) => setPristineNewRowId((cur) => (cur === taskId ? null : cur)),
      // #3256. Three things were wrong here, and the third is the one that made it
      // more than a display bug.
      //
      // (1) The payload was a bare `duration: 0`. The serializer's coupling is
      //     one-directional — `is_milestone: true` zeroes duration and sets
      //     `delivery_mode`, but a bare duration write infers NEITHER flag. So the
      //     act produced a zero-duration *work* row: no diamond, no start-only date
      //     treatment, `outlineDrag`'s gate refusals never fired (the "gate" happily
      //     accepted children), and Board / CPM / sprint rollup all read it as work.
      // (2) There was no reverse. The UI said so out loud, which made an
      //     unrecoverable act out of one the spec defines as a toggle.
      // (3) The trail sentence was recorded at CALL time, so the log asserted
      //     "... is now a milestone" whether or not the write landed. The trail is
      //     the surface this design leans on instead of a per-row Save — a log that
      //     can be wrong about the thing it is standing in for is worse than none.
      convertToMilestone: (taskId) => {
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        if (!projectId) return;
        const task = allTasks.find((t) => t.id === taskId);
        if (!task) return;
        if (task.isMilestone) return;
        // A phase's dates roll up from the work inside it, so it cannot be a gate.
        // Refuse out loud: the menu item used to be disabled only when the row was
        // ALREADY a milestone, so a phase offered the act and then did nothing.
        if (task.isSummary) {
          setScheduleActionToast({ message: MILESTONE_REFUSES_SUMMARY });
          return;
        }
        const row = actRow(taskId);
        // Stash before the write — the server zeroes duration, so this is the last
        // moment the prior estimate exists anywhere the client can read it.
        priorEstimateRef.current.set(taskId, task.duration);
        updateTaskMut.mutate(
          { id: taskId, projectId, is_milestone: true },
          {
            onSuccess: () => recordAct(milestoneSentence(row, true)),
            onError: () => {
              priorEstimateRef.current.delete(taskId);
              toast.error("Couldn't make that a milestone — try again.");
            },
          },
        );
      },
      convertToTask: (taskId) => {
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        if (!projectId) return;
        const task = allTasks.find((t) => t.id === taskId);
        if (!task?.isMilestone) return;
        const row = actRow(taskId);
        // A milestone converted back in a later session has no stash: restore
        // nothing rather than inventing a number, and let the sentence say only what
        // it can prove. Refusing instead would reinstate the one-way trip this act
        // exists to remove.
        const restored = priorEstimateRef.current.get(taskId);
        updateTaskMut.mutate(
          {
            id: taskId,
            projectId,
            is_milestone: false,
            ...(restored === undefined ? {} : { duration: restored }),
          },
          {
            onSuccess: () => {
              priorEstimateRef.current.delete(taskId);
              recordAct(milestoneSentence(row, false, restored));
            },
            onError: () => toast.error("Couldn't turn that back into an item — try again."),
          },
        );
      },
      duplicateSubtree: (taskId) => {
        // ⌘D / Ctrl+D / row menu Duplicate (#2727, ADR-0776 §2, amending
        // ADR-0066 §Q1). Multi-select: duplicate every top-level selected
        // node as its own subtree root — a selected node whose ancestor is
        // also selected is skipped, since it's already covered by that
        // ancestor's walk.
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        if (!projectId) return;
        const tree = buildWbsTree(allTasks);
        const taskById = new Map(allTasks.map((t) => [t.id, t]));
        // Only rows on the list: a selected row folded away is not copied. A
        // selected folded phase still takes everything in it.
        const selected = focus.state.selectedIds
          ? new Set(
              selectionInView(
                focus.state.selectedIds,
                visibleTasks.map((t) => t.id),
              ),
            )
          : null;
        const hasAncestorSelected = (id: string): boolean => {
          let cur = taskById.get(id)?.parentId ?? null;
          while (cur) {
            if (selected?.has(cur)) return true;
            cur = taskById.get(cur)?.parentId ?? null;
          }
          return false;
        };
        const rootIds =
          selected && selected.size > 1 && selected.has(taskId)
            ? [...selected].filter((id) => !hasAncestorSelected(id))
            : [taskId];

        void duplicateSubtreeRoots(
          rootIds,
          tree,
          allTasks,
          sprintsById,
          createTaskMut,
          updateTaskMut,
          projectId,
          setScheduleActionToast,
        );
      },
      deleteTask: (taskId) => {
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        performBuildModeDelete(typeof taskId === 'string' ? [taskId] : taskId);
      },
      mergeIntoPreviousRow: (taskId) => {
        if (readOnly) {
          setScheduleActionToast({ message: READ_ONLY_REFUSAL });
          return;
        }
        // Backspace on an empty row (#2727): delete it and land the caret at
        // the end of the previous VISIBLE row's Name cell — the outliner
        // "backspace merges into the line above" convention. No-op if this is
        // already the first visible row (nothing above to merge into).
        const idx = visibleTasks.findIndex((t) => t.id === taskId);
        if (idx <= 0) return;
        const prevTask = visibleTasks[idx - 1];
        performBuildModeDelete([taskId], () => {
          focus.focusRow(prevTask.id);
          focus.enterCellEdit(prevTask.id, 'name');
          setCaretAtEndRowId(prevTask.id);
        });
      },
      isCaretAtEndRow: (taskId) => taskId === caretAtEndRowId,
      clearCaretAtEndRow: (taskId) => setCaretAtEndRowId((cur) => (cur === taskId ? null : cur)),
      isMutationPending: (taskId) =>
        (indentTask.isPending && indentTask.variables === taskId) ||
        (outdentTask.isPending && outdentTask.variables === taskId),
    }),
    [
      focus,
      indentTask,
      outdentTask,
      attachTrailOperation,
      updateTaskMut,
      createNewTask,
      reorderTaskMut,
      projectId,
      allTasks,
      visibleTasks,
      performBuildModeDelete,
      pristineNewRowId,
      caretAtEndRowId,
      createTaskMut,
      sprintsById,
      setScheduleActionToast,
      actRow,
      recordAct,
      displayOptions.enterCreatesRow,
      readOnly,
    ],
  );

  // Paste-many (#2724): spreadsheet rows pasted into the outline, hierarchy
  // read from leading indentation. Scoped to the row the author is sitting on
  // — same "sibling, same depth" target `insertBelow` uses for Enter.
  const pasteMany = usePasteMany({
    projectId,
    resourcePool: resourcePool ?? [],
    allTasks,
    focusedRowId: focus.state.rowId,
    onFocusRow: focus.focusRow,
    // Mirrors the server's `can_user_write_estimates`: PM_ONLY needs Project Manager or above.
    canWriteEstimates:
      projectDetail?.estimation_mode !== 'pm_only' ||
      (currentRole !== null && currentRole >= ROLE_ADMIN),
  });

  // Pulse trigger for the most recently inserted milestone (#340). Cleared
  // automatically by MilestonePulseOverlay after 1.5 s.
  const [pulsingMilestoneId, setPulsingMilestoneId] = useState<string | null>(null);
  const [pulsingMilestoneAt, setPulsingMilestoneAt] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });

  // View-scoped keyboard bindings (#340 + A1's `?` migration).
  // Parent inference uses build-mode focus when active, otherwise the row the
  // user clicked (selectedTaskId). Either way the new row lands inside the
  // nearest enclosing summary so "+ Item / + Milestone under the highlighted
  // phase" matches user intent rather than always appending at root.
  const buildModeFocusedRowId = focus.state.rowId;
  const inferredParentId = useMemo(
    () => inferNearestSummaryParent(buildModeFocusedRowId ?? selectedTaskId, visibleTasks),
    [buildModeFocusedRowId, selectedTaskId, visibleTasks],
  );
  const inferredParentName = useMemo(
    () =>
      inferredParentId ? (allTasks.find((t) => t.id === inferredParentId)?.name ?? null) : null,
    [inferredParentId, allTasks],
  );

  // ── The three insert affordances (#2957) ────────────────────────────────
  //
  // Each lands where its OWN position implies, and none of them shares a
  // handler with another — that sharing is the bug this issue exists to undo.
  // The row-edge `+` (in `TaskListRow`) inserts below that row at that row's
  // depth. The toolbar does the cursor's bidding and SAYS SO. The footer sits
  // at the end of the plan and appends at the end, at the top level.
  //
  // `insertTarget` is derived from the focus state, and the toolbar both
  // renders its sentence and activates it — one derivation, so the statement
  // cannot drift away from the mutation it describes.
  const insertTarget = useMemo(
    () =>
      deriveInsertTarget(
        buildModeActive ? focus.state.rowId : null,
        // `allTasks`, not `visibleTasks`: where a create lands is a property of
        // the tree, and `insertBelow` resolves the parent against `allTasks`
        // too. Deriving the sentence from the filtered list would let a Display
        // filter change what the toolbar claims without changing what it does.
        allTasks,
        (taskId) => taskId === pristineNewRowId,
      ),
    [buildModeActive, focus.state.rowId, allTasks, pristineNewRowId],
  );

  /**
   * The toolbar's `+ Item`. Three outcomes, each matching what the toolbar
   * states beside the button:
   *
   * - a named row is focused → a sibling directly after it, same depth. This is
   *   the pointer twin of `⏎`, which is what the sentence names.
   * - the focused row has no name yet → the button is disabled, because `⏎`
   *   there *saves* rather than inserts (`EditableCell`'s `emptyIsNoop`) and a
   *   button that claimed otherwise would stack a second blank row behind the
   *   first. The statement beside it says so.
   * - nothing focused → there is no row to land after, so the create form opens
   *   and the parent gets chosen explicitly. Appending at the end here would
   *   duplicate the footer, which is precisely the collapse being undone.
   */
  const handleToolbarAddTask = useCallback(() => {
    if (readOnly) return;
    if (insertTarget.kind === 'after') {
      buildModeApi.insertBelow(insertTarget.taskId);
      return;
    }
    // `unnamed` never reaches here — the button is disabled in that state, and
    // an early return rather than a fallthrough is what keeps a future caller
    // from quietly getting the `none` behavior for a state that means the
    // opposite.
    if (insertTarget.kind === 'unnamed') return;
    setShowAddForm((v) => !v);
  }, [readOnly, insertTarget, buildModeApi]);

  /**
   * The footer's "Add an item at the end". `parent_id: null` unconditionally —
   * top level, regardless of what is selected — because the end of the plan is
   * not inside anything, and the server appends a new root task after the last
   * one. Deliberately ignores `inferredParentId`: honoring the cursor from a
   * control at the foot of the list is the exact behavior #2957 removes.
   */
  const handleAppendTaskAtEnd = useCallback(() => {
    if (!projectId || readOnly) return;
    // No anchor row: the end of the plan is not inside anything, so the sentence
    // names the level rather than a neighbour it would have to invent.
    createNewTask(null, undefined, insertSentence('end', null));
  }, [projectId, readOnly, createNewTask]);

  // Open the milestone-create dialog. The dialog handles the actual POST and
  // calls handleMilestoneCreated via TaskFormModal's onCreated callback once
  // the milestone is in the cache, which is when the pulse/announce should
  // run. Keeping that side-effect path off the eager-create path means it
  // stays correct regardless of which date or parent the user picks.
  const handleAddMilestone = useCallback(() => {
    if (!projectId || readOnly) return;
    setShowAddMilestone(true);
  }, [projectId, readOnly]);

  // Fired by TaskFormModal.onCreated after a milestone is successfully saved.
  // Replays the pre-#240 side effects: pulse the diamond on the canvas and
  // announce the insertion to the aria-live region. The new task is already
  // in the React Query cache (createTask invalidates `tasks` on success), so
  // we look up the saved task by id to read its actual planned_start — the
  // user may have picked a date other than today.
  const handleMilestoneCreated = useCallback(
    (taskId: string) => {
      const created = allTasks.find((t) => t.id === taskId);
      const dateIso = created?.plannedStart ?? new Date().toISOString().slice(0, 10);
      if (ariaLiveRef.current) {
        ariaLiveRef.current.textContent = `Milestone ${created?.name || 'untitled'} inserted at ${fmtUtcMedium(dateIso)}`;
      }
      if (scheduleScales) {
        const x = dateToLeft(dateIso, scheduleScales);
        const rowIdx = visibleTasks.findIndex((t) => t.id === taskId);
        const idx = rowIdx >= 0 ? rowIdx : visibleTasks.length;
        const y = CHART_HEADER_HEIGHT + idx * rowHeight + rowHeight / 2;
        // The second of the two identical dead guards (see runTaskHashDeepLink).
        // `dateToLeft` cannot throw — it is arithmetic, and an unparseable date
        // yields NaN — so the catch never fired and NaN reached the style prop,
        // where CSSOM drops the declaration and the rings paint at the container
        // origin rather than on the diamond. Guarding the value skips the move
        // instead; the pulse still fires (setPulsingMilestoneId is outside this
        // block, unchanged), just at the last known-good position.
        if (Number.isFinite(x)) {
          setPulsingMilestoneAt({ x, y });
        }
      }
      setPulsingMilestoneId(taskId);
      if (buildModeActive) {
        focus.focusRow(taskId);
      }
    },
    [allTasks, scheduleScales, visibleTasks, buildModeActive, focus, rowHeight],
  );

  // "+ Phase" (epic #1752, issue #1754, ADR-0293): the create-empty-then-nest
  // flow decided in ux-design. A phase is emergent — it becomes true only once
  // the row has a structural (non-subtask) child — so a freshly inserted
  // summary row is a "phase-in-waiting" until then. Track those ids for this
  // session (sessionStorage, project-scoped) so the row can render the ghost
  // "Add first item to this phase" affordance; a reload before adding a child
  // just shows a normal (legitimately childless) row — no functional loss,
  // per the ux-design decision that an empty phase-in-waiting persists fine.
  /**
   * What Group / Ungroup last did (#2955), or null.
   *
   * Session state rather than derived from the mutation, because the notice has to
   * outlive `groupTasksMut`'s settled data — a second act, a refetch, or a React Query
   * garbage-collect would otherwise take the explanation away while the user is still
   * looking at the phase it explains. Cleared by the next act and by the close button.
   */
  const [groupOutcome, setGroupOutcome] = useState<GroupingOutcome | null>(null);
  // One dismissible hint in the band under the plan at a time (#5358).
  const bottomHint = selectBottomHint({
    groupOutcome: hasEditRights && groupOutcome !== null,
    conversion: hasEditRights && conversionPending,
    coach: !isDemoReadOnly && shouldRenderCoachBar({ ...canvasTeaching, focusMode: 'NoSelection' }),
  });

  const phaseInWaitingKey = projectId ? `trueppm.schedule.phaseInWaiting.${projectId}` : null;
  const [phaseInWaitingIds, setPhaseInWaitingIds] = useState<Set<string>>(() => {
    if (!phaseInWaitingKey) return new Set();
    try {
      const raw = window.sessionStorage.getItem(phaseInWaitingKey);
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });

  useEffect(() => {
    if (!phaseInWaitingKey) return;
    try {
      window.sessionStorage.setItem(
        phaseInWaitingKey,
        JSON.stringify(Array.from(phaseInWaitingIds)),
      );
    } catch {
      // sessionStorage may be disabled — in-memory state still governs the hint.
    }
  }, [phaseInWaitingKey, phaseInWaitingIds]);

  // Drop an id once it becomes a real phase (gained a structural child) or was
  // deleted — keeps the persisted set from growing unbounded across a session.
  //
  // Gated on `rawTasks`, not on `allTasks` (#3213). `allTasks` is `rawTasks ?? []`,
  // which says the same thing for "the query has not answered yet" as for "it
  // answered, and there are no tasks" — and this effect's whole job is deletion, so
  // it cannot afford to confuse the two. Its hooks run on the FIRST commit, long
  // before the loading early-return below and long before the query settles, so on a
  // cold load every persisted id looks deleted. Worse, the persist effect above then
  // writes the emptied set back to sessionStorage, and the re-run once tasks arrive
  // finds `size === 0` and returns — the session-scoped memory that exists to survive
  // a reload does not survive one.
  useEffect(() => {
    if (phaseInWaitingIds.size === 0) return;
    if (!rawTasks) return;
    setPhaseInWaitingIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of prev) {
        const t = allTasks.find((x) => x.id === id);
        if (!t || isPhaseTask(t, allTasks)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTasks]);

  // Rows still awaiting their first structural child — the set the row
  // renders the ghost affordance from (already filtered to "still waiting",
  // so TaskListRow only needs a plain `.has(id)` check).
  //
  // **Two producers since #2955, and the second is now the main one.** The client set
  // above records "the user made this row intending it to be a phase" — a marker that
  // existed because nothing on the server said so. `+ Phase` no longer writes to it
  // (it now creates the phase *with* its first task, so there is never a moment of
  // waiting), which would have left the whole affordance unreachable. But the state it
  // describes is still real and is reached a different way: delete the last task out of
  // a grouped phase and the container stays a container — `structure_role` is
  // *declared* on a grouped phase (`auto_container: false`, #2950), so losing its last
  // child does not silently demote it back to work. That is a phase-in-waiting, and
  // now it is a **server fact** rather than something the client had to remember.
  const visiblePhaseInWaitingIds = useMemo(() => {
    const out = new Set<string>();
    for (const id of phaseInWaitingIds) {
      const t = allTasks.find((x) => x.id === id);
      if (t && !isPhaseTask(t, allTasks)) out.add(id);
    }
    for (const t of allTasks) {
      if (t.structureRole === 'container' && !t.isSubtask && !isPhaseTask(t, allTasks)) {
        out.add(t.id);
      }
    }
    return out;
  }, [phaseInWaitingIds, allTasks]);

  // The row's inline rename input (TaskListRow's local `isEditing`, the
  // always-available "double-click to rename" path) is what actually drops a
  // freshly created row into edit mode on mobile, where build mode is not
  // active — `focus.enterCellEdit` below only does anything when the
  // `BuildModeProvider` is mounted (buildModeActive, i.e. desktop).
  // Tracking one pending id here (rather than relying on focus.enterCellEdit
  // alone) is what makes "+ Phase" work on mobile too, not just on desktop.
  // Cleared as soon as the matching row consumes it so scrolling a
  // virtualized row back into view can never re-trigger edit mode.
  const [pendingAutoEditId, setPendingAutoEditId] = useState<string | null>(null);

  /**
   * The row `⌘⌥P` acts on, when the gesture has one to adopt (#2951).
   *
   * The design's sentence is "type *Mobilization*, press the key — that commits the
   * parent as a container and opens its first child". The earlier ruling settled which
   * key is NOT used (`⇥`, because Tab-as-indent is the WCAG 2.1.2 keyboard trap fixed in
   * #2192), but it assumed the gesture *was* indent. It is not: `⌥→` means "move this
   * row under the row above", which makes the row ABOVE the phase — not the row you just
   * typed. Overloading it on a row-state predicate would give one key two acts
   * distinguished only by which row is focused, which is rule 329's trap.
   *
   * So the gesture rides the control that already produces this outcome. `⌘⌥P` gains a
   * subject: with a leaf focused it gives **that** row its first child; with nothing
   * focused it keeps making a fresh phase at the insertion point.
   *
   * A summary is excluded because it is already a container (there is no transition to
   * make), and a milestone because a zero-duration gate cannot host children.
   */
  const phaseAdoptionTarget = useMemo(() => {
    const focusedId = focus.state.rowId;
    if (!focusedId) return null;
    const row = allTasks.find((t) => t.id === focusedId);
    if (!row || row.isSummary || row.isSubtask || row.isMilestone) return null;
    return row;
  }, [allTasks, focus.state.rowId]);

  const handleAddPhase = useCallback(() => {
    if (!projectId || readOnly) return;

    // ── The gesture: adopt the focused row as the container (#2951) ──────────
    //
    // ONE `tasks/bulk` call, not the create-then-wrap pair below. A single `create`
    // naming the focused row as parent is all it takes: the server declares that parent
    // a container on the same write (`sync_structure_shadow_values`, wired into the bulk
    // path in #3036), so there is no moment at which an empty container exists and no
    // second round trip in which the wrap could fail. The batch's `operation_id` is one
    // ledger row, so `⌘Z` reverses the whole thing in one step.
    //
    // This is why the endpoint had to be fixed first: before #3036 the bulk path left a
    // parent `structure_role='work'` with children, so the gesture would have shipped
    // the exact artifact epic #2946 exists to remove, through the epic's own feature.
    if (phaseAdoptionTarget) {
      const target = phaseAdoptionTarget;
      const childId = crypto.randomUUID();
      bulkCreateTasksMut.mutate(
        [
          {
            op: 'create',
            id: childId,
            data: { name: ROW_VOCABULARY.minted.newRow, duration: 1, parent_id: target.id },
          },
        ],
        {
          onSuccess: (data: TaskBulkResponse) => {
            // The batch is 207: a create can be rejected per row while the request
            // succeeds. Treat "nothing applied" as the failure it is rather than
            // reporting a phase that was never made.
            if (data.applied.length === 0) {
              setScheduleActionToast({
                message: `Couldn't add a task under ${target.name} — try again.`,
              });
              return;
            }
            const entryId = recordAct(adoptedPhaseSentence({ name: target.name }));
            if (entryId !== null && data.operation_id) {
              attachTrailOperation(entryId, data.operation_id);
            }
            // The CHILD, not the phase: the phase already has the name the user typed,
            // and the row that still needs one is the task now sitting inside it. This
            // is the opposite of `+ Phase` below, where the container is the unnamed one.
            focus.focusRow(childId);
            focus.enterCellEdit(childId, 'name');
            if (!buildModeActive) setPendingAutoEditId(childId);
          },
          onError: (error) =>
            setScheduleActionToast({
              message:
                linkRefusalMessage(error) ??
                `Couldn't add a task under ${target.name} — try again.`,
              durationMs: LINK_REFUSAL_TOAST_MS,
            }),
        },
      );
      return;
    }

    // Same insertion point as "+ Item" / "+ Milestone" (inferredParentId) — a
    // phase can itself nest inside another phase. Non-blank placeholder name
    // (mirrors handleAddFirstTask below): the API rejects a blank name at
    // create, so the row opens straight into cell-edit for the user to
    // overwrite.
    //
    // "Untitled phase", not "New phase" (#2952 vocabulary lock). The word is
    // transient — the row opens select-all in cell-edit — but if the user
    // abandons the edit it becomes a real committed name, and "Untitled" reads
    // as the state it is rather than as a name someone might mistake for their
    // own.
    //
    // **Create the task, then wrap it** (#2955). The design's rule for this button is
    // that it "never leaves an empty phase behind", and the obvious reading —
    // create the phase, then create a child under it — has exactly the failure it
    // forbids: if the second create fails, an empty phase is what is left. Inverting
    // it makes the bad case benign (one ordinary task, at the insertion point the
    // user asked for) and the good case better: `tasks/group/` mints a *declared*
    // container (`structure_role=container`, #2950) rather than a row that drifted
    // into container-ness, and it writes ONE ledger row — so ⌘Z reverses the whole
    // thing in a single step instead of unwinding two creates that were never
    // recorded as anything.
    createTaskMut.mutate(
      { name: ROW_VOCABULARY.minted.newRow, duration: 1, parent_id: inferredParentId },
      {
        onError: (error) =>
          toast.error(
            linkRefusalMessage(error) ?? "Couldn't add a phase — try again.",
            LINK_REFUSAL_TOAST_MS,
          ),
        onSuccess: (created) => {
          groupTasksMut.mutate(
            { taskIds: [created.id], name: ROW_VOCABULARY.minted.newPhase },
            {
              onSuccess: (data) => {
                const outcome = describeGroupOutcome(data);
                setGroupOutcome(outcome);
                const entryId = recordAct(
                  flattenOutcome(outcome),
                  groupSentence(data.grouped_ids.length, data.left_alone.length),
                );
                if (entryId !== null) attachTrailOperation(entryId, data.operation_id);
                // The phase, not the task inside it: the button said "Phase", and the
                // design names the phase last precisely because naming it is the one
                // decision the user still owes.
                focus.focusRow(data.container.id);
                focus.enterCellEdit(data.container.id, 'name');
                if (!buildModeActive) setPendingAutoEditId(data.container.id);
              },
              onError: (error) => {
                // The task exists and is fine; only the wrap failed. Say so rather
                // than letting a row appear at the bottom with no explanation.
                setScheduleActionToast({
                  message:
                    error instanceof TaskGroupingRefused
                      ? describeGroupingRefusal(error.refusal)
                      : 'Added the task, but couldn’t wrap it in a phase.',
                });
                focus.focusRow(created.id);
                focus.enterCellEdit(created.id, 'name');
              },
            },
          );
        },
      },
    );
  }, [
    projectId,
    readOnly,
    createTaskMut,
    groupTasksMut,
    inferredParentId,
    focus,
    buildModeActive,
    recordAct,
    attachTrailOperation,
    setScheduleActionToast,
    phaseAdoptionTarget,
    bulkCreateTasksMut,
  ]);

  /**
   * ⌥⌘G — put a phase around the selected rows (#2955).
   *
   * The selection goes to the server as-is. Its two rules — drop any row whose own
   * ancestor is also selected, then group on the parent shared by most of the rest —
   * are applied there and reported back in `left_alone`, and this handler renders that
   * report rather than predicting it. Mirroring the rules here to pre-filter the
   * request would put a second implementation of the selection semantics in the client,
   * which is web rule 301's failure mode with the worst possible payload: a confident,
   * wrong account of what the user's plan now looks like.
   */
  const handleGroupRows = useCallback(() => {
    if (!projectId) return;
    if (isSlim) {
      setScheduleActionToast({ message: TASKS_LOADING_REFUSAL });
      return;
    }
    if (readOnly) {
      // The two states web rule 302 keeps apart. An editor who chose Read has a gesture
      // to explain and one key back, so the refusal explains itself; a user with no
      // rights was never offered the buttons, so there is nothing to explain and the
      // guard stays silent.
      if (hasEditRights) {
        setScheduleActionToast({
          message: `Read mode — press ${formatChord('alt+a')} to author, then group.`,
        });
      }
      return;
    }
    const target = deriveGroupTarget(
      focus.state.selectedIds,
      focus.state.rowId,
      visibleTasks.map((t) => t.id),
    );
    if (target.blocked !== null) {
      // Stated, never silent (web rule 311(c)) — a chord that does nothing teaches the
      // user the product is broken.
      if (ariaLiveRef.current) ariaLiveRef.current.textContent = describeGroupRefusal(target);
      setScheduleActionToast({ message: describeGroupRefusal(target) });
      return;
    }
    groupTasksMut.mutate(
      // No name: the design names the phase LAST. The server mints its placeholder and
      // the name cell opens below, so the user types over it rather than being asked
      // for a name before they can see what they wrapped.
      { taskIds: target.taskIds },
      {
        onSuccess: (data) => {
          const outcome = describeGroupOutcome(data);
          setGroupOutcome(outcome);
          // Full sentence to the live region, short one to the trail — same act, two
          // lengths, one call site. See `recordAct`.
          const entryId = recordAct(
            flattenOutcome(outcome),
            groupSentence(data.grouped_ids.length, data.left_alone.length),
          );
          if (entryId !== null) attachTrailOperation(entryId, data.operation_id);
          focus.focusRow(data.container.id);
          focus.enterCellEdit(data.container.id, 'name');
        },
        onError: (error) => {
          setScheduleActionToast({
            message:
              error instanceof TaskGroupingRefused
                ? describeGroupingRefusal(error.refusal)
                : 'Couldn’t group those rows. Nothing changed.',
          });
        },
      },
    );
  }, [
    projectId,
    readOnly,
    focus,
    visibleTasks,
    groupTasksMut,
    hasEditRights,
    recordAct,
    attachTrailOperation,
    setScheduleActionToast,
    isSlim,
  ]);

  /**
   * ⌥⇧⌘G — dissolve the focused phase, lifting its rows one level (#2955).
   *
   * Its own key rather than a reuse of ⌥← on purpose: outdenting *one* row moves that
   * row and leaves the phase standing; dissolving a phase removes the wrapper and moves
   * everything it held. Those are different acts with different consequences, and one
   * keystroke that meant either depending on what happened to be focused would be the
   * "same gesture, two meanings" defect web rule 311 is about.
   */
  const handleUngroupRow = useCallback(() => {
    if (!projectId) return;
    if (isSlim) {
      setScheduleActionToast({ message: TASKS_LOADING_REFUSAL });
      return;
    }
    if (readOnly) {
      // Same split as `handleGroupRows` (web rule 302).
      if (hasEditRights) {
        setScheduleActionToast({
          message: `Read mode — press ${formatChord('alt+a')} to author, then ungroup.`,
        });
      }
      return;
    }
    const rowId = focus.state.rowId;
    const row = rowId ? (allTasks.find((t) => t.id === rowId) ?? null) : null;
    const target = deriveUngroupTarget(
      row ? { id: row.id, name: row.name } : null,
      row ? isPhaseTask(row, allTasks) : false,
    );
    if (target.blocked !== null || target.taskId === null) {
      const sentence = describeUngroupRefusal(target);
      if (ariaLiveRef.current) ariaLiveRef.current.textContent = sentence;
      setScheduleActionToast({ message: sentence });
      return;
    }
    const containerName = target.containerName;
    ungroupTasksMut.mutate(target.taskId, {
      onSuccess: (data) => {
        const outcome = describeUngroupOutcome(data, containerName);
        setGroupOutcome(outcome);
        const entryId = recordAct(
          flattenOutcome(outcome),
          ungroupSentence({ name: containerName }, data.lifted_ids.length),
        );
        if (entryId !== null) attachTrailOperation(entryId, data.operation_id);
        // Focus the first row that came up a level, so the cursor lands on the work
        // rather than on a wrapper that no longer exists.
        const first = data.lifted_ids[0];
        if (first) focus.focusRow(first);
        else focus.clear();
      },
      onError: (error) => {
        setScheduleActionToast({
          message:
            error instanceof TaskGroupingRefused
              ? describeGroupingRefusal(error.refusal)
              : 'Couldn’t ungroup that phase. Nothing changed.',
        });
      },
    });
  }, [
    projectId,
    readOnly,
    focus,
    allTasks,
    ungroupTasksMut,
    hasEditRights,
    recordAct,
    attachTrailOperation,
    setScheduleActionToast,
    isSlim,
  ]);

  /**
   * What the two toolbar buttons would act on right now.
   *
   * One derivation shared by the button, its description and the keybinding (web rule
   * 316): a second copy of "what would this act on" drifts into a control that offers
   * an act the keystroke does not perform.
   */
  const groupTarget = useMemo(
    () =>
      deriveGroupTarget(
        focus.state.selectedIds,
        focus.state.rowId,
        visibleTasks.map((t) => t.id),
      ),
    [focus.state.selectedIds, focus.state.rowId, visibleTasks],
  );
  const ungroupTarget = useMemo(() => {
    const rowId = focus.state.rowId;
    const row = rowId ? (allTasks.find((t) => t.id === rowId) ?? null) : null;
    return deriveUngroupTarget(
      row ? { id: row.id, name: row.name } : null,
      row ? isPhaseTask(row, allTasks) : false,
    );
  }, [focus.state.rowId, allTasks]);

  // Ghost "⊕ Add first item to this phase" affordance (phase-in-waiting hint,
  // TaskListRow). Creates a structural (is_subtask: false, the default)
  // child nested one WBS level under the phase row — the first such child is
  // what flips `isPhaseTask` true and retires the hint.
  const handleAddPhaseFirstChild = useCallback(
    (phaseTaskId: string) => {
      if (!projectId) return;
      createTaskMut.mutate(
        { name: ROW_VOCABULARY.minted.newRow, duration: 1, parent_id: phaseTaskId },
        {
          onSuccess: (data) => {
            focus.focusRow(data.id);
            focus.enterCellEdit(data.id, 'name');
            if (!buildModeActive) setPendingAutoEditId(data.id);
            // Structurally the same act as `⌘⏎` — a first child nested under a phase
            // — reached by a different affordance, so it says the same thing (#3018).
            // This path does not go through `createNewTask`, which is exactly why it
            // was missed: the required-`sentence` argument only binds that helper's
            // callers, so a direct `createTaskMut.mutate` sits outside the guard.
            recordAct(insertSentence('child', actRow(phaseTaskId)), undefined, false);
          },
          onError: (error) =>
            toast.error(
              linkRefusalMessage(error) ?? "Couldn't add a task to that phase — try again.",
              LINK_REFUSAL_TOAST_MS,
            ),
        },
      );
    },
    [projectId, createTaskMut, focus, buildModeActive, recordAct, actRow],
  );

  // `?author=task|milestone` deep link (#2952, design case 18). The demotion of
  // the seven creation surfaces: each stays an entry point and each lands HERE,
  // with the caret in a new row, instead of owning its own modal form.
  //
  // One-shot via a ref for the same reason `?import=csv` and
  // `?templateApplication=` are: without it, a refresh — or a back-navigation
  // after the user has already named the row — creates a SECOND row. That is
  // worse than the reopened-dialog case those two guard against, because this
  // param's effect is a write.
  //
  // Waits for `readOnly` to be decided rather than guessing. `readOnly` is
  // derived from a role query that has not resolved on first paint, so acting
  // immediately would create nothing for an editor and silently swallow the
  // link. Deciding late is correct; deciding wrong is not.
  const authorParamConsumedRef = useRef(false);
  const [authorParamSpent, setAuthorParamSpent] = useState(false);
  useEffect(() => {
    if (authorParamConsumedRef.current) return;
    const intent: AuthorIntent | null = parseAuthorIntent(searchParams.get(AUTHOR_PARAM));
    if (!intent) return;
    // Gate on `isLoading`/`isError`, NOT on `currentRole === null`. The two are
    // different questions and only one of them means "wait": a NON-MEMBER also
    // has a null role, forever, so gating on the value would leave `?author=`
    // in their URL permanently, re-arming on every navigation. A failed role
    // read is not a permission verdict either (#2909, #2961) — `retry: false`
    // means an editor's blipped request would otherwise settle to `isLoading:
    // false` and get read as "resolved: read-only", silently spending the
    // param and creating nothing. Leaving it unconsumed on error costs one
    // fresh attempt on the next mount instead of losing the link outright.
    if (roleLoading || roleError) return; // unsettled — decide, don't guess
    authorParamConsumedRef.current = true;
    // Spend the param either way — including when the answer is "you may not
    // author here". A link that resolved to a refusal must not sit in the URL
    // looking like it might still work.
    setAuthorParamSpent(true);
    if (readOnly) return;
    if (intent === 'milestone') {
      setShowAddMilestone(true);
      return;
    }
    // `under` when the caller named a container, otherwise the outline's own
    // insertion point — the shell's context-free "+ New task" states intent, it
    // does not override where a row belongs.
    const authorParentId = searchParams.get(AUTHOR_PARENT_PARAM) ?? inferredParentId;
    // A link that arrives from the shell creates a row the user did not watch land,
    // so it needs the sentence at least as much as a keystroke does (#3018).
    //
    // Resolved against `allTasks`, and the sentence falls back to the anchorless form
    // when the lookup MISSES. `actRow` returns `{ name: '' }` for an id it cannot find,
    // which reads as "under Untitled" — and the two ways to miss here are both live: a
    // stale or foreign `?under=` id, and the tasks query not having resolved when the
    // role query settled. Naming a row that is not there is the one failure this
    // path cannot afford, since it is the only insert the user did not watch happen.
    const authorParent = authorParentId ? allTasks.find((t) => t.id === authorParentId) : undefined;
    createNewTask(
      authorParentId,
      undefined,
      authorParent
        ? insertSentence('child', { name: authorParent.name })
        : insertSentence('end', null),
    );
  }, [
    searchParams,
    roleLoading,
    roleError,
    readOnly,
    createNewTask,
    inferredParentId,
    setShowAddMilestone,
    allTasks,
  ]);

  // Strip in a LATER commit, and both keys in ONE updater. Two traps, both live:
  //
  //  * A `setSearchParams` issued from the same commit that consumed the param
  //    is silently lost. The display-filter mirror effect above writes
  //    focus/cp/crit/ms on the mount pass, and react-router resolves each
  //    updater's `prev` from the live location rather than from a queue — so
  //    within one commit the later write wins outright and restores the
  //    pre-strip params, `author` included. This is the #2031 class, and
  //    `setSearchParam`'s "functional updaters compose" only holds across
  //    commits, not within one.
  //  * For the same reason, two `setSearchParam` calls for two keys in one
  //    commit lose the first. Hence one updater deleting both.
  useEffect(() => {
    if (!authorParamSpent) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete(AUTHOR_PARAM);
        next.delete(AUTHOR_PARENT_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [authorParamSpent, setSearchParams]);

  // Deep-link scroll + pulse (issue 734). The sprint→schedule bridge link
  // (AdvancingToMilestoneCard) navigates to `/projects/:id/schedule#task-{id}`.
  // On arrival, scroll the target task into view — horizontally to its date,
  // vertically to its row — and fire the milestone pulse so the one
  // cross-surface jump lands on a visibly highlighted diamond rather than an
  // arbitrary scroll position. Guarded by a ref so it fires once per hash and
  // only after the task tree + scales are ready (it re-attempts on the render
  // where they load, then latches).
  const handledHashRef = useRef<string | null>(null);
  useEffect(() => {
    runTaskHashDeepLink({
      hash,
      engine,
      scheduleScales,
      visibleTasks,
      allTasks,
      canvasScrollRef,
      handledHashRef,
      setPulsingMilestoneAt,
      setPulsingMilestoneId,
    });
  }, [hash, engine, scheduleScales, visibleTasks, allTasks]);

  // `?task=<id>` deep-link ⇄ open-drawer round-trip (issues #2031, #2232).
  // Notifications and My Work rows navigate to `/projects/:id/schedule?task=<id>`.
  // The LIVE query param — not just its mount-time value — is the source of
  // truth for the drawer: whenever it names a task that isn't the current
  // selection, open + scroll to it. Reading the live param (rather than a
  // captured mount ref) is what makes the link work when the user is ALREADY on
  // the schedule and clicks a notification for another task (#2232): the earlier
  // mount-ref version never re-consumed the new param, and the mirror below then
  // stripped it back to a bare `/schedule`.
  const taskParam = searchParams.get('task') || null;
  // The id of the last `?task=` value we acted on. Keying the consume on this
  // (not just `param !== selection`) is what stops the effect from *reopening* a
  // task the user just closed: on close, `selectedTaskId` drops to null while
  // the URL param still reads `<id>` for one commit, so a bare disagreement
  // check would re-open it (#2232 regression the direct-mount test caught).
  const lastConsumedTaskParamRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    consumeTaskParam({
      taskParam,
      selectedTaskId,
      allTasks,
      lastConsumedTaskParamRef,
      setSelectedTaskId,
      expand,
      scrollToTask,
    });
  }, [taskParam, selectedTaskId, allTasks, setSelectedTaskId, expand, scrollToTask]);
  // Mirror an explicit drawer-selection change back into `?task=` so a refresh
  // or link-copy round-trips. Fire ONLY on a real selection transition (tracked
  // via a ref) — never on a navigation that merely changed `setSearchParams`
  // identity, which would strip a fresh deep-link param before the consume
  // effect above (possibly still waiting on the task tree) can open it (#2232).
  const mirroredSelectionRef = useRef(selectedTaskId);
  useEffect(() => {
    if (mirroredSelectionRef.current === selectedTaskId) return;
    mirroredSelectionRef.current = selectedTaskId;
    setSearchParam(setSearchParams, 'task', selectedTaskId);
  }, [selectedTaskId, setSearchParams]);

  // #2736. Anchored to the row's own DOM rect so the popover opens beside what
  // it is about to classify; falls back to the viewport's top-left quadrant
  // when the row is virtualized out (⌘⇧M can fire on a row scrolled off-screen).
  // The anchor is this surface's half of the popover — the backlog computes its
  // own, because its cards are never virtualized out (#3035).
  const { open: openClassify } = classify;
  const handleClassifyRequest = useCallback(
    (taskId: string) => {
      if (isSlim) {
        setScheduleActionToast({ message: TASKS_LOADING_REFUSAL });
        return;
      }
      const row = document.querySelector<HTMLElement>(`[data-row-id="${taskId}"]`);
      const rect = row?.getBoundingClientRect();
      openClassify(taskId, rect ? { x: rect.left + 24, y: rect.bottom + 4 } : { x: 120, y: 160 });
    },
    [openClassify, isSlim, setScheduleActionToast],
  );

  // ⌘⇧K bulk-edit sheet (#2756 pt.2, ADR-0810) — acts on exactly the rows
  // #2727's selection holds, never their descendants (that scope is ⌘⇧M).
  const bulkEdit = useBulkEdit({
    projectId,
    focus,
    visibleTasks,
    // The sheet seeds from whole rows, which a slim bootstrap is not (#3382).
    readOnly: readOnly || isSlim,
    focusRowById: focusRowByIdSoon,
  });

  /**
   * A Next-strip chip selects the rows it counts (#3086). The order is
   * load-bearing: a row in a collapsed phase or behind a filter is not in the outline, and
   * `focusRow` clears a selection while `selectIds` needs a focused row. It opens no
   * editor, so read-only viewers can use it too.
   */
  const handleSelectFlagged = useCallback(
    (taskIds: string[]) => {
      const ancestors = ancestorIdsOf(allTasks, taskIds);
      if (ancestors.length > 0) expand(ancestors);
      // Nor may a selection hold a row folded into its recurring series.
      const wanted = new Set(taskIds);
      openRecurring(
        allTasks.flatMap((t) =>
          wanted.has(t.id) && t.recurrenceTemplateId ? [t.recurrenceTemplateId] : [],
        ),
      );
      const filtersWereActive = rowsAreHidden;
      if (filtersWereActive) showHiddenRows();
      focus.focusRow(taskIds[0]);
      focus.selectIds(taskIds);
      scrollToTask(taskIds[0]);
      if (ariaLiveRef.current) {
        const selected = `${taskIds.length} ${taskIds.length === 1 ? 'row' : 'rows'} selected.`;
        ariaLiveRef.current.textContent = filtersWereActive
          ? `Render filters cleared. ${selected}`
          : selected;
      }
    },
    [allTasks, expand, openRecurring, rowsAreHidden, showHiddenRows, focus, scrollToTask],
  );

  /**
   * F7 / ⇧F7: walk to the next task the Unscheduled strip counts, and say which half it
   * is in. Moves focus only, so a viewer has it too. A task inside a collapsed phase is
   * disclosed first; one hidden by a filter cannot be, so the walk says why it stayed put.
   */
  const walkUndated = useCallback(
    (direction: 'forward' | 'backward') => {
      const stop = nextUndated(unscheduled, focus.state.rowId, direction);
      if (!stop) return;
      if (rowsAreHidden && !visibleTasks.some((t) => t.id === stop.id)) {
        setScheduleActionToast({
          message: `${stop.status}. A filter hides this task; clear it to go there.`,
        });
        return;
      }
      const ancestors = ancestorIdsOf(allTasks, [stop.id]);
      if (ancestors.length > 0) expand(ancestors);
      focus.focusRow(stop.id);
      useScheduleStore.getState().scrollToTask(stop.id);
      focusRowByIdSoon(stop.id);
      setScheduleActionToast({ message: stop.status });
    },
    [unscheduled, focus, rowsAreHidden, visibleTasks, allTasks, expand, setScheduleActionToast],
  );

  const keyBindings = useMemo<Record<string, (e: KeyboardEvent) => void>>(() => {
    const out: Record<string, (e: KeyboardEvent) => void> = {};
    out['mod+m'] = (e) => {
      if (!projectId || readOnly) return;
      e.preventDefault();
      handleAddMilestone();
    };
    // ⌥⌘P / Ctrl+Alt+P (#2955). Was ⌘P until this issue, which is the browser's Print
    // and which ADR-0627 already lists as reserved — the rebind hands Print back and
    // brings the three structure chords into one family (⌥⌘P phase, ⌥⌘G group,
    // ⌥⇧⌘G ungroup). `useScheduleKeyboard` resolves Alt+letter through `e.code`, so
    // macOS Option composition (⌥P → 'π') does not break the match (#2727).
    out['mod+alt+p'] = (e) => {
      if (!projectId || readOnly) return;
      e.preventDefault();
      handleAddPhase();
    };
    // Esc reverts the schedule to a chain-free state. Clears hover (#475),
    // turns off selection-driven focus mode (#131), and deselects the row
    // (which also closes the drawer if open). Drawer Esc has its own listener
    // that stopPropagation()s before the window-level handler — that path
    // is independently wired in onClose below so both routes clear hover.
    // Tell the engine directly too so the canvas doesn't have to wait two
    // React render cycles for the React-state → useEffect propagation to
    // reach `engine.setHoverChain`.
    //
    // Bail when a context menu is open in the DOM — the `BuildModeRowMenu`
    // has its own window-level Esc listener that closes the menu by setting
    // `menuAnchor=null`; running this handler in parallel races with that
    // close and leaves the menu visible (e2e/schedule-build-mode.spec.ts
    // regression). Let the menu close first; user can press Esc a second
    // time to clear hover / selection if needed.
    out['escape'] = () => {
      if (document.querySelector('[role="menu"][aria-label="Row actions"]')) return;
      setHoveredTaskId(null);
      clearPin();
      setFocusModeEnabled(false);
      setSelectedTaskId(null);
      engine?.setHoverChain(null);
      // The engine maintains its own `_selectedTaskIds` set (clicked bars get
      // the brand-primary selection ring on their connected dep arrows). React's
      // selectedTaskId is the Zustand store for the drawer; the engine's is
      // separate. Clear both so the canvas reverts fully.
      engine?.selectTask(null);
    };
    if (buildModeActive) {
      out['?'] = (e) => {
        e.preventDefault();
        // Closing is always allowed; opening is not while a modal dialog is up,
        // which would stack the list on it (same gate as useHelpShortcut).
        setCheatsheetOpen((open) => !open && !isModalOpen());
      };
      // Alt+A Author/Read toggle (#2727, ADR-0776 §5).
      out['alt+a'] = (e) => {
        e.preventDefault();
        // Stated, never silent (rule 311(c)). The pointer path announces itself
        // for free — focus sits on the `menuitemcheckbox` whose `aria-checked`
        // flips — but the chord had no feedback at all, and #3263 made that
        // acute rather than academic: merging the two pills lengthened the
        // pointer path, so the mode chip's own accessible name now routes people
        // HERE. Steering someone onto the one path with no confirmation, when
        // the consequence is that every authoring control silently goes
        // `disabled`, is the shape rule 311(c) exists to stop.
        const next = authorMode.mode === 'read' ? 'author' : 'read';
        // A baselined plan may ask first (#3748). Nothing is announced until
        // the mode actually changes — the confirm announces its own outcome.
        if (!requestAuthorToggle()) return;
        const said =
          next === 'read'
            ? 'Read mode. Edits are blocked.'
            : `${modeWord} mode. Edits are allowed.`;
        if (ariaLiveRef.current) ariaLiveRef.current.textContent = said;
        setScheduleActionToast({ message: said });
      };
      // ⌘⇧M / Ctrl+Shift+M (#2736): declare the hybrid split for the focused
      // row's subtree. Targets the FOCUSED row, not the multi-row selection:
      // the cascade endpoint takes one subtree root and resolves descendants
      // itself, so an arbitrary selection has no single root to name. The
      // popover's own "Cascade to descendants" toggle is the scope control.
      out['mod+shift+m'] = (e) => {
        if (readOnly) return;
        const rowId = focus.state.rowId;
        if (!rowId) return;
        e.preventDefault();
        handleClassifyRequest(rowId);
      };
      // ⌥⌘G / ⌥⇧⌘G (#2955): wrap the selection in a phase, and dissolve one.
      //
      // Build-mode only, and gated on `readOnly` inside the handler rather than here so
      // a refusal can still be *stated*: an editor who pressed the chord in Read mode
      // has a gesture to explain, and silence would read as the key being broken (web
      // rule 302 draws the other half of this line — a user with no rights never sees
      // the buttons and gets no explanation, because there was no offer to explain).
      out['mod+alt+g'] = (e) => {
        e.preventDefault();
        handleGroupRows();
      };
      out['mod+shift+alt+g'] = (e) => {
        e.preventDefault();
        handleUngroupRow();
      };
      // ⌘⇧K (#2756 pt.2): bulk-edit every selected row. Build-mode only — the
      // selection it acts on only exists there. `open` is a no-op with nothing
      // selected and nothing focused, so the key never opens an empty sheet.
      out['mod+shift+k'] = (e) => {
        if (readOnly) return;
        e.preventDefault();
        bulkEdit.open();
      };
      // F8 / Shift+F8 (#2727, ADR-0776 §3; extended by #2724): jump to the
      // next/previous visible row that needs attention — an unresolved
      // @owner token, a row nobody has given a duration (#2760), or (while a
      // paste-many receipt is showing) a row whose pasted owner was dropped (#3033).
      // No-op when nothing matches. Non-destructive — this only moves focus.
      const needsAttention = (task: Task) =>
        hasUnresolvedOwnerToken(task.name, resourcePool ?? []) ||
        rowNeedsPasteAttention(task, pasteMany.needsDurationIds, pasteMany.droppedOwnerIds);
      out['f8'] = (e) => {
        e.preventDefault();
        const target = findRowByPredicate(
          visibleTasks,
          focus.state.rowId,
          'forward',
          needsAttention,
        );
        if (!target) return;
        focus.focusRow(target.id);
        useScheduleStore.getState().scrollToTask(target.id);
        focusRowByIdSoon(target.id);
      };
      out['shift+f8'] = (e) => {
        e.preventDefault();
        const target = findRowByPredicate(
          visibleTasks,
          focus.state.rowId,
          'backward',
          needsAttention,
        );
        if (!target) return;
        focus.focusRow(target.id);
        useScheduleStore.getState().scrollToTask(target.id);
        focusRowByIdSoon(target.id);
      };
      // F7 / Shift+F7 (#2733): walk the tasks the Unscheduled strip counts.
      out['f7'] = (e) => {
        e.preventDefault();
        walkUndated('forward');
      };
      out['shift+f7'] = (e) => {
        e.preventDefault();
        walkUndated('backward');
      };
      // ⌘Z / Ctrl+Z (#2724): undo the most recent paste-many batch while its
      // receipt strip is still up. Claimed only while a receipt is showing —
      // otherwise this falls through to the browser's ordinary undo so a
      // build-mode session with no pending paste never loses that behavior.
      if (pasteMany.receipt) {
        // #3353: bound only when the server says this caller may reverse the batch.
        // `tasks/bulk/` is Member+ and `/paste-many-operations/{id}/undo/` is Admin+,
        // so binding it unconditionally taught a Member a chord that 403s — and the
        // strip advertises the chord in its own label, which is why omitting the
        // button without unbinding the key would still be a lie (rule 373(e)).
        //
        // `=== true`, not truthiness: raising a binding is an AFFORDANCE, so an
        // unresolved verdict defaults to withheld (rule 379).
        //
        // The false branch leaves `mod+z` UNBOUND rather than falling through to the
        // structural undo below. A receipt on screen is still the user's most recent
        // act; quietly reversing an earlier indent instead would be a different
        // destructive act under the same keystroke, which is the exact confusion the
        // claim registry exists to prevent (#2892).
        if (pasteMany.receipt.canUndo === true) {
          out['mod+z'] = (e) => {
            // Yield to a nearer claimant (#2892): the CSV import wizard renders as a
            // sibling of the receipt strip and binds ⌘Z to its own destructive undo.
            // Registration order and `preventDefault()` cannot arbitrate between two
            // listeners on different targets — the claim registry can.
            if (isUndoShortcutClaimed()) return;
            e.preventDefault();
            pasteMany.undo();
          };
        }
      } else {
        // Otherwise ⌘Z reverses the most recent structural act (ADR-0880, #2974).
        //
        // Ordered *after* the paste receipt deliberately: a receipt on screen is a
        // narrower, more recent claim on the same keystroke, and stealing it would
        // undo an indent while the user is looking at a paste they meant to reverse.
        //
        // `newestUndoableEntry` is the same derivation the trail popover's button
        // reads, so the key and the control can never target different acts (rule
        // 316). It returns null for an act with no ledger row — duplicate,
        // convert-to-milestone, single-row insert — and ⌘Z then falls through to the
        // browser rather than silently doing nothing to the outline. That fall-through
        // is the honest outcome — the whole point of #2974 is that an undo which quietly
        // fails to reverse something is worse than no undo at all.
        out['mod+z'] = (e) => {
          if (isUndoShortcutClaimed()) return;
          const entry = newestUndoableEntry(entriesForProject(useTrailStore.getState(), projectId));
          if (!entry?.operationId) return;
          e.preventDefault();
          undoStructuralAct(entry.id, entry.operationId);
        };
      }
    }
    // Continuous zoom shortcuts (#351). ⌘=/⌘- step geometrically through the
    // store (→ engine.setPxPerDay with viewport-center anchor, rule 80); ⌘0
    // fits the project (rule 126). Read pxPerDay fresh via getState so the
    // bindings don't churn on every wheel tick. preventDefault stops the
    // browser's native page zoom.
    out['mod+='] = (e) => {
      e.preventDefault();
      const { pxPerDay, setPxPerDay } = useScheduleStore.getState();
      setPxPerDay(pxPerDay * ZOOM_STEP_FACTOR);
    };
    out['mod+-'] = (e) => {
      e.preventDefault();
      const { pxPerDay, setPxPerDay } = useScheduleStore.getState();
      setPxPerDay(pxPerDay / ZOOM_STEP_FACTOR);
    };
    out['mod+0'] = (e) => {
      e.preventDefault();
      engine?.fitToProject();
    };
    return out;
  }, [
    modeWord,
    projectId,
    readOnly,
    undoStructuralAct,
    walkUndated,
    handleAddMilestone,
    handleAddPhase,
    handleGroupRows,
    handleUngroupRow,
    buildModeActive,
    authorMode.mode,
    requestAuthorToggle,
    setScheduleActionToast,
    focus,
    visibleTasks,
    resourcePool,
    engine,
    setSelectedTaskId,
    pasteMany,
    handleClassifyRequest,
    bulkEdit,
    clearPin,
  ]);
  useScheduleKeyboard(keyBindings);

  // While a paste or an outline act is the user's newest, `SeedBanner` must not also
  // reverse the whole template apply on ⌘Z (#2892). That holds even when the act has
  // no undo (duplicate, convert, a move still in flight, a paste this role cannot
  // reverse): ⌘Z then does nothing rather than reaching past it.
  const hasNewerAct = pasteMany.receipt !== null || newestStackEntry(trailEntries) !== null;
  const ownsActUndo = buildModeActive && hasNewerAct;
  useEffect(() => {
    if (ownsActUndo) return claimActUndo();
  }, [ownsActUndo]);

  // Paste-many (#2724): a multi-row clipboard paste while sitting on a row
  // (not mid cell-edit, which keeps its own single-value paste) is intercepted
  // and routed through usePasteMany instead of the browser default, which
  // would otherwise try to paste into whatever's focused — usually nothing,
  // since a row-focused element isn't itself editable.
  useEffect(() => {
    if (!buildModeActive || readOnly) return;
    const handlePasteEvent = (e: ClipboardEvent) => {
      if (focus.state.mode === 'CellEdit') return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!isMultiRowPaste(text)) return;
      e.preventDefault();
      pasteMany.handlePaste(text);
    };
    window.addEventListener('paste', handlePasteEvent);
    return () => window.removeEventListener('paste', handlePasteEvent);
  }, [buildModeActive, readOnly, focus.state.mode, pasteMany]);

  // In build mode the Schedule binds `?` to its own cheatsheet; claim `?` so the
  // global help hotkey (useHelpShortcut) yields here and the two never both open
  // (#2058). Outside build mode the Schedule has no `?` binding, so the global
  // modal remains reachable.
  useEffect(() => {
    if (!buildModeActive) return;
    return claimHelpShortcut();
  }, [buildModeActive]);

  // Blank project (#2733): commit the outline's live draft row. Unlike
  // handleAddFirstTask below this does NOT open the cell editor afterwards — the
  // draft input keeps the caret itself so a second row can be typed immediately,
  // and stealing focus into a freshly-created row's editor would interrupt that.
  //
  // The payload is `createNewTask`'s, minus the focus handoff (#2952): same
  // `duration: 1`, same `parent_id` from the outline's own insertion point, and
  // — the part that was actually missing — the same `onError`. Without it a
  // failed create on a blank project cleared the field and rendered nothing,
  // which on the one screen with no other rows is indistinguishable from having
  // typed nothing at all.
  const handleCommitDraftRow = useCallback(
    (name: string, opts?: { onError?: () => void }) => {
      if (!projectId || readOnly) return;
      createTaskMut.mutate(
        { name, duration: 1, parent_id: inferredParentId },
        {
          onSuccess: () => {
            // The blank-project draft row is an insert too, and on that screen it is
            // the ONLY act available — so a screen-reader user who types the first
            // task and presses ⏎ would otherwise get no confirmation that anything
            // happened at all (#3018). The parent comes from the outline's own
            // insertion point, which on a blank project is the root.
            const parent = inferredParentId
              ? allTasks.find((t) => t.id === inferredParentId)
              : undefined;
            recordAct(
              parent ? insertSentence('child', { name: parent.name }) : insertSentence('end', null),
              undefined,
              false,
            );
          },
          onError: (error) => {
            toast.error(
              linkRefusalMessage(error) ?? `Couldn't add "${name}" — try again.`,
              LINK_REFUSAL_TOAST_MS,
            );
            opts?.onError?.();
          },
        },
      );
    },
    [projectId, readOnly, createTaskMut, inferredParentId, recordAct, allTasks],
  );

  // The project's stated facts, shown beside the horizon so the ruler is legible
  // — gridlines with no named calendar behind them explain nothing (#2733).
  const blankProjectFacts = useMemo(
    () => ({
      startDate: projectDetail?.start_date ?? null,
      calendarName: projectDetail?.effective_calendar?.name ?? null,
      defaultMode: projectDetail?.effective_methodology ?? null,
      views: projectDetail?.default_view ? [projectDetail.default_view] : [],
    }),
    [projectDetail],
  );

  // Mobile owns its own error/loading/empty states inside MobileSchedule
  // (#1671), so these desktop-only early returns are skipped below md — the
  // mobile branch in `mainView` renders the phone skeleton/error instead.
  if (error && !isMobile) {
    // Shell v2 (#5106): the page-variant error says what the user lost (the schedule,
    // not "tasks") and names what still works, with a support code. A loaded
    // schedule the server cannot compute (a dependency loop) is a different state:
    // ScheduleFeasibilityBanner names the loop above the chart.
    if (shellV2) {
      return (
        <QueryErrorState
          variant="page"
          message="The schedule couldn't be computed."
          stillWorks="Your tasks, the board and any queued changes are unaffected."
          supportCode="SCHEDULE-LOAD"
          error={error}
          onRetry={() => window.location.reload()}
        />
      );
    }
    return <QueryErrorState message="Couldn't load tasks." />;
  }

  // A link that arrives with a filter waits for its answer, so the chart never paints at
  // full contrast and then dims.
  if (!rowsReady && !isMobile) {
    const skeleton = (
      <div
        role="status"
        className="flex h-full bg-neutral-surface"
        aria-busy="true"
        aria-label="Loading Schedule"
      >
        {/* Sized from the surface's own outline width (#2960) rather than a
            literal, so the skeleton does not jump sideways when the real panel
            lands — the Timeline's outline is ~268px, the Grid's ~600px. */}
        <div
          className="flex-shrink-0 border-r border-white/10 p-2 space-y-1"
          style={{ width: outlineWidth }}
        >
          {Array.from({ length: 8 }).map((_, i) => (
            <div
              key={i}
              aria-hidden="true"
              className="h-7 rounded-card motion-safe:animate-pulse bg-brand-primary/10"
            />
          ))}
        </div>
        {/* Shell v2 (#5106): the skeleton lays down the rows AND the today line first,
            so the page's two anchors are in place before the bars arrive. */}
        <div className="relative flex-1 bg-neutral-surface">
          {shellV2 && (
            <div
              aria-hidden="true"
              data-testid="schedule-skeleton-today"
              className="absolute inset-y-0 left-[20%] w-0.5 bg-brand-primary"
            />
          )}
        </div>
      </div>
    );
    if (filter.entries.length === 0) return skeleton;
    return (
      <div className="flex h-full flex-col">
        <div className="flex h-11 shrink-0 items-center border-b border-neutral-border bg-neutral-surface px-3">
          <FilterBar view={filter} compact />
        </div>
        <div className="min-h-0 flex-1">{skeleton}</div>
      </div>
    );
  }

  if (!canvasSupported && !isMobile) {
    return (
      <div className="flex flex-col h-full overflow-hidden">
        <div className="flex items-center justify-end px-4 h-10 border-b border-neutral-border bg-neutral-surface-raised flex-shrink-0">
          <ZoomControl onFit={() => engine?.fitToProject()} />
        </div>

        <div className="flex flex-1 overflow-hidden">
          {/* Deliberately the full Grid column set, not the active surface's
              profile (#2960): there is no canvas here to swap columns for, so
              `ScheduleFallbackTable` beside it is all the schedule this reader
              gets. Narrowing to WBS + Task because the stored view mode happens
              to say Timeline would take away the dates and leave nothing in
              their place. */}
          <TaskListPanel
            childCountById={childCountById}
            tasks={visibleTasks}
            scrollRef={taskListScrollRef}
            widths={widths}
            visible={visible}
            setWidth={setWidth}
            totalWidth={totalWidth}
            summaryIds={summaryIds}
            expandedIds={expandedIds}
            onToggle={toggleExpand}
            foldAll={foldAll}
            readOnly={readOnly}
          />
          <ScheduleFallbackTable tasks={visibleTasks} />
        </div>
      </div>
    );
  }

  // Horizontal anchor for canvas overlays (legend, unscheduled gutter, milestone
  // pulse) — the outline panel's width, or 0 where no panel is rendered (#2960).
  const panelWidth = schedulePanelWidth(outlineRendered, outlineWidth);

  // Wrapped in an IIFE (rather than assigned directly) so this block's own
  // conditionals are scored as their own function's cognitive complexity,
  // not folded into ScheduleView's. Produces the same JSX value either way —
  // no component-identity change, so this is not a render-time no-op the
  // way replacing it with a nested `function MainView()` would be (that
  // would give the subtree a new component type every render and force
  // React to remount it, losing scroll/focus/animation state).
  // v1 action parity under shell v2 (#5106, decided): every v1 act with no control of
  // its own in the v2 bar lives in the one overflow menu, under the same gates v1
  // uses. Deliberately NOT carried over: Focus mode, the canvas CP-only dim (v2's
  // "Critical only" filter is the critical-path view), task-name placement and
  // progress pills — v2 draws one fixed canvas vocabulary.
  const canAuthorV2 = hasEditRights && !readOnly;
  const sprintWindowsDrawn = drawsSprintWindows(sprintBands.length, chartPrefs.sprintBandsVisible);
  const undoTarget = newestUndoableEntry(trailEntries);
  const v2StructureExtras: V2ActionItem[] = canAuthorV2
    ? [
        // Ungroup acts on the outline's cursor row, which the phone list has not got.
        ...(isMobile
          ? []
          : [
              {
                label: 'Ungroup',
                onSelect: handleUngroupRow,
                disabled: ungroupTarget.blocked !== null || ungroupTasksMut.isPending,
              },
            ]),
        {
          label: 'Undo last change',
          shortcut: 'Meta+Z',
          disabled: undoTarget === null || undoStructuralMut.isPending,
          onSelect: () => {
            if (undoTarget?.operationId) undoStructuralAct(undoTarget.id, undoTarget.operationId);
          },
        },
        {
          label:
            bulkEdit.selectedTasks.length > 0
              ? `Edit ${countRows(bulkEdit.selectedTasks.length)}…`
              : 'Edit selection…',
          shortcut: 'Meta+Shift+K',
          disabled: bulkEdit.selectedTasks.length === 0,
          onSelect: bulkEdit.open,
        },
      ]
    : [];
  const v2ActionSections: V2ActionSection[] = [
    {
      heading: 'Add',
      position: 'start',
      items: canAuthorV2
        ? [
            {
              label: 'Add milestone',
              shortcut: 'Meta+M',
              onSelect: handleAddMilestone,
              disabled: createTaskMut.isPending,
            },
            { label: 'Add phase', onSelect: handleAddPhase, disabled: createTaskMut.isPending },
          ]
        : [],
    },
    {
      heading: 'Baselines',
      position: 'end',
      items: projectId
        ? [
            ...(canCaptureBaseline
              ? [{ label: 'Capture baseline', onSelect: () => setCaptureBaselineConfirmOpen(true) }]
              : []),
            { label: 'Baselines…', onSelect: () => setBaselineManagerOpen(true) },
            ...baselineMarkItems({
              shown: chartOptions.showBaselineBars,
              phone: isMobile,
              threshold: chartPrefs.baselineMoveThreshold,
              showAll: chartPrefs.allBaselineBars,
              onThreshold: setBaselineMoveThreshold,
              onShowAll: setAllBaselineBars,
            }),
          ]
        : [],
    },
    {
      heading: 'Bring work in',
      position: 'end',
      items: projectId
        ? [
            ...(canImport
              ? [{ label: 'Import from MS Project…', onSelect: () => setImportOpen(true) }]
              : []),
            ...(canImportCsv
              ? [
                  {
                    label: 'Import from spreadsheet (CSV/Excel)…',
                    onSelect: () => setCsvImportOpen(true),
                  },
                ]
              : []),
          ]
        : [],
    },
    {
      heading: 'Project',
      position: 'end',
      items: projectId
        ? [
            { label: 'Recently deleted…', onSelect: () => setTaskTrashOpen(true) },
            // The mode chip is in the bar on the desktop only; on a phone this row is
            // the one way back from Read.
            ...(hasEditRights
              ? [
                  {
                    label:
                      authorMode.mode === 'read'
                        ? `Switch to ${modeWord} mode`
                        : 'Switch to Read mode',
                    onSelect: requestAuthorToggle,
                  },
                ]
              : []),
          ]
        : [],
    },
  ];

  const mainView = (() => (
    // Scrolls only when the window is too short for the toolbar, the split pane's
    // floor and the docked strips together; otherwise the split pane absorbs it.
    <div className="flex flex-col h-full overflow-x-hidden overflow-y-auto">
      <h1 className="sr-only">Schedule</h1>
      {shellV2 ? (
        <ScheduleToolbarV2
          phone={isMobile}
          {...planStateSlot({
            projectId,
            project: projectDetail,
            canAuthor: hasEditRights,
            baselineName: activeBaselineName,
            className: HIT_TARGET,
          })}
          readouts={
            buildModeActive
              ? (part, compact) =>
                  part === 'trail' ? (
                    <SessionTrail
                      projectId={projectId}
                      onUndo={undoStructuralAct}
                      undoPending={undoStructuralMut.isPending}
                      compact={compact}
                      className={HIT_TARGET}
                    />
                  ) : hasEditRights ? (
                    <ScheduleModeChip
                      mode={authorMode.mode}
                      onToggleMode={requestAuthorToggle}
                      onShowCheatsheet={() => setCheatsheetOpen(true)}
                      // While editing, the plan state beside it already says "vs <baseline>".
                      baselineName={authorMode.mode === 'read' ? activeBaselineName : undefined}
                      word={modeWord}
                      compact={compact}
                      className={HIT_TARGET}
                    />
                  ) : (
                    // Rigid, so the bar can measure the sentence rather than squeeze it.
                    <div className="shrink-0">
                      <ScheduleViewOnlyBadge
                        canLinkDependencies={!dependenciesReadOnly}
                        baselineName={activeBaselineName}
                        compact={compact}
                        className={HIT_TARGET}
                      />
                    </div>
                  )
              : undefined
          }
          readoutsKey={`${hasEditRights}|${authorMode.mode}|${modeWord}|${activeBaselineName}|${dependenciesReadOnly}|${trailEntries.length}|${densityPhrase(density)}`}
          insertTarget={isMobile ? undefined : insertTarget}
          moreButtonRef={displayTriggerRef}
          onFit={() => engine?.fitToProject()}
          canAddTask={hasEditRights && !readOnly}
          onAddTask={isMobile ? () => setShowAddForm(true) : handleToolbarAddTask}
          createPending={createTaskMut.isPending}
          onToday={isMobile ? () => setMobileTodaySignal((n) => n + 1) : handleScrollToToday}
          baselineAvailable={hasBaseline}
          baselineLabel={baselineEntry}
          baselineShown={chartPrefs.baselineBarsVisible}
          baselineBarsDrawn={chartOptions.showBaselineBars === true}
          onToggleBaseline={() => setBaselineBarsVisible(!chartPrefs.baselineBarsVisible)}
          filter={filter}
          savedViews={savedViews}
          filterViewOnly={
            <>
              <FilterCheck
                checked={showMilestonesOnly}
                onChange={() => setShowMilestonesOnly((v) => !v)}
              >
                Milestones only
              </FilterCheck>
              <FilterCheck checked={onlyMatching} onChange={() => setOnlyMatching((v) => !v)}>
                Only matching rows
              </FilterCheck>
              {!onlyMatching && (
                <p className="px-2 py-1 text-xs text-p1-text-2">
                  Others dimmed · no rows removed · dates unchanged
                </p>
              )}
            </>
          }
          filterViewOnlyCount={
            (showMilestonesOnly ? 1 : 0) + (onlyMatching && filter.entries.length > 0 ? 1 : 0)
          }
          canGroup={groupTarget.blocked === null}
          onGroup={hasEditRights && !readOnly ? handleGroupRows : undefined}
          columns={(Object.keys(visible) as Array<keyof typeof visible>).map((key) => ({
            key,
            label: v2ColumnLabel(key),
            visible: visible[key],
          }))}
          onToggleColumn={(key) => toggleColumn(key as keyof typeof visible)}
          onExpandAll={() => setAllFolds(true)}
          onCollapseAll={() => setAllFolds(false)}
          foldDisabled={foldDisabled}
          dependencyLinesShown={chartPrefs.dependencyLinesVisible}
          onToggleDependencyLines={() =>
            setDependencyLinesVisible(!chartPrefs.dependencyLinesVisible)
          }
          showAllAtAnyDensity={chartPrefs.showAllAtAnyDensity}
          onToggleShowAll={() => setShowAllAtAnyDensity(!chartPrefs.showAllAtAnyDensity)}
          exportItems={[
            {
              label: exportBlocked ? `Export PDF… (${exportBlocked.short})` : 'Export PDF…',
              onSelect: scheduleExport.openDialog,
              disabled: !scheduleExport.canExport,
            },
            ...(canImport
              ? [
                  {
                    label: 'Export MS Project (.xml)',
                    onSelect: () => void exportProject(),
                    disabled: isExporting,
                  },
                ]
              : []),
            ...(projectId && canShare
              ? [{ label: 'Share this schedule…', onSelect: () => setShareOpen(true) }]
              : []),
          ]}
          structureExtras={v2StructureExtras}
          actionSections={v2ActionSections}
          legend={(placement) => (
            <ScheduleLegendV2
              placement={placement}
              baselineShown={chartOptions.showBaselineBars === true}
              baselineLabel={baselineLabel}
              baselineNote={baselineNote}
              baselineSlipShown={baselineSlipShown}
              sprintWindowWord={sprintWindowsDrawn ? itl.singular : null}
              density={density}
              modes={columnLegendModes}
            />
          )}
          onLegendPlacementChange={setLegendV2Placement}
          sprintWindowsDrawn={sprintWindowsDrawn}
          sprintWindows={
            // The rail names a window that has no rows too, so either one is worth a switch.
            sprintBands.length + cadenceSegments.length > 0
              ? {
                  label: `${itl.singular} windows`,
                  shown: chartPrefs.sprintBandsVisible,
                  onToggle: () => setSprintBandsVisible(!chartPrefs.sprintBandsVisible),
                }
              : undefined
          }
          displayOptions={displayOptions}
          onToggleDisplayOption={toggleDisplayOption}
        />
      ) : (
        <ScheduleToolbar
          bulkEditSelectionCount={bulkEdit.selectedTasks.length}
          onBulkEdit={hasEditRights && !readOnly ? bulkEdit.open : undefined}
          onUndoStructuralAct={undoStructuralAct}
          undoPending={undoStructuralMut.isPending}
          hasEditRights={hasEditRights}
          canLinkDependencies={linksReady && !dependenciesReadOnly}
          displayOptions={displayOptions}
          onToggleDisplayOption={toggleDisplayOption}
          displayTriggerRef={displayTriggerRef}
          legendTriggerRef={legendTriggerRef}
          isMobile={isMobile}
          projectId={projectId}
          readOnly={readOnly}
          showAddForm={showAddForm}
          insertTarget={insertTarget}
          onAddTask={handleToolbarAddTask}
          handleAddMilestone={handleAddMilestone}
          handleAddPhase={handleAddPhase}
          phaseAdoptionName={phaseAdoptionTarget?.name ?? null}
          groupTarget={groupTarget}
          ungroupTarget={ungroupTarget}
          onGroup={handleGroupRows}
          onUngroup={handleUngroupRow}
          restructurePending={groupTasksMut.isPending || ungroupTasksMut.isPending}
          createPending={createTaskMut.isPending}
          buildModeActive={buildModeActive}
          authorMode={authorMode.mode}
          onToggleAuthorMode={requestAuthorToggle}
          activeBaselineName={baselinedAuthorGate.activeBaselineName}
          setCheatsheetOpen={setCheatsheetOpen}
          pendingCount={pendingTaskIds.size}
          projectDetail={projectDetail}
          visibleTasks={visibleTasks}
          countedTasks={countedTasks}
          cpmLeafSummaryIds={cpmLeafSummaryIds}
          effectiveViewMode={effectiveViewMode}
          showCpOnly={showCpOnly}
          setShowCpOnly={setShowCpOnly}
          focusModeEnabled={focusModeEnabled}
          setFocusModeEnabled={setFocusModeEnabled}
          showCriticalOnly={showCriticalOnly}
          setShowCriticalOnly={setShowCriticalOnly}
          showMilestonesOnly={showMilestonesOnly}
          setShowMilestonesOnly={setShowMilestonesOnly}
          visible={visible}
          toggleColumn={toggleColumn}
          chartPrefs={chartPrefs}
          setDependencyLinesVisible={setDependencyLinesVisible}
          activeNamePlacement={activeNamePlacement}
          setTaskNamePlacement={setTaskNamePlacement}
          setProgressPillsVisible={setProgressPillsVisible}
          // Offered only when the project actually has a window to draw — an
          // inert checkbox on a pure waterfall plan is a control that lies (#2738).
          setSprintBandsVisible={sprintBands.length > 0 ? setSprintBandsVisible : undefined}
          setBaselineBarsVisible={hasBaseline ? setBaselineBarsVisible : undefined}
          drawnBaselineName={drawnBaselineName}
          hiddenChartCount={hiddenChartCount}
          breakpoint={breakpoint}
          handleScrollToToday={handleScrollToToday}
          engine={engine}
          canImport={canImport}
          isExporting={isExporting}
          exportProject={exportProject}
          scheduleExport={scheduleExport}
          canShare={canShare}
          canCaptureBaseline={canCaptureBaseline}
          setImportOpen={setImportOpen}
          canImportCsv={canImportCsv}
          setCsvImportOpen={setCsvImportOpen}
          setShareOpen={setShareOpen}
          setCaptureBaselineConfirmOpen={setCaptureBaselineConfirmOpen}
          setBaselineManagerOpen={setBaselineManagerOpen}
          setTaskTrashOpen={setTaskTrashOpen}
        />
      )}
      {/* Shell v2 (#5106): the server says the stored network has a loop (or another
          input the scheduler refuses), so the dates on screen are the last ones it
          could compute. Named, not hidden: the user needs the tasks to fix it. */}
      {rowFilter.isZeroMatch && allTasks.length > 0 && (
        <p
          data-testid="schedule-filter-zero-match"
          className="shrink-0 border-b border-neutral-border bg-neutral-surface-raised px-3 py-1.5 text-xs text-neutral-text-secondary"
        >
          Nothing to highlight — all rows shown at full contrast
        </p>
      )}
      {shellV2 && projectId && <ScheduleFeasibilityBanner projectId={projectId} />}

      {/* The committed plan's open changeset (ADR-1477, Pass 5 3B): the reason
          line for the newest unreasoned change and the Review action. Both render
          nothing while the changeset is empty or the role can't answer. */}
      {projectDetail?.lifecycle === 'active' && projectId && (
        <ChangesetStrip projectId={projectId} currentRole={currentRole} />
      )}

      {/* Downstream consent banner (ADR-0120 D2, #1480): shows only when another
          team has proposed inert cross-project links against this project's
          tasks. Renders nothing otherwise — safe to mount unconditionally. */}
      {projectId && <PendingCrossProjectReview projectId={projectId} currentRole={currentRole} />}

      {/* Seed banner (#2731, ADR-0799 §1) — the plan and the fastest way to
          disagree with it, mounted the moment a waterfall/hybrid template apply
          lands here via `?templateApplication=`. Renders nothing while the
          application is still pending/running or once undone — safe to mount
          unconditionally ahead of that gate. */}
      {projectId && seedApplicationId && (
        <SeedBanner
          projectId={projectId}
          applicationId={seedApplicationId}
          tasks={allTasks}
          currentRole={currentRole}
          onDismiss={() => setSeedApplicationId(null)}
        />
      )}

      {/* The failure counterpart (#3348) — a SIBLING rather than a branch inside
          `SeedBanner`, whose contract is summarizing a successful apply. Renders
          only on a terminal `failed`, shares the banner's query key so the pair
          costs one request, and deliberately leaves the empty-state ladder below
          untouched: the blank canvas IS "continue with an empty project". Mounted
          here, above `ScheduleMainArea`'s `isMobile` early return, so it also
          annotates MobileSchedule's "No items yet" — the card whose own comment
          notes it reads as "the apply failed", which until now it could not
          confirm. */}
      {projectId && seedApplicationId && !seedFailureDismissed && (
        <SeedFailureBanner
          projectId={projectId}
          applicationId={seedApplicationId}
          currentRole={currentRole}
          onRetried={handleSeedStarted}
          onDismiss={() => setSeedFailureDismissed(true)}
        />
      )}

      {/* Stale-dates banner (#4831, #5186): the latest recalculation failed, so the
          dates below are the last ones that computed. Read from the persisted
          `schedule_failed_at`, so it survives a reload and reaches every role; the
          engine's reason is shown to Admin+ only. */}
      {projectId && (
        <ScheduleStaleBanner
          projectId={projectId}
          scheduleFailedAt={projectDetail?.schedule_failed_at}
          recalculatedAt={projectDetail?.recalculated_at}
          currentRole={currentRole}
        />
      )}

      {/* Task ceiling warning (#3388) — the Schedule already paid for the
          whole-project fetch to build `allTasks`, so this reads its length
          rather than issuing a second request. Non-blocking: past the ceiling
          is a measured comfort line, not a correctness limit. */}
      {!taskCeilingDismissed && exceedsScheduleTaskCeiling(allTasks.length) && (
        <ScheduleTaskCeilingBanner
          taskCount={allTasks.length}
          onDismiss={() => setTaskCeilingDismissed(true)}
        />
      )}

      {/* Task creation modal — replaces the inline AddTaskForm strip
          (issue #305 / ADR-0052). The unified TaskFormModal handles both
          create and edit flows; here it always opens in create mode. */}
      {showAddForm && projectId && (
        <TaskFormModal
          projectId={projectId}
          parentId={inferredParentId}
          phaseName={inferredParentName ?? undefined}
          isMobile={isMobile}
          onCreated={revealRow}
          onClose={() => setShowAddForm(false)}
        />
      )}

      {/* Milestone creation modal — same TaskFormModal in milestone mode.
          The user picks name, date, and parent up front instead of editing
          a placeholder row in the drawer (was: insert-then-edit-name path). */}
      {showAddMilestone && projectId && (
        <TaskFormModal
          projectId={projectId}
          parentId={inferredParentId}
          phaseName={inferredParentName ?? undefined}
          isMilestone
          isMobile={isMobile}
          onCreated={(id) => {
            handleMilestoneCreated(id);
            revealRow(id);
          }}
          onClose={() => setShowAddMilestone(false)}
        />
      )}

      <ScheduleMainArea
        gridFooter={
          shellV2 && outlineRendered && allTasks.length > 0 ? (
            <ScheduleGridFooterV2
              tasks={allTasks}
              width={outlineWidth}
              noStartOnly={noStartOnly}
              onToggleNoStart={() => setNoStartOnly((v) => !v)}
            />
          ) : null
        }
        shellV2LegendPlacement={shellV2 ? legendV2Placement : null}
        density={density}
        linkStubs={linkStubs}
        mobileV2={
          shellV2 && isMobile
            ? {
                milestonesOnly: showMilestonesOnly,
                onlyMatching,
                rowFilter,
                todaySignal: mobileTodaySignal,
                legend: (
                  <ScheduleLegendV2
                    placement="timeline-header"
                    baselineShown={false}
                    baselineSlipShown={false}
                    modes={legendModes}
                  />
                ),
              }
            : null
        }
        isMobile={isMobile}
        allTasks={allTasks}
        projectId={projectId}
        readOnly={readOnly}
        readMode={hasEditRights && authorMode.mode === 'read'}
        canLinkDependencies={linksReady && !dependenciesReadOnly}
        legendTriggerRef={legendTriggerRef}
        canEditRow={canEditRow}
        outlineRendered={outlineRendered}
        scheduleSeeding={scheduleSeeding}
        isLoading={isLoading || filter.status === 'first-load'}
        rowFilter={rowFilter}
        error={error}
        setShowAddForm={setShowAddForm}
        timelineContainerRef={timelineContainerRef}
        setTimelineContainer={setTimelineContainer}
        visibleTasks={visibleTasks}
        pendingTaskIds={pendingTaskIds}
        taskListScrollRef={taskListScrollRef}
        widths={widths}
        visible={surfaceVisible}
        setWidth={setWidth}
        totalWidth={outlineWidth}
        summaryIds={summaryIds}
        childCountById={childCountById}
        expandedIds={expandedIds}
        foldAll={foldAll}
        toggleExpand={toggleExpand}
        focusChainIds={focusChainIds}
        depChipsById={depChipsById}
        setHoveredTaskId={onHover}
        hoveredTaskId={chainOriginId}
        onOutlineClickCapture={onOutlineClickCapture}
        handleAddDependencyRequest={handleAddDependencyRequest}
        sprintsById={sprintsById}
        getSprintDownstream={getSprintDownstream}
        hoverSprintDownstream={hoverSprintDownstream}
        visiblePhaseInWaitingIds={visiblePhaseInWaitingIds}
        handleAddPhaseFirstChild={handleAddPhaseFirstChild}
        pendingAutoEditId={pendingAutoEditId}
        setPendingAutoEditId={setPendingAutoEditId}
        plannedByPhase={plannedByPhase}
        resourcePool={resourcePool}
        buildModeActive={buildModeActive}
        handleCommitDraftRow={handleCommitDraftRow}
        handleImportFile={() => setCsvImportOpen(true)}
        handleAddPhase={shellV2 ? handleAddPhase : undefined}
        blankProjectFacts={blankProjectFacts}
        templateApply={templateApply}
        canvasScrollRef={canvasScrollRef}
        handleCanvasScroll={handleCanvasScroll}
        links={links}
        allLinks={allLinks}
        sprintBands={sprintBands}
        cadenceSegments={cadenceSegments}
        emptySprints={emptySprints}
        zoomLevel={zoomLevel}
        chartOptions={chartOptions}
        sprintWindowWord={sprintWindowsDrawn ? itl.singular : null}
        baselineSlipShown={baselineSlipShown}
        baselineLabel={baselineLabel}
        baselineNote={baselineNote}
        drawnBaselineChip={drawnBaselineChip}
        handleEngineReady={handleEngineReady}
        mcResult={mcResult}
        scheduleScales={scheduleScales}
        panelWidth={panelWidth}
        sprints={sprints}
        effectiveMethodology={effectiveMethodology}
        rowModes={rowModes}
        defaultMode={defaultMode}
        legendModes={columnLegendModes}
        onClassifyRequest={readOnly ? undefined : handleClassifyRequest}
        onMoveRow={readOnly ? undefined : moveRow}
        onMoveToRequest={readOnly ? undefined : setMoveToTaskId}
        onAnnounce={(sentence) => {
          if (ariaLiveRef.current) ariaLiveRef.current.textContent = sentence;
        }}
        canLink={linksReady && !readOnly && canAuthorDependencies(currentRole)}
        onShowTasks={handleSelectFlagged}
        // Absent for a viewer, present-and-inert for an editor in Read (#2949,
        // web rule 302) — the two states the `readOnly ? undefined` idiom above
        // deliberately collapses, and which this affordance must keep apart.
        onAppendTaskAtEnd={hasEditRights ? handleAppendTaskAtEnd : undefined}
        appendAtEndReadOnly={readOnly}
      />

      {/* Contextual hint strip (#1250, web rule 194): render only while the user
          is actively engaged (RowFocused / CellEdit). When idle (NoSelection) the
          strip is unmounted so ScheduleForecastBar sits flush at the bottom and the
          P50/P80/P95 signal isn't subordinated by always-on discoverability chrome.
          The always-on mode chip in the toolbar remains the discovery affordance —
          its `Keyboard shortcuts…` item is the way in (#3263). */}
      {/* The coach teaches the gestures a static screen cannot show — the row
          controls only appear on hover, so nothing else can announce them
          (#2959). Dismissible, and restorable from Display options; the strip it
          replaces could only ever be dismissed. */}
      {/* One line, once per row, when a task's identity changes under its author
          (#2951). The parked estimate is real (ADR-0844) but invisible without
          this. */}
      {hasEditRights && (
        <ConversionNotice
          tasks={allTasks}
          suppressed={bottomHint !== 'conversion'}
          onPendingChange={setConversionPending}
        />
      )}

      {/* What Group / Ungroup just did (#2955). Sits directly under ConversionNotice
          because the two answer the same class of question — "my row changed identity,
          what happened to its numbers" — and a planner should not have to learn two
          places to look. Not a live region: `recordAct` already announced the same
          sentence through the outline's polite channel, and a second one here would
          speak the whole outcome twice. */}
      {bottomHint === 'groupOutcome' && (
        <GroupOutcomeNotice outcome={groupOutcome} onDismiss={() => setGroupOutcome(null)} />
      )}

      {/* What moved and why (#2965) — the question a planner has after the
          per-row markers (#2725) tell them THAT something changed. */}
      {reforecastPanelVisible(reforecastDismissedAt, unitemizedRun, reconcileEntries) && (
        <ReforecastPanel
          entries={reconcileEntries}
          unitemizedRun={unitemizedRun}
          links={allLinks}
          tasks={allTasks}
          cpmFinish={cpmFinish}
          p80={mcResult?.p80 ?? null}
          onDismiss={() => setReforecastDismissedAt(Date.now())}
        />
      )}

      {/* The canvas column's teaching surface — exactly one, ever (web rule
          363, #3134). Both conditions come from `teachingSurfaces.ts` rather
          than being spelled inline: the property that matters is that the two
          are never simultaneously true, and a conjunction of two JSX guards in
          a 6,000-line component is not a thing anything can hold. The module
          partitions them on focus mode, so the invariant is provable by
          enumeration and `teachingSurfaces.test.ts` proves it.

          The insert-target statement in the toolbar is NOT a third competitor:
          it is a readout (clause 1) and is exempt. So is the bulk-edit control
          in the strip — a control that performs the act is not a teacher. */}
      {/* #4050 A1 — not rendered in the demo. Everything the coach bar teaches
          (the hover-only row controls, the gestures) moves into the legend's
          Gestures group; the coach bar itself was one of the
          five strips that left the landing Gantt a third of the viewport. A
          normal install is unchanged: `shouldRenderCoachBar` still arbitrates,
          and this conjunct is false there. */}
      {!isDemoReadOnly && bottomHint === 'coach' && shouldRenderCoachBar(canvasTeaching) && (
        <ScheduleCoachBar
          // Dismiss still writes the stored option and Display ▸ Outline still
          // restores it (#2959). Standing down for the strip is a render
          // condition and must never be confused with being dismissed — a
          // planner who clears their selection gets the bar back.
          onDismiss={() => {
            toggleDisplayOption('coach');
            // Dismissing unmounts the container the focused X lives in, so without
            // this focus fell to `<body>` — WCAG 2.4.3 / 2.4.7, and a keyboard user
            // lost their place entirely (T10/T11, #3134). #2959 fixed the one-way
            // *dismissal*; the route back existed, but the user was dropped on the
            // floor on the way to it.
            //
            // The trigger is the right landing spot rather than a generic fallback:
            // this control's own label says "bring it back from Display options", so
            // moving focus there makes that sentence true for a keyboard user instead
            // of only for someone who can see the toolbar.
            //
            // Synchronous on purpose. Focus moves out of the bar BEFORE React commits
            // the unmount, so the unmount has no focused descendant to orphan; doing
            // it in an effect or a rAF would blur first and land second, which is the
            // flicker this is meant to remove.
            displayTriggerRef.current?.focus();
          }}
          onShowCheatsheet={() => setCheatsheetOpen(true)}
          focusFallbackRef={displayTriggerRef}
          restoreFrom={shellV2 ? 'the More menu' : undefined}
        />
      )}

      {shouldRenderHintStrip(canvasTeaching) && (
        <BuildModeHintStrip
          mode={focus.state.mode}
          // #3231 — a Viewer reaches RowFocused (build mode is on for every
          // desktop reader and the focus handler has no rights gate) and must
          // not be taught the three mutations that state buys an author.
          hasEditRights={hasEditRights}
          selectionCount={focus.state.selectedIds ? bulkEdit.selectedTasks.length : 0}
          // `S23` — the entry-point CONTROL, beside the selection readout. A
          // control is exempt from #3134's teaching-surface arbitration, so the
          // sheet's front door does not wait on that issue's outcome.
          onBulkEdit={hasEditRights && !readOnly ? bulkEdit.open : undefined}
          onShowCheatsheet={() => setCheatsheetOpen(true)}
          focusFallbackRef={displayTriggerRef}
        />
      )}

      {/* Single consolidated forecast surface (ADR-0144, web rule 189) — one
          docked bottom bar owns the percentiles (rendered once), the histogram,
          the sensitivity tornado, and the run-history disclosure. Replaces the
          former MonteCarloRow + ScheduleInsightsBar two-surface split that
          rendered the percentiles up to three times and disagreed on the day. */}
      {/* No role gate (#2492). The forecast is a read surface: the server grants
          it to any project member (Viewer+ — `IsProjectMember` on run_monte_carlo
          and MonteCarloHistoryView), and MobileMonteCarloCard below is ungated.
          A Member+ gate here denied a Viewer on desktop the one number they came
          for, while a phone showed it. Scheduler+ still governs *writing* the
          attributed MonteCarloRun history row (#1502) — that is enforced server-
          side and is not a surface gate. */}
      {/* Reconciliation review strip (ADR-0784, #2725). Deliberately its own
          strip and deliberately UNGATED: the forecast bar below is behind
          `surfaces.monte_carlo`, renders an empty state when no simulation has
          run, and is `hidden md:flex`. Folding the "N dates changed"
          announcement into it would mean a project with Monte Carlo off — or
          simply never run — never learns the server moved its dates. */}
      <ScheduleReconcileStrip workingDaysMask={reconcileMask} projectFinish={cpmFinish} />

      {/* Next strip (#2731, ADR-0799 §4) — a few things worth doing, derived from
          the plan rather than a static checklist. Renders nothing once nothing
          untouched-seeded is worth flagging — safe to mount unconditionally,
          same idiom as the reconcile strip above it. */}
      {/* #4050 A1 — not in the demo: its suggestions are about a plan someone is
          going to finish, which is not what a five-minute evaluation is. */}
      {!isDemoReadOnly && linksReady && bottomHint === 'nextStrip' && (
        <NextStrip tasks={allTasks} links={allLinks} onSelectRows={handleSelectFlagged} />
      )}

      {/* Shell v2 (#4796) drops the docked strip: the context header's P80
          stamp is the one forecast at rest, so a second percentile readout here
          would be the duplicate web rule 189 forbids. */}
      {surfaces.monte_carlo && !shellV2 && (
        <ScheduleForecastBar projectId={projectIdUndef} cpmFinish={cpmFinish} tasks={allTasks} />
      )}

      {/* Mobile MC card — md:hidden; desktop uses ScheduleForecastBar above (issue #33) */}
      {surfaces.monte_carlo && <MobileMonteCarloCard projectId={projectIdUndef} />}

      <ScheduleOverlayLayer
        timelineEl={timelineEl}
        scheduleScales={scheduleScales}
        pulsingMilestoneAt={pulsingMilestoneAt}
        panelWidth={panelWidth}
        canvasScrollRef={canvasScrollRef}
        pulsingMilestoneId={pulsingMilestoneId}
        datePopoverTask={datePopoverTask}
        onDatePopoverConfirm={handleDatePopoverConfirm}
        onDatePopoverClose={handleDatePopoverClose}
        ariaLiveRef={ariaLiveRef}
        ariaAssertiveRef={ariaAssertiveRef}
        scheduleCommit={scheduleCommit}
        currentRole={currentRole}
        readOnly={readOnly}
        dragPhase={dragPhase}
        scheduleError={scheduleError}
        projectId={projectId}
        importOpen={importOpen}
        setImportOpen={setImportOpen}
        csvImportOpen={csvImportOpen}
        setCsvImportOpen={setCsvImportOpen}
        shareOpen={shareOpen}
        setShareOpen={setShareOpen}
        baselineManagerOpen={baselineManagerOpen}
        setBaselineManagerOpen={setBaselineManagerOpen}
        taskTrashOpen={taskTrashOpen}
        setTaskTrashOpen={setTaskTrashOpen}
        baselinedAuthorGate={baselinedAuthorGate}
        modeWord={modeWord}
        canCaptureBaseline={canCaptureBaseline}
        captureBaselineConfirmOpen={captureBaselineConfirmOpen}
        setCaptureBaselineConfirmOpen={setCaptureBaselineConfirmOpen}
        onShowBaselineBars={() => setBaselineBarsVisible(true)}
        activeBaselineName={activeBaselineName}
        createBaselineMut={createBaselineMut}
        onCaptureBaseline={handleCaptureBaseline}
        isExporting={isExporting}
        exportError={exportError}
        depPickerState={depPickerState}
        setDepPickerState={setDepPickerState}
        programId={projectDetail?.program ?? null}
        nearCriticalThresholdDays={projectDetail?.effective_near_critical_threshold_days ?? null}
        allTasks={allTasks}
        tasksSlim={isSlim}
        depPickerExcludedIds={depPickerExcludedIds}
        selectedTaskId={selectedTaskId}
        setSelectedTaskId={setSelectedTaskId}
        setHoveredTaskId={setHoveredTaskId}
        clearPin={clearPin}
        engine={engine}
        buildModeActive={buildModeActive}
        cheatsheetOpen={cheatsheetOpen}
        setCheatsheetOpen={setCheatsheetOpen}
        scheduleExport={scheduleExport}
        pasteMany={pasteMany}
        classifyState={classify.state}
        classifyTarget={classify.target}
        classifyPending={classify.isPending}
        classifyCanUndo={projectDetail?.can_undo_batch_operations}
        classifyError={classify.error}
        onClassifyApply={classify.apply}
        onClassifyClose={classify.close}
      />

      {/* Bulk-edit sheet (#2756 pt.2) — ⌘⇧K. Mounted here rather than threaded
          through ScheduleOverlayLayer because it portals to document.body, so
          its position in the tree buys nothing and would cost two more props on
          an already-wide interface. */}
      {bulkEdit.isOpen && bulkEdit.selectedTasks.length > 0 && (
        <BulkEditSheet
          tasks={bulkEdit.selectedTasks}
          resourcePool={resourcePool ?? []}
          sprints={sprints}
          // #2639 — the batch cannot run a per-row confirmation dialog, so the
          // auto-promotion is DISCLOSED in the review instead of being bypassed.
          // The target status is resolved here, where the role lives, rather
          // than re-derived inside the sheet.
          autoPromoteTarget={progressCompleteAutoStatus(currentRole)}
          isPending={bulkEdit.isPending}
          error={bulkEdit.error}
          result={bulkEdit.result}
          skippedLocallyIds={bulkEdit.skippedLocallyIds}
          demoReadOnly={isDemoReadOnly}
          placement={
            <PlaceByDependenciesSection
              projectId={projectId}
              tasks={bulkEdit.selectedTasks}
              links={allLinks}
              userId={currentUser?.id}
              sharedLogin={isDemoReadOnly}
              disabled={readOnly || isDemoReadOnly}
            />
          }
          onApply={bulkEdit.apply}
          onReviewFailed={bulkEdit.reviewFailed}
          undo={bulkEdit.undo}
          onDone={bulkEdit.done}
          onClose={bulkEdit.close}
        />
      )}

      {/* "Move to…" (#2954) — the drag's twin for a keyboard, a switch, or a
          finger. Same drop model, same refusals; no pointer required. Mounted
          here rather than threaded through ScheduleOverlayLayer for the reason
          BulkEditSheet is: it is a fixed full-viewport layer, so its position in
          the tree buys nothing and would cost three more props on an already-wide
          interface. */}
      {/* "Move to…" (#2954) — the drag's twin for a keyboard, a switch, or a
          finger. Same drop model, same refusals; no pointer required. */}
      {moveToTaskId && (
        <MoveToDialog
          taskId={moveToTaskId}
          taskName={allTasks.find((t) => t.id === moveToTaskId)?.name ?? ''}
          rows={moveDestinationRows}
          onCancel={() => setMoveToTaskId(null)}
          onConfirm={(plan) => {
            setMoveToTaskId(null);
            moveRow(plan);
          }}
        />
      )}
    </div>
  ))();

  const view = buildModeActive ? (
    <BuildModeProvider api={buildModeApi}>{mainView}</BuildModeProvider>
  ) : (
    mainView
  );
  return (
    <LinksStateContext.Provider value={linksState}>
      {view}
      <ScheduleLoadingNotice slim={isSlim} linksState={linksState} onRetryLinks={retryLinks} />
    </LinksStateContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// ScheduleOverlayLayer — the docked/floating overlay cluster that trails the
// main schedule surface: pulse + tooltip, keyboard-reschedule popover, the two
// aria-live regions, commit/before-start prompts, toasts, and every modal
// (import/share/baseline/subtree-delete/export/dependency-picker/drawer).
// Extracted from ScheduleView's return (#2081) — markup and guards are verbatim;
// only the enclosing function boundary is new, which is what keeps ScheduleView
// within the cognitive-complexity budget.
// ---------------------------------------------------------------------------

interface ScheduleOverlayLayerProps {
  /** The timeline container as state, so the tooltip anchor re-renders when it mounts. */
  timelineEl: HTMLDivElement | null;
  scheduleScales: GanttScaleData | null;
  pulsingMilestoneAt: { x: number; y: number };
  panelWidth: number;
  canvasScrollRef: DomRef;
  pulsingMilestoneId: string | null;
  datePopoverTask: Task | null;
  onDatePopoverConfirm: (newStart: string) => void;
  onDatePopoverClose: () => void;
  ariaLiveRef: DomRef;
  ariaAssertiveRef: DomRef;
  scheduleCommit: ReturnType<typeof useScheduleCommit>;
  /** `Amend` once the plan is committed (#3260). */
  modeWord: AuthorModeWord;
  currentRole: number | null;
  /** `!hasEditRights || authorMode.mode === 'read'` (#3812) — threaded into the
   *  task detail drawer's Save gate the same way #3809 threaded it into
   *  `TaskListPanel`/`TaskListRow`. */
  readOnly: boolean;
  dragPhase: string;
  scheduleError: string | null;
  projectId: string | null;
  importOpen: boolean;
  setImportOpen: (v: boolean) => void;
  csvImportOpen: boolean;
  setCsvImportOpen: (v: boolean) => void;
  shareOpen: boolean;
  setShareOpen: (v: boolean) => void;
  baselineManagerOpen: boolean;
  setBaselineManagerOpen: (v: boolean) => void;
  taskTrashOpen: boolean;
  setTaskTrashOpen: (v: boolean) => void;
  /** Read → Author on a baselined plan (#3748) — owns the confirm's state. */
  baselinedAuthorGate: ReturnType<typeof useBaselinedAuthorGate>;
  canCaptureBaseline: boolean;
  captureBaselineConfirmOpen: boolean;
  setCaptureBaselineConfirmOpen: (v: boolean) => void;
  activeBaselineName: string | undefined;
  createBaselineMut: ReturnType<typeof useCreateBaseline>;
  onCaptureBaseline: () => void;
  onShowBaselineBars: () => void;
  isExporting: boolean;
  exportError: string | null;
  depPickerState: { task: Task; direction?: DependencyDirection } | null;
  setDepPickerState: Dispatch<
    SetStateAction<{ task: Task; direction?: DependencyDirection } | null>
  >;
  programId: string | null;
  /** Project's effective near-critical float threshold, working days (#4892). */
  nearCriticalThresholdDays: number | null;
  allTasks: Task[];
  /** `allTasks` are still the slim bootstrap projection (#3382): the drawer waits. */
  tasksSlim: boolean;
  depPickerExcludedIds: Readonly<Record<DependencyDirection, ReadonlySet<string>>>;
  selectedTaskId: string | null;
  setSelectedTaskId: (id: string | null) => void;
  setHoveredTaskId: (id: string | null) => void;
  clearPin: () => void;
  engine: GanttEngine | null;
  buildModeActive: boolean;
  cheatsheetOpen: boolean;
  setCheatsheetOpen: (v: boolean) => void;
  scheduleExport: ReturnType<typeof useScheduleExport>;
  pasteMany: ReturnType<typeof usePasteMany>;
  /** Classification popover (#2736) — null when closed. */
  classifyState: { taskId: string; anchor: { x: number; y: number } } | null;
  classifyTarget: Task | null;
  classifyPending: boolean;
  /**
   * `Project.can_undo_batch_operations` (#3357) — threaded down rather than re-read
   * here, so the popover's disclosure and `hasEditRights` above resolve off the ONE
   * `useProject` response this view already holds. `undefined` = not answered yet,
   * which is not `false`; see `shouldDiscloseUndoFloor`.
   */
  classifyCanUndo: boolean | undefined;
  classifyError: ClassificationError | null;
  onClassifyApply: (spec: ClassificationApply) => void;
  onClassifyClose: () => void;
}

function ScheduleOverlayLayer({
  timelineEl,
  scheduleScales,
  pulsingMilestoneAt,
  panelWidth,
  canvasScrollRef,
  pulsingMilestoneId,
  datePopoverTask,
  onDatePopoverConfirm,
  onDatePopoverClose,
  ariaLiveRef,
  ariaAssertiveRef,
  scheduleCommit,
  currentRole,
  readOnly,
  dragPhase,
  scheduleError,
  projectId,
  importOpen,
  csvImportOpen,
  setCsvImportOpen,
  setImportOpen,
  shareOpen,
  setShareOpen,
  baselineManagerOpen,
  setBaselineManagerOpen,
  taskTrashOpen,
  setTaskTrashOpen,
  baselinedAuthorGate,
  modeWord,
  canCaptureBaseline,
  captureBaselineConfirmOpen,
  setCaptureBaselineConfirmOpen,
  activeBaselineName,
  createBaselineMut,
  onCaptureBaseline,
  onShowBaselineBars,
  isExporting,
  exportError,
  depPickerState,
  setDepPickerState,
  programId,
  nearCriticalThresholdDays,
  allTasks,
  tasksSlim,
  depPickerExcludedIds,
  selectedTaskId,
  setSelectedTaskId,
  setHoveredTaskId,
  clearPin,
  engine,
  buildModeActive,
  cheatsheetOpen,
  setCheatsheetOpen,
  scheduleExport,
  pasteMany,
  classifyState,
  classifyTarget,
  classifyPending,
  classifyCanUndo,
  classifyError,
  onClassifyApply,
  onClassifyClose,
}: ScheduleOverlayLayerProps) {
  // Global store, not threaded as a prop — `ScheduleActionToastRenderer` reads
  // the same store the same way, and the toast surface it renders is mounted
  // once at the top level regardless of which caller set it (#3812).
  const setScheduleActionToast = useScheduleStore((s) => s.setScheduleActionToast);
  const overlayProjectId = useProjectId();
  // The preview worker's cascade summary for the popover's cascade line (#4314). Read
  // reactively: the worker's last RESULT can land after the popover opens.
  const dragCascade = useDragStore((s) => s.cascade);
  const commitPending = scheduleCommit.state;
  const commitActionWithCascade = useMemo(
    () =>
      commitPending
        ? {
            ...commitPending.action,
            cascade: dragCascade?.taskId === commitPending.taskId ? dragCascade : null,
          }
        : null,
    [commitPending, dragCascade],
  );
  // The drawer never opens on a slim bootstrap row (#3382). It seeds its draft from
  // the row once per task identity and `toDraft` reads `notes ?? ''`, so a slim seed
  // (no `notes`, no estimates, no custom fields) would show an empty Description for
  // the session, raise a false "changed elsewhere" once any field was dirty, and let
  // a save write '' over the stored notes with a current baseVersion. The selection
  // is kept — a `?task=` deep link or a click lands as soon as the full rows do — and
  // the drawer's place shows the task page's loading status meanwhile.
  const selectedTask =
    selectedTaskId && !tasksSlim ? (allTasks.find((t) => t.id === selectedTaskId) ?? null) : null;
  const selectedTaskPending = selectedTaskId !== null && tasksSlim;
  const timelineTop = timelineEl ? timelineEl.getBoundingClientRect().top : 0;
  return (
    <>
      {/* Milestone delta tooltip — at ScheduleView level to escape overflow:hidden (rule 31) */}
      <MilestoneDeltaAnchor
        timelineEl={timelineEl}
        canvasScrollRef={canvasScrollRef}
        panelWidth={panelWidth}
        scales={scheduleScales}
      />

      {/* Milestone pulse animation (#340) — fires after a successful insert.
          dateToLeft returns canvas-origin coordinates (renderer rule §57); the
          overlay is positioned in viewport space, so subtract scrollLeft to
          keep the pulse anchored on the actual diamond when the timeline has
          been scrolled away from origin. */}
      <MilestonePulseOverlay
        x={pulsingMilestoneAt.x + panelWidth - (canvasScrollRef.current?.scrollLeft ?? 0)}
        y={pulsingMilestoneAt.y + (timelineTop ?? 0)}
        triggerId={pulsingMilestoneId}
      />

      {/* Date input popover for keyboard reschedule (issue #34, rule 31 pattern) */}
      <DateInputPopover
        task={datePopoverTask}
        onConfirm={onDatePopoverConfirm}
        onClose={onDatePopoverClose}
      />

      {/* aria-live (polite) — structural-act and drag announcements via DOM ref (rule 30).
          `role="status"` is the declared contract (#3018) and is kept alongside the
          explicit `aria-live`: the role implies `polite`, but stating both is what lets
          a test find this region by role instead of by a bare attribute selector. */}
      <div
        ref={ariaLiveRef}
        data-testid="schedule-act-live"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      />

      {/* aria-live (assertive) — keyboard nudge announcements (rule 53) */}
      <div ref={ariaAssertiveRef} aria-live="assertive" aria-atomic="true" className="sr-only" />

      {/* Pull-to-commit popover (ADR-0067 / #492) — replaces the silent PATCH
          that fired on pointerup. Stays open until Confirm/Cancel/Esc/click-outside. */}
      {scheduleCommit.state && commitActionWithCascade && (
        <ScheduleCommitPopover
          anchor={scheduleCommit.state.anchor}
          activeSprintName={scheduleCommit.state.activeSprintName}
          action={commitActionWithCascade}
          isPending={scheduleCommit.isPending}
          error={scheduleCommit.state.error}
          demoRefusal={scheduleCommit.state.demoRefusal}
          onConfirm={scheduleCommit.handleConfirm}
          onCancel={scheduleCommit.handleCancel}
          onDismissByOutsideClick={scheduleCommit.handleDismissByOutsideClick}
        />
      )}

      {/* Classification popover (#2736) — ⌘⇧M or the row menu. Declares the
          hybrid split for a subtree on both axes, with a footer that names
          exactly what the cascade will and will not touch. */}
      {classifyState && classifyTarget && (
        <ClassificationPopover
          projectId={projectId ?? ''}
          anchor={classifyState.anchor}
          target={classifyTarget}
          tasks={allTasks}
          isPending={classifyPending}
          // Same project payload `can_author` above rides on (#3357, web rule 373(d)).
          canUndoBatchOperations={classifyCanUndo}
          error={classifyError}
          onApply={onClassifyApply}
          onClose={onClassifyClose}
        />
      )}

      {/* Project-start floor prompt (#868) — replaces the silent clamp when a
          reschedule lands before the project start. "Move project start" is
          gated to Admin/Owner (server-enforced); lower roles see snap + cancel. */}
      {scheduleCommit.beforeStartPrompt && (
        <BeforeProjectStartDialog
          projectStartDate={scheduleCommit.beforeStartPrompt.projectStartDate}
          effectiveFloorDate={scheduleCommit.beforeStartPrompt.effectiveFloorDate}
          attemptedStart={scheduleCommit.beforeStartPrompt.attemptedStart}
          canMoveStart={currentRole !== null && currentRole >= ROLE_ADMIN}
          error={scheduleCommit.beforeStartPrompt.error}
          isPending={scheduleCommit.beforeStartPending}
          onSnap={scheduleCommit.handleSnapToProjectStart}
          onMoveStart={scheduleCommit.handleMoveProjectStart}
          onCancel={scheduleCommit.handleCancelBeforeStart}
        />
      )}

      {/* Offline error toast (rule 29) */}
      {dragPhase === 'error' && (
        <div
          role="alert"
          className="fixed bottom-[max(1rem,calc(var(--offline-banner-top,0px)+8px))] left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-card border border-neutral-border bg-neutral-surface text-sm text-neutral-text-primary"
        >
          You&apos;re offline — change not saved.
        </div>
      )}

      {/* Progress-anchor gate toast (#362) */}
      {scheduleError && (
        <div
          role="alert"
          className="fixed bottom-[max(1rem,calc(var(--offline-banner-top,0px)+8px))] left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-card border border-neutral-border bg-neutral-surface text-sm text-neutral-text-primary"
        >
          {scheduleError}
        </div>
      )}

      {/* Sprint Undo toast (#477 / ADR-0066 Q2) — fires after Duplicate inherits
          an ACTIVE sprint, gives the PM a one-click escape hatch. */}
      <ScheduleActionToastRenderer />

      {/* Paste-many receipt (#2724) — stays up until Undo/Keep/remap, not on a
          timer, since the rows it reports stay F8-walkable while shown. */}
      {pasteMany.receipt && (
        <div className="fixed bottom-[max(1rem,calc(var(--offline-banner-top,0px)+8px))] left-1/2 -translate-x-1/2 z-50 w-full max-w-xl px-4">
          <PasteReceiptStrip
            summary={pasteMany.receipt.summary}
            isUndoing={pasteMany.isUndoing}
            // The server's verdict on THIS batch (#3353), off the 207 that raised
            // the strip — never a `useCurrentUserRole` read, which can be
            // unsettled or stale at the moment the decision is made.
            canUndo={pasteMany.receipt.canUndo}
            onUndo={pasteMany.undo}
            onKeep={pasteMany.keep}
            onMapColumns={pasteMany.openMapColumns}
            rosterHref={overlayProjectId ? `/projects/${overlayProjectId}/team/roster` : undefined}
          />
        </div>
      )}
      {pasteMany.mappingDialogOpen && pasteMany.receipt && (
        <PasteColumnMappingDialog
          columns={pasteMany.receipt.columns}
          onCancel={pasteMany.closeMapColumns}
          onConfirm={pasteMany.applyColumnMapping}
        />
      )}

      {/* MS Project import modal (#68) — opened from the Project actions menu. */}
      {importOpen && projectId && (
        <ImportModal projectId={projectId} onClose={() => setImportOpen(false)} />
      )}

      {/* CSV/Excel import wizard (#746) — 3-step upload → map → confirm. */}
      {csvImportOpen && projectId && (
        <CsvImportWizard projectId={projectId} onClose={() => setCsvImportOpen(false)} />
      )}

      {/* Public schedule share dialog (#1486) — create/reveal/manage in one surface. */}
      {shareOpen && projectId && (
        <ShareViewDialog
          projectId={projectId}
          contentKind="schedule"
          onClose={() => setShareOpen(false)}
        />
      )}

      {/* "Recently deleted" task Trash (#2494, ADR-0689) — recovery that outlives the
          delete Undo toast, opened from the Project actions (···) menu. */}
      {taskTrashOpen && projectId && (
        <TaskTrashDialog projectId={projectId} onClose={() => setTaskTrashOpen(false)} />
      )}

      {/* Baseline manager (#1864, ADR-0376) — list / activate / delete. */}
      {baselineManagerOpen && projectId && (
        <BaselineManagerModal
          projectId={projectId}
          currentRole={currentRole}
          onClose={() => setBaselineManagerOpen(false)}
          onShowOnGantt={onShowBaselineBars}
        />
      )}

      {/* "You're about to baseline" educational confirm for the quick-capture path (#1864). */}
      {captureBaselineConfirmOpen && projectId && (
        <CaptureBaselineConfirmDialog
          activeBaselineName={activeBaselineName}
          isPending={createBaselineMut.isPending}
          onCancel={() => {
            if (!createBaselineMut.isPending) setCaptureBaselineConfirmOpen(false);
          }}
          onConfirm={onCaptureBaseline}
        />
      )}

      {/* Read → Author on a baselined plan (#3748). */}
      {baselinedAuthorGate.confirmOpen && (
        <BaselinedAuthorConfirmDialog
          baselineName={baselinedAuthorGate.confirmBaselineName}
          canCaptureBaseline={canCaptureBaseline}
          onCancel={baselinedAuthorGate.cancel}
          word={modeWord}
          onConfirm={() => {
            const said = `${modeWord} mode. Edits are allowed.`;
            if (ariaLiveRef.current) ariaLiveRef.current.textContent = said;
            baselinedAuthorGate.confirm();
          }}
        />
      )}

      {/* Export status toast (#68) — "Preparing…" while in flight, error after. */}
      {(isExporting || exportError) && (
        <div
          role={exportError ? 'alert' : 'status'}
          className="fixed bottom-[max(1rem,calc(var(--offline-banner-top,0px)+8px))] left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-card border border-neutral-border bg-neutral-surface text-sm text-neutral-text-primary"
        >
          {exportError ?? 'Preparing your export…'}
        </div>
      )}

      {/* Dependency picker modal (#477) — opened from the right-click menu. */}
      {depPickerState && projectId && (
        <ScheduleDependencyPicker
          task={depPickerState.task}
          initialDirection={depPickerState.direction}
          projectId={projectId}
          programId={programId}
          allTasks={allTasks}
          excludedIds={depPickerExcludedIds}
          onClose={() => setDepPickerState(null)}
        />
      )}

      {/* A selection made while the rows are still the slim bootstrap (#3382): the
          drawer stays closed and its slot shows the task page's loading status until
          the full row lands, when `selectedTask` resolves and the drawer opens. */}
      {selectedTaskPending && (
        <aside
          aria-label="Task detail"
          className="fixed inset-y-0 right-0 z-40 hidden w-[540px] flex-col items-center justify-center border-l border-neutral-border bg-neutral-surface md:flex"
        >
          <p role="status" className="text-sm text-neutral-text-secondary">
            Loading task…
          </p>
        </aside>
      )}
      {/* Task detail drawer — sections fetch their own data via the registry (ADR-0050). */}
      {projectId && (
        <TaskDetailDrawer
          authorWord={modeWord}
          task={selectedTask}
          projectId={projectId}
          // #4892: Why critical renders only in the Schedule drawer; its task
          // links open the named task in this same drawer.
          showWhyCritical
          nearCriticalThresholdDays={nearCriticalThresholdDays}
          onOpenTask={(id) => {
            setSelectedTaskId(id);
            useScheduleStore.getState().scrollToTask(id);
          }}
          onClose={() => {
            setSelectedTaskId(null);
            // Drawer Esc closes the drawer with stopPropagation (drawer's own
            // listener at document level), which means the window-level Esc
            // binding in useScheduleKeyboard never fires to clear the hover
            // chain. Tie hover-clear to the drawer's close path so closing
            // via Esc, X, or click-outside all revert the canvas highlights.
            setHoveredTaskId(null);
            clearPin();
            engine?.setHoverChain(null);
            // Also clear the engine's selection ring on connected arrows.
            engine?.selectTask(null);
          }}
          // Keep-editing on a dirty swap: the bar click already moved selection
          // to the new task; restore selection (and the canvas ring) to the task
          // the drawer is still showing so the two stay in sync (#1978).
          onSwapCanceled={(keptId) => {
            setSelectedTaskId(keptId);
            engine?.selectTask(keptId);
          }}
          // #3812: the row's own rename/menu items already refuse in Read mode
          // (#3809) — the drawer's batched Save is the one commit path that
          // was never threaded, so an editor reviewing a plan in Read mode
          // could still open Properties and edit name/notes/estimate straight
          // through it.
          readOnly={readOnly}
          onReadOnlyRefusal={() => setScheduleActionToast({ message: READ_ONLY_REFUSAL })}
        />
      )}

      {buildModeActive && (
        <BuildModeCheatsheet open={cheatsheetOpen} onClose={() => setCheatsheetOpen(false)} />
      )}

      {/* Schedule-export options + generation dialog (issue 1438, ADR-0233). */}
      {scheduleExport.open && (
        <ScheduleExportDialog
          phase={scheduleExport.phase}
          options={scheduleExport.options}
          setOption={scheduleExport.setOption}
          filteredCount={scheduleExport.filteredCount}
          estimateMs={scheduleExport.estimateMs}
          progress={scheduleExport.progress}
          result={scheduleExport.result}
          error={scheduleExport.error}
          visibleWindowAvailable={scheduleExport.visibleWindowAvailable}
          onExport={scheduleExport.startExport}
          onCancelGenerating={scheduleExport.cancel}
          onReset={scheduleExport.reset}
          onOpenInViewer={scheduleExport.openInViewer}
          onClose={scheduleExport.closeDialog}
        />
      )}

      {/* Off-screen schedule-export print surface (issue 1438, ADR-0233). Mounted
          only while generating so its duplicate projection of every activity name
          never lingers in the DOM to collide with the live grid's text nodes.
          Positioned out of view (never display:none — html-to-image must render it)
          and aria-hidden. It reflects the chosen paper + include options. */}
      {scheduleExport.printSurfaceMounted && (
        <div aria-hidden="true" className="pointer-events-none absolute -left-[99999px] top-0">
          <SchedulePrintLayout
            ref={scheduleExport.printRef}
            data={scheduleExport.printData}
            paper={scheduleExport.options.paper}
            dataDate={scheduleExport.printDataDate || undefined}
            includeArrows={scheduleExport.options.includeArrows}
            includeOwnerColumn={scheduleExport.options.includeOwnerColumn}
            includeCpSummary={scheduleExport.options.includeCpSummary}
            steering={scheduleExport.steering}
            layoutChoice={scheduleExport.options.layout}
            reportFacts={scheduleExport.reportFacts}
          />
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// ScheduleToolbar — the desktop Gantt toolbar (add controls, health chip,
// view/display/time clusters, and the Project-actions overflow menu). Extracted
// from ScheduleView's return (#2081); markup and guards are verbatim.
// ---------------------------------------------------------------------------

type ChartPrefsHook = ReturnType<typeof useScheduleChartPrefs>;
type ColWidthsHook = ReturnType<typeof useColumnWidths>;
type NamePlacement = ChartPrefsHook['prefs']['taskNamePlacementByView']['grid'];

/**
 * The `···` menu, sectioned (#3076).
 *
 * One trigger, not two. A second overflow button beside the first is
 * unlearnable — but a control the toolbar had no room for must not read as a
 * sibling of "Import from MS Project…" either, so the demoted controls get
 * their own leading group with the reason on the heading line. They are view
 * controls; everything below them is a project act.
 *
 * The demoted group is present **only when something was demoted**, so at a
 * width where nothing has moved the menu opens straight onto Baselines and the
 * muscle memory of today's users is untouched. Empty sections are dropped by
 * `ToolbarOverflowMenu`, and headings render only when two or more survive —
 * so a viewer left with three export rows sees three plain rows, not three
 * headings over one row each.
 */
function buildOverflowSections(ctx: {
  crowdedOut: ToolbarOverflowItem[];
  unpinned: ToolbarOverflowItem[];
  /** `S23` — how many items ⌘⇧K would act on right now, and how to open it. */
  selectionCount: number;
  onBulkEdit?: () => void;
  projectId: string | null;
  canImport: boolean;
  canShare: boolean;
  canCaptureBaseline: boolean;
  isExporting: boolean;
  exportProject: ReturnType<typeof useExportMsProject>['exportProject'];
  setImportOpen: (v: boolean) => void;
  canImportCsv: boolean;
  setCsvImportOpen: (v: boolean) => void;
  setShareOpen: (v: boolean) => void;
  setCaptureBaselineConfirmOpen: (v: boolean) => void;
  setBaselineManagerOpen: (v: boolean) => void;
  setTaskTrashOpen: (v: boolean) => void;
}): ToolbarOverflowSection[] {
  const { projectId, isExporting, exportProject } = ctx;
  return [
    {
      // `S23`'s second door. The strip's control is the discoverable one; this
      // is the one a pointer-only user finds where they already look for acts,
      // and it carries the chord so the two doors teach the same thing.
      // Present only with a live selection — a row that says "Edit 0 items" is
      // the empty sheet `open()` already refuses, one surface earlier.
      id: 'selection',
      label: 'Selection',
      items:
        ctx.onBulkEdit && ctx.selectionCount > 0
          ? [
              {
                kind: 'action' as const,
                id: 'bulk-edit-selection',
                // The count, not a generic label: the row only renders with a
                // live selection, so it can say what it will act on — and it
                // matches the strip's door word for word.
                label: `Edit ${countRows(ctx.selectionCount)}…`,
                // The chord goes in the item's own slot rather than into the
                // label, so it does not become part of the accessible name.
                shortcut: formatChord('mod+shift+k'),
                ariaKeyShortcuts: 'Meta+Shift+K',
                onSelect: ctx.onBulkEdit,
              },
            ]
          : [],
    },
    {
      id: 'from-the-toolbar',
      label: 'From the toolbar',
      note: 'no room at this width',
      items: ctx.crowdedOut,
    },
    {
      id: 'not-pinned',
      label: 'Not in the toolbar',
      note: 'pin in Display',
      items: ctx.unpinned,
    },
    {
      id: 'baselines',
      label: 'Baselines',
      items: [
        ...(projectId && ctx.canCaptureBaseline
          ? [
              {
                kind: 'action' as const,
                id: 'capture-baseline',
                label: 'Capture baseline',
                onSelect: () => ctx.setCaptureBaselineConfirmOpen(true),
              },
            ]
          : []),
        ...(projectId
          ? [
              {
                kind: 'action' as const,
                id: 'manage-baselines',
                label: 'Baselines…',
                onSelect: () => ctx.setBaselineManagerOpen(true),
              },
            ]
          : []),
      ],
    },
    {
      // "Bring work in" / "Take work out" is the split users describe, and it
      // is what puts a demoted Export PDF beside Export to MS Project rather
      // than in a flat list where its neighbours are imports.
      id: 'bring-work-in',
      label: 'Bring work in',
      items: [
        ...(projectId && ctx.canImport
          ? [
              {
                kind: 'action' as const,
                id: 'import-msproject',
                label: 'Import from MS Project…',
                onSelect: () => ctx.setImportOpen(true),
              },
            ]
          : []),
        ...(projectId && ctx.canImportCsv
          ? [
              {
                kind: 'action' as const,
                id: 'import-csv',
                label: 'Import from spreadsheet (CSV/Excel)…',
                onSelect: () => ctx.setCsvImportOpen(true),
              },
            ]
          : []),
      ],
    },
    {
      id: 'take-work-out',
      label: 'Take work out',
      items: [
        ...(projectId
          ? [
              {
                kind: 'action' as const,
                id: 'export-msproject',
                label: isExporting ? 'Exporting…' : 'Export to MS Project (.xml)',
                disabled: isExporting,
                onSelect: () => {
                  void exportProject();
                },
              },
            ]
          : []),
        // Share (#1486) — Admin+ only.
        ...(projectId && ctx.canShare
          ? [
              {
                kind: 'action' as const,
                id: 'share-schedule',
                label: 'Share this schedule…',
                onSelect: () => ctx.setShareOpen(true),
              },
            ]
          : []),
      ],
    },
    {
      id: 'project',
      label: 'Project',
      items: [
        // Recently deleted (#2494) — offered to every member, not just those who
        // can restore: seeing that a task still exists is the recovery, and each
        // row carries its own server-decided `can_restore`.
        ...(projectId
          ? [
              {
                kind: 'action' as const,
                id: 'task-trash',
                label: 'Recently deleted…',
                onSelect: () => ctx.setTaskTrashOpen(true),
              },
            ]
          : []),
      ],
    },
  ];
}

/**
 * The three structure acts as menu rows, for the collapsed `Structure ▾`
 * trigger and for the demoted group.
 *
 * Same names, same chords, same disabled reasoning as the buttons — a control
 * that changes identity when it moves is a control the user has to find again.
 */
function structureOverflowItems(ctx: {
  handleAddPhase: () => void;
  onGroup: () => void;
  onUngroup: () => void;
  groupTarget: GroupTarget;
  ungroupTarget: UngroupTarget;
  readOnly: boolean;
  pending: boolean;
}): ToolbarOverflowItem[] {
  return [
    {
      kind: 'action',
      id: 'add-phase',
      label: 'Add phase',
      disabled: ctx.readOnly || ctx.pending,
      onSelect: ctx.handleAddPhase,
      shortcut: formatChord('mod+alt+p'),
      ariaKeyShortcuts: 'Alt+Meta+P',
    },
    {
      kind: 'action',
      id: 'group-rows',
      label: 'Group into a phase',
      disabled: ctx.readOnly || ctx.pending || ctx.groupTarget.blocked !== null,
      onSelect: ctx.onGroup,
      shortcut: formatChord('mod+alt+g'),
      ariaKeyShortcuts: 'Alt+Meta+G',
    },
    {
      kind: 'action',
      id: 'ungroup-rows',
      label: 'Ungroup',
      disabled: ctx.readOnly || ctx.pending || ctx.ungroupTarget.blocked !== null,
      onSelect: ctx.onUngroup,
      shortcut: formatChord('mod+alt+shift+g'),
      ariaKeyShortcuts: 'Alt+Shift+Meta+G',
    },
  ];
}

/**
 * Everything that is not in the bar, split by WHY.
 *
 * The split is not cosmetic. "No room at this width" is a true sentence about a
 * control the ladder overruled and a **false** one about a control the person
 * deliberately left unpinned — and a heading that lies about why a button moved
 * is worse than no heading, because it sends them resizing the window to get
 * back something only the Display menu can return. So the reason is the
 * grouping key: pinned-but-overruled reads "no room at this width", unpinned
 * reads "turn on in Display".
 *
 * Each row keeps the name and the chord its toolbar button carries, so the menu
 * teaches the way to stop needing the menu. Nothing appears here that is also in
 * the bar — one identity at a time — and nothing appears here that the reader
 * has no rights to (web rule 302: absent, not demoted).
 */
function buildDemotedItems(ctx: {
  composition: ToolbarComposition;
  structurePlacement: StructurePlacement | 'absent';
  projectId: string | null;
  hasEditRights: boolean;
  readOnly: boolean;
  handleScrollToToday: () => void;
  handleAddMilestone: () => void;
  handleAddPhase: () => void;
  onGroup: () => void;
  onUngroup: () => void;
  groupTarget: GroupTarget;
  ungroupTarget: UngroupTarget;
  createPending: boolean;
  restructurePending: boolean;
  scheduleExport: ReturnType<typeof useScheduleExport>;
  pins: ToolbarPins;
  legendCollapsed: boolean;
  onToggleLegend: () => void;
  planStateLabel: string | undefined;
  onOpenOverview: () => void;
}): { crowdedOut: ToolbarOverflowItem[]; unpinned: ToolbarOverflowItem[] } {
  // Read hides authoring rows here exactly as it does in the bar (#3748).
  const authoring = ctx.projectId !== null && ctx.hasEditRights && !ctx.readOnly;
  const rows: Array<{ pinned: boolean; item: ToolbarOverflowItem }> = [
    // Legend has no pin to opt into — it is always "wanted" in the bar, so a
    // demotion here is always "crowded out", never "turn on in Display"
    // (#3614).
    ...(ctx.composition.legend === 'overflow'
      ? [
          {
            pinned: true,
            item: {
              kind: 'action' as const,
              id: 'legend',
              label: ctx.legendCollapsed ? 'Show legend' : 'Hide legend',
              onSelect: ctx.onToggleLegend,
            },
          },
        ]
      : []),
    ...(ctx.composition.planState === 'overflow' && ctx.planStateLabel
      ? [
          {
            pinned: true,
            item: {
              kind: 'action' as const,
              id: 'plan-state',
              label: ctx.planStateLabel,
              onSelect: ctx.onOpenOverview,
            },
          },
        ]
      : []),
    ...(ctx.composition.today === 'overflow'
      ? [
          {
            pinned: ctx.pins.today,
            item: {
              kind: 'action' as const,
              id: 'today',
              label: 'Scroll to today',
              onSelect: ctx.handleScrollToToday,
            },
          },
        ]
      : []),
    ...(authoring && ctx.composition.milestone === 'overflow'
      ? [
          {
            pinned: ctx.pins.milestone,
            item: {
              kind: 'action' as const,
              id: 'add-milestone',
              label: 'Add milestone',
              disabled: ctx.createPending,
              onSelect: ctx.handleAddMilestone,
              // ⌘M, matching the only binding that exists (`keyBindings['mod+m']`)
              // and the bar button's own label. This read ⌥⌘M until #3115 — a
              // chord bound to nothing, which mattered little while the entry was
              // a corner case and matters a lot now that unpinned is the default
              // and this menu is where people first meet the command.
              shortcut: formatChord('mod+m'),
              ariaKeyShortcuts: 'Meta+M',
            },
          },
        ]
      : []),
    ...(ctx.structurePlacement === 'overflow'
      ? structureOverflowItems({
          handleAddPhase: ctx.handleAddPhase,
          onGroup: ctx.onGroup,
          onUngroup: ctx.onUngroup,
          groupTarget: ctx.groupTarget,
          ungroupTarget: ctx.ungroupTarget,
          readOnly: ctx.readOnly,
          pending: ctx.createPending || ctx.restructurePending,
        }).map((item) => ({ pinned: ctx.pins.structure, item }))
      : []),
    // Export PDF goes through the reason split like every other demoted
    // control rather than landing quietly beside "Export to MS Project".
    // Sorting it by topic would have read better and would have dropped the
    // one thing a user who just lost a visible button actually needs: why.
    ...(ctx.projectId && ctx.composition.pdf === 'overflow'
      ? [
          {
            pinned: ctx.pins.exportPdf,
            item: {
              kind: 'action' as const,
              id: 'export-pdf',
              label: ctx.scheduleExport.blocked
                ? `Export schedule as PDF… (${ctx.scheduleExport.blocked.short})`
                : 'Export schedule as PDF…',
              disabled: !ctx.scheduleExport.canExport,
              onSelect: ctx.scheduleExport.openDialog,
              shortcut: formatChord('mod+shift+e'),
              ariaKeyShortcuts: 'Shift+Meta+E',
            },
          },
        ]
      : []),
  ];
  return {
    crowdedOut: rows.filter((r) => r.pinned).map((r) => r.item),
    unpinned: rows.filter((r) => !r.pinned).map((r) => r.item),
  };
}

interface ScheduleToolbarProps {
  /**
   * Reverses one structural act from the session trail (ADR-0880, #2974). Passed down
   * rather than hooked here so the mutation, its toast, and the trail's `markUndone`
   * stay in one place — the toolbar renders the control, it does not own the act.
   */
  onUndoStructuralAct: (entryId: number, operationId: string) => void;
  undoPending: boolean;
  /**
   * Handle on the Display menu's trigger, so the how-to bar can hand focus to it when
   * dismissed (#3134). Owned by `ScheduleView` because the bar and the toolbar are
   * siblings — the toolbar only forwards it.
   */
  displayTriggerRef: RefObject<HTMLButtonElement | null>;
  /**
   * Handle on the toolbar's "Legend" button, so the legend panel's own close
   * control can hand focus back to it when the panel unmounts itself (#3614)
   * — same pattern as `displayTriggerRef` above. Owned by `ScheduleView`
   * because the button and the legend panel are siblings there.
   */
  legendTriggerRef: RefObject<HTMLButtonElement | null>;
  /** Per-person outline chrome (#2959) — surfaced in the Display menu. */
  displayOptions: ScheduleDisplayOptions;
  onToggleDisplayOption: (key: ScheduleDisplayOptionKey) => void;
  /**
   * Whether this user may author at all — distinct from `readOnly`, which is
   * also true for an editor who chose Read. Without rights the authoring
   * apparatus is absent rather than disabled (#2949).
   */
  hasEditRights: boolean;
  /**
   * May this reader author dependency edges? (#3053)
   *
   * Read ONLY by the View-only badge, which `hasEditRights` places — and which
   * would otherwise tell a Resource Manager they cannot "change anything here"
   * while they hold drag-to-link. The two permissions are not nested, so the
   * badge cannot be derived from one of them.
   */
  canLinkDependencies: boolean;
  isMobile: boolean;
  projectId: string | null;
  readOnly: boolean;
  showAddForm: boolean;
  /** Where this toolbar's insert will land (#2957) — stated, then performed. */
  insertTarget: InsertTarget;
  /** Performs `insertTarget`. Owned by ScheduleView so the two cannot diverge. */
  onAddTask: () => void;
  handleAddMilestone: () => void;
  handleAddPhase: () => void;
  /** Name of the focused row `+ Phase` would adopt, or null (#2951). */
  phaseAdoptionName: string | null;
  /** Group / Ungroup (#2955) — what each would act on, and how to perform it. */
  groupTarget: GroupTarget;
  ungroupTarget: UngroupTarget;
  onGroup: () => void;
  onUngroup: () => void;
  restructurePending: boolean;
  createPending: boolean;
  buildModeActive: boolean;
  /** `S23` — selection size and the bulk-edit opener, for the `···` row. */
  bulkEditSelectionCount: number;
  onBulkEdit?: () => void;
  authorMode: ScheduleAuthorMode;
  onToggleAuthorMode: () => void;
  /** The active baseline's name once settled (#3748) — the chip's Author readout. */
  activeBaselineName: string | undefined;
  setCheatsheetOpen: Dispatch<SetStateAction<boolean>>;
  pendingCount: number;
  projectDetail: ReturnType<typeof useProject>['data'];
  visibleTasks: Task[];
  /** `visibleTasks` with folded recurring occurrences put back: what the chip counts. */
  countedTasks: Task[];
  cpmLeafSummaryIds: ReadonlySet<string>;
  effectiveViewMode: 'grid' | 'timeline';
  showCpOnly: boolean;
  setShowCpOnly: Dispatch<SetStateAction<boolean>>;
  focusModeEnabled: boolean;
  setFocusModeEnabled: Dispatch<SetStateAction<boolean>>;
  showCriticalOnly: boolean;
  setShowCriticalOnly: Dispatch<SetStateAction<boolean>>;
  showMilestonesOnly: boolean;
  setShowMilestonesOnly: Dispatch<SetStateAction<boolean>>;
  visible: ColWidthsHook['visible'];
  toggleColumn: ColWidthsHook['toggleColumn'];
  chartPrefs: ChartPrefsHook['prefs'];
  setDependencyLinesVisible: ChartPrefsHook['setDependencyLinesVisible'];
  activeNamePlacement: NamePlacement;
  setTaskNamePlacement: ChartPrefsHook['setTaskNamePlacement'];
  setProgressPillsVisible: ChartPrefsHook['setProgressPillsVisible'];
  /** Undefined when the project has no sprint window to draw (#2738). */
  setSprintBandsVisible: ChartPrefsHook['setSprintBandsVisible'] | undefined;
  /** Undefined when the project has no baseline to draw (#3821, #5609). */
  setBaselineBarsVisible: ChartPrefsHook['setBaselineBarsVisible'] | undefined;
  drawnBaselineName: string | undefined;
  hiddenChartCount: number;
  breakpoint: ReturnType<typeof useBreakpoint>;
  handleScrollToToday: () => void;
  engine: GanttEngine | null;
  canImport: boolean;
  isExporting: boolean;
  exportProject: ReturnType<typeof useExportMsProject>['exportProject'];
  scheduleExport: ReturnType<typeof useScheduleExport>;
  canShare: boolean;
  canCaptureBaseline: boolean;
  setImportOpen: Dispatch<SetStateAction<boolean>>;
  canImportCsv: boolean;
  setCsvImportOpen: Dispatch<SetStateAction<boolean>>;
  setShareOpen: Dispatch<SetStateAction<boolean>>;
  setCaptureBaselineConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setBaselineManagerOpen: Dispatch<SetStateAction<boolean>>;
  setTaskTrashOpen: Dispatch<SetStateAction<boolean>>;
}

function ScheduleToolbar(props: ScheduleToolbarProps) {
  const navigate = useNavigate();
  const {
    bulkEditSelectionCount,
    onBulkEdit,
    isMobile,
    projectId,
    readOnly,
    displayOptions,
    onToggleDisplayOption,
    displayTriggerRef,
    legendTriggerRef,
    hasEditRights,
    canLinkDependencies,
    showAddForm,
    insertTarget,
    onAddTask,
    handleAddMilestone,
    handleAddPhase,
    phaseAdoptionName,
    groupTarget,
    ungroupTarget,
    onGroup,
    onUngroup,
    restructurePending,
    createPending,
    buildModeActive,
    authorMode,
    onToggleAuthorMode,
    activeBaselineName,
    setCheatsheetOpen,
    pendingCount,
    projectDetail,
    visibleTasks,
    countedTasks,
    cpmLeafSummaryIds,
    effectiveViewMode,
    showCpOnly,
    setShowCpOnly,
    focusModeEnabled,
    setFocusModeEnabled,
    showCriticalOnly,
    setShowCriticalOnly,
    showMilestonesOnly,
    setShowMilestonesOnly,
    visible,
    toggleColumn,
    chartPrefs,
    setDependencyLinesVisible,
    activeNamePlacement,
    setTaskNamePlacement,
    setProgressPillsVisible,
    setSprintBandsVisible,
    setBaselineBarsVisible,
    drawnBaselineName,
    hiddenChartCount,
    breakpoint,
    handleScrollToToday,
    engine,
    canImport,
    isExporting,
    exportProject,
    scheduleExport,
    canShare,
    canCaptureBaseline,
    setImportOpen,
    canImportCsv,
    setCsvImportOpen,
    setShareOpen,
    setCaptureBaselineConfirmOpen,
    setBaselineManagerOpen,
    setTaskTrashOpen,
  } = props;

  // --- Fit ladder (#3076) ------------------------------------------------
  // The bar's default composition asks for ~1,862px and the widest desktop
  // gives it 1,648, so before this it clipped at EVERY supported width and the
  // parent's `overflow-hidden` ate the difference in silence. `useToolbarFit`
  // measures and walks the ladder until the contents fit.
  //
  // Deliberately NOT `overflow-x-auto`: scrolling would satisfy "reachable"
  // and break two other things. It establishes a clipping context on both
  // axes, which would clip every in-flow `absolute` popover in this bar —
  // Display, the mode chip, the trail, `···` (web rule 290's overlay
  // corollary) — and it leaves a control's location dependent on a scroll
  // offset nothing announces. The ladder demotes instead, so every control has
  // exactly one place at any given width.
  const sidebarCollapsed = useShellStore((st) => st.sidebarCollapsed);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const overflowSlotRef = useRef<HTMLButtonElement>(null);
  const demotionLiveRef = useRef<HTMLSpanElement>(null);
  // Read here too (alongside `ScheduleLegendToggle`'s own subscription, #3614)
  // only so the demoted overflow row below can state which way the toggle
  // currently goes — both read the SAME external store, so they cannot drift.
  const { collapsed: legendCollapsed, toggle: toggleLegend } = useScheduleLegendCollapsed();
  const isDemoReadOnly = useDemoMode().isDemoReadOnly;
  const ladder = isDemoReadOnly ? DEMO_TOOLBAR_LADDER : TOOLBAR_LADDER;
  // Everything that changes the bar's NATURAL width without changing its box,
  // so the loop re-measures on a pin toggle, a mode flip, rights resolving, or
  // the trail gaining its first entry — none of which a ResizeObserver can see.
  const inventorySignature = [
    displayOptions.pinMilestone,
    displayOptions.pinExportPdf,
    displayOptions.pinCounts,
    displayOptions.pinToday,
    displayOptions.structureButtons,
    hasEditRights,
    readOnly,
    buildModeActive,
    authorMode,
    activeBaselineName ?? '',
    // The mode chip's word and the plan-state readout both change width (#3260).
    projectDetail?.lifecycle ?? '',
    projectId ?? '',
    pendingCount > 0,
    visibleTasks.length,
    countedTasks.length,
    sidebarCollapsed,
  ].join('|');
  const { step: fitStep } = useToolbarFit(toolbarRef, !isMobile, inventorySignature, ladder);
  useDemotionAnnounce({
    toolbarRef,
    overflowTriggerRef: overflowSlotRef,
    liveRegionRef: demotionLiveRef,
    step: fitStep,
    overflowLabel: 'Project actions',
  });
  const pins = pinsFromDisplayOptions(displayOptions);
  const composition = resolveComposition(pins, fitStep, ladder);
  // Structure is edit-rights gated independently of the pin: without rights the
  // apparatus is absent, not demoted (web rule 302), so it never reaches `···`.
  // Absent in Read too (#3748): the mode chip leads the bar and says how to get
  // to Author, so an inert structure control would only repeat that, dimmed.
  const structurePlacement =
    hasEditRights && !readOnly && projectId ? composition.structure : 'absent';

  // The whole toolbar is desktop-only (mobile is forced to full-width Timeline,
  // #1670), so it renders nothing on a phone.
  if (isMobile) return null;

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Schedule toolbar"
      data-fit-step={fitStep}
      // `flex-nowrap` + every child `shrink-0` is what makes the overflow REAL
      // and therefore measurable. A child that squeezes instead hides the
      // condition the ladder reads — which is exactly how the session trail's
      // label came to wrap inside this 40px strip.
      className="flex flex-nowrap items-center gap-2 px-4 h-10 border-b border-neutral-border bg-neutral-surface-raised flex-shrink-0"
    >
      {/* The mode control (#3076 rung 8, merged to one control in #3263). One
          chip at every width, always showing its value. It has no `overflow`
          state at all — a mode you have to open a menu to read is a mode you
          forget you are in, and the cost of that is typing into a plan you
          believe is read-only. Absent without edit rights: a Read/Author toggle
          is meaningless when there is no mode to leave, and the View-only badge
          takes its place.

          First in the bar since #3748: it decides whether every authoring
          control after it exists, so it is read before them, not after. */}
      {buildModeActive && hasEditRights && (
        <ScheduleModeChip
          mode={authorMode}
          onToggleMode={onToggleAuthorMode}
          onShowCheatsheet={() => setCheatsheetOpen(true)}
          baselineName={activeBaselineName}
          word={authorModeWord(projectDetail?.lifecycle)}
        />
      )}
      {buildModeActive && !hasEditRights && (
        <ScheduleViewOnlyBadge
          canLinkDependencies={canLinkDependencies}
          baselineName={activeBaselineName}
        />
      )}
      {/* "+ Item" button — shown when a project is selected AND the user is
          authoring. A viewer never sees it (#2949), and since #3748 neither
          does an editor who chose Read: the mode chip ahead of it states how to
          get to Author, and a dimmed button beside that sentence would only
          repeat it with less information.

          Since #2957 it performs whatever `insertTarget` names, and the
          statement beside it says which — so the toolbar's insert is the
          cursor's bidding *declared* rather than guessed at. `aria-expanded`
          is only meaningful on the branch that still opens the create form. */}
      {projectId && hasEditRights && !readOnly && (
        <button
          type="button"
          onClick={onAddTask}
          // Inert while the focused row is still unnamed. `⏎` there SAVES —
          // `EditableCell`'s `emptyIsNoop` makes a second Enter on a blank row a
          // calm no-op — so a button that claims to add one would be lying, and
          // an enabled button that blurred the cell and then did nothing
          // observable would be worse. The user has rights here, so this is
          // present-and-inert with a refusal that explains itself, which is what
          // web rule 302 asks for on that side of the split.
          disabled={insertTarget.kind === 'unnamed'}
          aria-label={ROW_VOCABULARY.create.toolbarLabel}
          // The accessible NAME stays stable across all three branches — a
          // control renaming itself as the cursor moves is disorienting. The
          // qualification rides on `aria-describedby`, which is announced on
          // focus rather than on every row move (web rule 194's concern).
          aria-describedby={
            hasEditRights && describeInsertTarget(insertTarget) !== null
              ? INSERT_TARGET_STATEMENT_ID
              : undefined
          }
          aria-expanded={insertTarget.kind === 'none' ? showAddForm : undefined}
          title={describeInsertTarget(insertTarget) ?? undefined}
          className="border border-neutral-border rounded-control h-7 px-3 text-xs font-medium flex-shrink-0
              focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none
              hover:border-brand-primary hover:text-brand-primary
              disabled:bg-neutral-surface-sunken disabled:text-neutral-text-disabled disabled:border-neutral-border disabled:cursor-not-allowed"
        >
          {ROW_VOCABULARY.create.toolbarButton}
        </button>
      )}
      {/* Where that button will land its row (#2957). Adjacent to `+ Item`
          rather than after the `+ Milestone` / `+ Phase` peers, because it
          states what THIS control does and a sentence sitting flush against a
          different button reads as annotating that one — the same
          position-implies-the-wrong-thing defect this issue is about, one level
          up. Not in `BuildModeHintStrip` either: the strip teaches the keyboard
          mode, not one control's outcome. Absent without edit rights. */}
      <ScheduleInsertTargetStatement
        target={insertTarget}
        hasEditRights={hasEditRights && !readOnly}
        density={composition.sentence}
      />
      {/* "+ Milestone" peer button (#340). Absent without edit rights (#2949)
          and, since #3748, in Read.
          Unpinned or demoted it moves into `···` (#3076) rather than
          disappearing; the entry there carries the same name and chord. */}
      {projectId && hasEditRights && !readOnly && composition.milestone === 'bar' && (
        <ScheduleAddMilestoneButton onAddMilestone={handleAddMilestone} pending={createPending} />
      )}
      {/* Phase / Group / Ungroup (#2955) — the three structure controls, behind one
          Display option that starts OFF.

          The gate is a ruling, not a bug: `⌥⌘G` and `⇥` already make phases, and the
          #2959 persona panel split on whether these earn permanent toolbar width, so
          the default takes the leaner reading. The Display menu's Outline section
          restores them, which is also the pointer-only user's way *in* — the chords are
          a complete keyboard path, and turning the group on once is a complete pointer
          path. Same edit-rights gate as "+ Item" / "+ Milestone": absent without
          rights and in Read (#2949, #3748). */}
      {structurePlacement === 'bar' && (
        <>
          <ScheduleAddPhaseButton
            onAddPhase={handleAddPhase}
            disabled={readOnly}
            pending={createPending || restructurePending}
            adoptsRowName={phaseAdoptionName}
          />
          <ScheduleStructureButtons
            group={groupTarget}
            ungroup={ungroupTarget}
            onGroup={onGroup}
            onUngroup={onUngroup}
            pending={restructurePending}
            readOnly={readOnly}
          />
        </>
      )}
      {/* One `Structure ▾` trigger before the trio demotes (#3076 rung 4). A
          collapse, not a demotion: three related acts stay together under a
          name that says what they do, rather than scattering into a menu whose
          other rows are project-level acts. */}
      {structurePlacement === 'collapsed' && (
        <ToolbarOverflowMenu
          triggerAriaLabel="Structure"
          triggerLabel={<span className="whitespace-nowrap">Structure</span>}
          items={structureOverflowItems({
            handleAddPhase,
            onGroup,
            onUngroup,
            groupTarget,
            ungroupTarget,
            readOnly,
            pending: createPending || restructurePending,
          })}
        />
      )}
      {/* Only while the collapsed rail hides the sidebar's ⌘K opener (#3895). */}
      {sidebarCollapsed && <ScheduleSearchButton />}
      {/* Session trail (#2948). Lives in the toolbar rather than the Forecast
          strip the prototype drew it in: that strip early-returns whenever there
          is no Monte Carlo result yet, which is exactly the fresh project where
          someone is authoring structure. It renders null with no acts, so a
          viewer never sees it. */}
      <SessionTrail
        projectId={props.projectId}
        onUndo={props.onUndoStructuralAct}
        undoPending={props.undoPending}
        compact={composition.trail === 'min'}
      />
      {/* Show the badge for in-flight optimistic edits, and also while a
          freshly-imported sample's first post-import CPM pass is still pending
          (recalculated_at null) so the demo never reads as broken (#1053). */}
      <RecalculatingBadge
        isVisible={
          pendingCount > 0 ||
          (projectDetail?.is_sample === true && projectDetail?.recalculated_at == null)
        }
        compact={composition.recalc === 'min'}
      />

      {/* The spacer holds at every width, so authoring stays left and reading
          stays right and no control crosses the gap as the bar compacts — the
          thing you looked at last time is in the same half of the bar.
          `data-toolbar-spacer` is what lets the fit measurement charge it its
          floor rather than its stretch (see `measureToolbarContent`). */}
      <div data-toolbar-spacer className="flex-1 min-w-[8px]" />

      {/* Plan state (#3260): read-only, links to Overview. Shortens with the counts. */}
      {projectId && composition.planState === 'bar' && (
        <PlanStateReadout
          projectId={projectId}
          lifecycle={projectDetail?.lifecycle}
          canAuthor={hasEditRights}
          baselineName={activeBaselineName}
          compact={composition.counts === 'mid' || composition.counts === 'min'}
        />
      )}

      {/* Project-health summary chip (#248) — standalone read-only status. */}
      <ScheduleSummaryChip
        visibleTasks={countedTasks}
        cpmLeafSummaryIds={cpmLeafSummaryIds}
        density={composition.counts}
        scheduleStale={projectDetail?.schedule_failed_at != null}
      />

      <div aria-hidden="true" className="mx-0.5 h-5 w-px bg-neutral-border shrink-0" />

      {/* Grid↔Timeline layout toggle (issue 1221). */}
      <ScheduleViewModeToggle />

      {/* Legend show/hide (#3614). The legend defaults to open on a user's
          first-ever visit and closed on every visit after (see
          useScheduleLegendCollapsed) — this button, and the legend panel's own
          close control, are the two ways back in once it is closed. Placed
          beside the Grid/Timeline toggle rather than inside the Display
          popover: unlike the render/view filters that live there, this does
          not change what the canvas draws, only whether a reference panel
          floats over it. Demotes into `···` first on the fit ladder (rung
          `legend-overflow`, before Export PDF) — the least essential command
          in the bar, not one of the five pinnable controls. */}
      {composition.legend === 'bar' && <ScheduleLegendToggle triggerRef={legendTriggerRef} />}

      {/* Show cluster (#1741) — the Display popover is the single home for the
          four view/render filters plus (in Grid mode) column visibility. */}
      <ScheduleDisplayMenu
        displayOptions={displayOptions}
        onToggleDisplayOption={onToggleDisplayOption}
        triggerRef={displayTriggerRef}
        showCpOnly={showCpOnly}
        setShowCpOnly={setShowCpOnly}
        focusModeEnabled={focusModeEnabled}
        setFocusModeEnabled={setFocusModeEnabled}
        showCriticalOnly={showCriticalOnly}
        setShowCriticalOnly={setShowCriticalOnly}
        showMilestonesOnly={showMilestonesOnly}
        setShowMilestonesOnly={setShowMilestonesOnly}
        columns={
          // Derived from the SAME predicate the outline renders through
          // (#2960), so the menu cannot offer a column this surface does not
          // draw — on Timeline that is `wbs` alone, and Start / Finish / Owner
          // are absent rather than present-and-inert (web rule 302).
          surfaceToggleableColumns(effectiveViewMode).map((col) => ({
            id: col,
            label: COLUMN_MENU_LABELS[col],
            checked: visible[col],
            onChange: () => toggleColumn(col),
          }))
        }
        chart={{
          dependencyLinesVisible: chartPrefs.dependencyLinesVisible,
          setDependencyLinesVisible,
          viewMode: effectiveViewMode,
          taskNamePlacement: activeNamePlacement,
          setTaskNamePlacement: (v) => setTaskNamePlacement(effectiveViewMode, v),
          progressPillsVisible: chartPrefs.progressPillsVisible,
          setProgressPillsVisible,
          sprintBandsVisible: chartPrefs.sprintBandsVisible,
          setSprintBandsVisible,
          baselineBarsVisible: chartPrefs.baselineBarsVisible,
          setBaselineBarsVisible,
          drawnBaselineName,
        }}
        hiddenChartCount={hiddenChartCount}
        iconOnly={breakpoint !== 'lg'}
        toolbarPins={
          // The pin rows a READER can arrange are gated one by one, not behind
          // a single `hasEditRights` guard on the section.
          //
          // Three of the five controls here — Export PDF, the counts readout
          // and Today — are offered to a viewer in the bar itself (they carry
          // no rights gate on their own render), so a section-level guard would
          // show someone a control and then deny them any say over whether it
          // takes toolbar width. That is the coarse-client-guard failure: it
          // strands capability the server never withheld, and it is invisible
          // from the API side because no endpoint is involved. Only the two
          // authoring rows follow `hasEditRights`, matching the gate on the
          // buttons they govern (rule 302: absent, not disabled).
          {
            rows: [
              ...(hasEditRights
                ? [
                    {
                      id: 'pin-milestone',
                      label: 'Milestone',
                      checked: displayOptions.pinMilestone,
                      where: placementLabel(composition.milestone),
                      onToggle: () => onToggleDisplayOption('pinMilestone'),
                    },
                    {
                      id: 'structure-buttons',
                      label: 'Phase, Group and Ungroup buttons',
                      checked: displayOptions.structureButtons,
                      where: placementLabel(composition.structure),
                      onToggle: () => onToggleDisplayOption('structureButtons'),
                    },
                  ]
                : []),
              {
                id: 'pin-export-pdf',
                label: 'Export PDF',
                checked: displayOptions.pinExportPdf,
                where: placementLabel(composition.pdf),
                onToggle: () => onToggleDisplayOption('pinExportPdf'),
              },
              {
                id: 'pin-counts',
                label: 'Task and critical counts',
                checked: displayOptions.pinCounts,
                where: placementLabel(composition.counts),
                onToggle: () => onToggleDisplayOption('pinCounts'),
              },
              {
                id: 'pin-today',
                label: 'Today',
                checked: displayOptions.pinToday,
                where: placementLabel(composition.today),
                onToggle: () => onToggleDisplayOption('pinToday'),
              },
              // Shown, inert, and explained — two rows rather than silence,
              // so the list is a complete inventory of the bar and a user
              // learns that zoom and the mode chip *collapse* rather than
              // vanish.
              {
                id: 'locked-tier-a',
                // Named for what this reader actually has: a viewer has no
                // `+ Item`, so listing it as "always in the toolbar" would
                // be a claim about a control that is not there.
                // …and an editor in Read has no `+ Item` either (#3748).
                label: !hasEditRights
                  ? 'Grid / Timeline, Display, Actions'
                  : readOnly
                    ? 'Grid / Timeline, Display, Actions, mode'
                    : 'Item, Grid / Timeline, Display, Actions, mode',
                sub: 'Always in the toolbar.',
                checked: true,
                where: 'always',
                locked: true,
              },
              {
                id: 'locked-state',
                // `mode` moved up to the tier-A row in #3263 and is no longer
                // in this one's ternary — it is one chip at every width now,
                // so "collapse when narrow" stopped being true of it. This
                // popover is the product's only answer to "where did my
                // button go" (rule 343(f)), so a stale sentence here sends
                // someone resizing a window for a shape change that will
                // never come.
                label: 'Zoom, engine status',
                sub: 'Always present; collapse when narrow.',
                checked: true,
                where: 'always',
                locked: true,
              },
            ],
            footer: pinFooterSentence(
              // A viewer has no authoring controls, so their pins are not
              // "pinned but crowded out" — they are not applicable, and
              // counting them would report a shortfall that no amount of
              // widening could fix.
              // Same for an editor in Read, whose authoring controls are absent (#3748).
              !readOnly ? pins : { ...pins, milestone: false, structure: false },
              composition,
            ),
          }
        }
      />

      <div aria-hidden="true" className="mx-0.5 h-5 w-px bg-neutral-border shrink-0" />

      {/* Time cluster (#1741) — timeline navigation: jump-to-today, zoom, quarter toggle. */}
      <div
        role="group"
        aria-label="Timeline navigation"
        className="flex shrink-0 items-center gap-1"
      >
        {/* "Today" button (rule 82). The last tier-A control to demote, and the
            only one that ever does — a Team Member's whole set is otherwise
            untouched by the ladder at any width. */}
        {composition.today === 'bar' && (
          <button
            type="button"
            onClick={handleScrollToToday}
            className="border border-neutral-border rounded-control h-7 px-3 text-xs font-medium flex-shrink-0 focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none"
          >
            Today
          </button>
        )}
        <ZoomControl
          onFit={() => engine?.fitToProject()}
          collapsed={composition.zoom === 'collapsed'}
        />
        <QuarterModeControl />
      </div>

      {/* Schedule PDF export (#2703) — a dedicated, primary toolbar button.
          Previously buried in the ⋯ overflow and hidden below `md` entirely;
          the client-ready PDF is a weekly-cadence, client-facing task for the
          PM/PMO personas (steering pack, exec prep), not a secondary action.
          Primary classification (rule 110): visible with a short label at
          every width the toolbar itself renders (≥ md — the toolbar is
          desktop-only, see `isMobile` above), full label at lg — same
          treatment as the "Today" / "Fit to project" buttons in the Time
          cluster. Disabled (not hidden) when nothing is exportable so it
          stays discoverable, matching the disabled-not-hidden convention the
          overflow entry used. */}
      {projectId && composition.pdf === 'bar' && (
        <button
          type="button"
          onClick={scheduleExport.openDialog}
          disabled={!scheduleExport.canExport}
          aria-label="Export schedule as PDF"
          title={
            scheduleExport.blocked?.reason ??
            `Export schedule as PDF (${formatChord('mod+shift+e')})`
          }
          aria-describedby={scheduleExport.blocked ? 'schedule-export-blocked' : undefined}
          // not a placeholder (rule 122 scope): disabled when there is nothing to export (boundary)
          className="inline-flex items-center gap-1.5 border border-neutral-border rounded-control h-7 px-3 text-xs font-medium flex-shrink-0
            focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
            focus-visible:ring-offset-neutral-surface
            focus-visible:outline-none hover:border-brand-primary hover:text-brand-primary
            disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:border-neutral-border disabled:hover:text-inherit"
        >
          <FilePdfIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          Export<span className="hidden lg:inline"> PDF</span>
          {scheduleExport.blocked && (
            <span id="schedule-export-blocked" className="sr-only">
              {scheduleExport.blocked.reason}
            </span>
          )}
        </button>
      )}

      <div aria-hidden="true" className="mx-0.5 h-5 w-px bg-neutral-border shrink-0" />
      {/* Project actions — always present so Import/Export are discoverable
          at every width. Labeled `Actions ▾` at lg, because a bare `⋯` names
          none of the only-entry-point commands behind it; below lg it drops to
          the glyph, matching the Display trigger, where width is scarcest. The
          accessible name stays "Project actions", which contains the visible
          word (WCAG 2.5.3). */}
      {/* Polite, and written to only on a demotion. Mounted unconditionally so
          the region is already in the accessibility tree when its text
          changes — a live region created in the same commit as its content is
          announced inconsistently across AT (rule 297/335). */}
      <span
        ref={demotionLiveRef}
        role="status"
        aria-live="polite"
        data-testid="schedule-demotion-live"
        className="sr-only"
      />
      {(projectId || breakpoint === 'sm') && (
        <ToolbarOverflowMenu
          triggerRef={overflowSlotRef}
          triggerAriaLabel="Project actions"
          triggerLabel={
            breakpoint === 'lg' ? <span className="whitespace-nowrap">Actions</span> : undefined
          }
          // Widened past the ToolbarOverflowMenu default (240) — this menu's
          // longest rows ("Import from spreadsheet (CSV/Excel)…") wrap at the
          // default width now that the popover no longer shrink-wraps its
          // content (#3701).
          width={320}
          sections={buildOverflowSections({
            ...buildDemotedItems({
              composition,
              structurePlacement,
              projectId,
              hasEditRights,
              readOnly,
              handleScrollToToday,
              handleAddMilestone,
              handleAddPhase,
              onGroup,
              onUngroup,
              groupTarget,
              ungroupTarget,
              createPending,
              restructurePending,
              scheduleExport,
              pins,
              legendCollapsed,
              onToggleLegend: toggleLegend,
              planStateLabel: planStateMenuLabel(projectDetail?.lifecycle, hasEditRights),
              onOpenOverview: () => void navigate(`/projects/${projectId}/overview`),
            }),
            selectionCount: bulkEditSelectionCount,
            onBulkEdit,
            projectId,
            canImport,
            canShare,
            canCaptureBaseline,
            isExporting,
            exportProject,
            setImportOpen,
            canImportCsv,
            setCsvImportOpen,
            setShareOpen,
            setCaptureBaselineConfirmOpen,
            setBaselineManagerOpen,
            setTaskTrashOpen,
          })}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ScheduleMainArea — the central surface below the toolbar: the mobile
// list-timeline on phones, else the desktop split-pane (WBS table + splitter in
// Grid mode) with the canvas timeline / empty state, the floating legend, and
// the unscheduled gutter. Extracted from ScheduleView's return (#2081); markup,
// ternaries, and guards are verbatim.
// ---------------------------------------------------------------------------

interface ScheduleMainAreaProps {
  /** Shell v2's link stubs, row minimap and breadcrumb; null on shell v1. */
  linkStubs: LinkStubHost | null;
  foldAll?: FoldAllControl;
  /** Shell v2 (#5106): the grid footer summary, or null on v1. */
  gridFooter: ReactNode;
  /**
   * Shell v2 (#4796): where the persistent legend sits — `null` on v1, where the
   * floating toggleable legend renders instead. The timeline-header placement
   * is the toolbar ladder's relocation rung; the legend itself never folds.
   */
  shellV2LegendPlacement: 'bar' | 'timeline-header' | null;
  /** Shell v2 on a phone (#5106): the toolbar's filters, its Today, and the legend above the list. */
  mobileV2: ComponentProps<typeof MobileSchedule>['v2'] | null;
  /** The shared filter's verdict per row; empty when nothing is filtering. */
  rowFilter: ScheduleFilterClassification;
  /**
   * Is drag-to-link on offer? (#3053) Distinct from `readOnly`, which is the
   * task-content gate — the two roles they admit are not nested. Threaded down so
   * the legend's standing "drag the handle" line goes with the handle itself.
   */
  canLinkDependencies: boolean;
  /**
   * Handle on the toolbar's "Legend" button, so the legend panel's own close
   * control can hand focus back to it when the panel unmounts itself (#3614).
   * Owned by `ScheduleView` — the toolbar and this surface are siblings there.
   */
  legendTriggerRef: RefObject<HTMLButtonElement | null>;
  isMobile: boolean;
  allTasks: Task[];
  projectId: string | null;
  readOnly: boolean;
  /** The reader chose Read mode; says nothing about permission. */
  readMode: boolean;
  /**
   * May this reader author a given row? (web rule 302, #2960)
   *
   * Distinct from `readOnly`, which is also true for an editor who chose Read
   * mode — and per-ROW, because the server's `task.can_edit` is a settled answer
   * that outranks the project role. Same resolver the outline's row menu uses.
   */
  canEditRow: (task: Task) => boolean;
  /** Is the outline panel rendered on this surface? (#2960) — the same predicate
   *  the canvas overlay offsets are computed from, so the two cannot disagree. */
  outlineRendered: boolean;
  /**
   * A template apply is still writing this project's rows, and nothing has landed
   * yet (#3312) — resolved in `ScheduleView`, which owns the `?templateApplication=`
   * id and polls the application. Swaps the blank/empty state for a seeding
   * skeleton on every surface: desktop canvas, outline, and mobile.
   */
  scheduleSeeding: boolean;
  isLoading: boolean;
  error: ReturnType<typeof useScheduleTasks>['error'];
  setShowAddForm: Dispatch<SetStateAction<boolean>>;
  timelineContainerRef: RefObject<HTMLDivElement | null>;
  setTimelineContainer: (node: HTMLDivElement | null) => void;
  visibleTasks: Task[];
  pendingTaskIds: Map<string, string>;
  taskListScrollRef: RefObject<HTMLDivElement | null>;
  widths: ColWidthsHook['widths'];
  visible: ColWidthsHook['visible'];
  setWidth: ColWidthsHook['setWidth'];
  totalWidth: number;
  summaryIds: Set<string>;
  /**
   * Rows in each summary's subtree — what the fold caret and the row's own
   * `N inside` / `N hidden` statement are derived from (#3025). Descendants,
   * not direct children: folding a phase hides the whole subtree, so that is
   * the number both fold states are talking about.
   *
   * This was computed in `ScheduleView` and handed only to the *print* panel;
   * the live outline's `TaskListPanel` never received it, so every caret on the
   * real Schedule fell back to `childCount = 0` and said "Collapse Mobilization"
   * with no count at all. The tooltip-only rendering was the visible half of the
   * defect; this was the half that made even the `aria-label` empty.
   */
  childCountById: ComponentProps<typeof TaskListPanel>['childCountById'];
  expandedIds: Set<string>;
  toggleExpand: (id: string) => void;
  focusChainIds: Set<string> | undefined;
  depChipsById: Map<string, TaskDepChips>;
  setHoveredTaskId: (id: string | null) => void;
  hoveredTaskId: string | null;
  handleAddDependencyRequest: (taskId: string, direction?: DependencyDirection) => void;
  sprintsById: ComponentProps<typeof TaskListPanel>['sprintsById'];
  getSprintDownstream: (taskId: string) => number;
  hoverSprintDownstream: number;
  onOutlineClickCapture: (e: ReactMouseEvent<HTMLElement>) => void;
  visiblePhaseInWaitingIds: Set<string>;
  handleAddPhaseFirstChild: (phaseTaskId: string) => void;
  pendingAutoEditId: string | null;
  setPendingAutoEditId: Dispatch<SetStateAction<string | null>>;
  plannedByPhase: ComponentProps<typeof TaskListPanel>['plannedByPhase'];
  resourcePool: ComponentProps<typeof TaskListPanel>['resourcePool'];
  buildModeActive: boolean;
  handleCommitDraftRow: (name: string) => void;
  handleImportFile: () => void;
  /** Shell v2 only (#5106): "Add phase" on the blank canvas. Absent on v1. */
  handleAddPhase?: () => void;
  blankProjectFacts: ComponentProps<typeof BlankProjectStart>['facts'];
  /** Applying a template to this empty project (#3423). Absent without the role. */
  templateApply?: ComponentProps<typeof BlankProjectStart>['templateApply'];
  canvasScrollRef: RefObject<HTMLDivElement | null>;
  handleCanvasScroll: () => void;
  links: ComponentProps<typeof CanvasScheduleTimeline>['links'];
  /** Every dependency, unfiltered by what the chart currently paints. */
  allLinks: TaskLink[];
  /** Sprint-window bands for the canvas (#2738), row-indexed against visibleTasks. */
  sprintBands: ComponentProps<typeof CanvasScheduleTimeline>['sprintBands'];
  /** Cadence-rail cells for the canvas (#3012), addressed by date, not by row. */
  cadenceSegments: ComponentProps<typeof CanvasScheduleTimeline>['cadenceSegments'];
  /** Rail cells with no band under them (#3060) — the ARIA overlay's only
   *  channel for a sprint that has no committed work on this screen. */
  emptySprints: ComponentProps<typeof CanvasScheduleTimeline>['emptySprints'];
  zoomLevel: ComponentProps<typeof CanvasScheduleTimeline>['zoomLevel'];
  chartOptions: ComponentProps<typeof CanvasScheduleTimeline>['chartOptions'];
  baselineSlipShown: boolean;
  baselineLabel: string | undefined;
  baselineNote?: string;
  /** Names a drawn non-active baseline; empty otherwise (ADR-1756 U2). */
  drawnBaselineChip: ReactNode;
  handleEngineReady: (eng: GanttEngine) => void;
  mcResult: ReturnType<typeof useMonteCarloResult>['data'];
  scheduleScales: GanttScaleData | null;
  panelWidth: number;
  sprints: ComponentProps<typeof UnscheduledGutter>['sprints'];
  effectiveMethodology: Methodology;
  /** Resolved delivery mode per task id (#2737). */
  rowModes: Map<string, RowMode>;
  defaultMode: DeliveryMode | undefined;
  legendModes: ScheduleLegendV2Props['modes'];
  density: ScheduleLegendV2Props['density'];
  sprintWindowWord: ScheduleLegendV2Props['sprintWindowWord'];
  /** Opens the classification popover on a row (#2736); omitted when read-only. */
  onClassifyRequest?: (taskId: string) => void;
  /** Commit a pointer-drag rearrangement of the outline (#2954). */
  onMoveRow?: (plan: OutlineMovePlan) => void;
  /** Open the "Move to…" picker for a row (#2954). */
  onMoveToRequest?: (taskId: string) => void;
  /** Sink for the drag's running "what this drop would do" sentence (#2954). */
  onAnnounce?: (sentence: string) => void;
  /** Whether this role may link tasks, which needs more than editing them does. */
  canLink: boolean;
  /** Selects tasks in the outline; navigation only, so a viewer has it too. */
  onShowTasks: (taskIds: string[]) => void;
  /** Footer append-at-the-end (#2957) — undefined for a reader with no rights. */
  onAppendTaskAtEnd?: () => void;
  /** Read mode: the footer stays present and inert. */
  appendAtEndReadOnly?: boolean;
}

/**
 * Row-menu items for a Timeline right-click (#2978).
 *
 * Deliberately a SHORTER menu than the Grid's. The Grid builder needs a context
 * object assembled from a dozen row-local values (editing state, dep chips,
 * sprint membership, classification) that simply do not exist in Timeline, where
 * there is no DOM row. Rather than fabricate that context, this offers the
 * structural operations `BuildModeApi` exposes directly — which are the ones a
 * right-click on a bar is actually reaching for.
 *
 * Anything absent here is still reachable from the Grid. A short menu that works
 * beats a long one assembled from placeholder state.
 */
function timelineRowMenuItems(
  buildMode: BuildModeApi,
  taskId: string,
  // Only the two flags the milestone toggle needs (#3256). Passed rather than
  // looked up so this stays a pure builder — the Timeline has no DOM row, which is
  // the whole reason this menu exists separately from the Grid's.
  row: { isMilestone: boolean; isSummary: boolean },
  onMoveToRequest?: (taskId: string) => void,
): RowMenuItem[] {
  const isMilestoneRow = row.isMilestone;
  const isSummaryRow = row.isSummary;
  return [
    {
      key: 'indent',
      label: 'Indent',
      onSelect: () => buildMode.indent(taskId),
    },
    {
      key: 'outdent',
      label: 'Outdent',
      onSelect: () => buildMode.outdent(taskId),
    },
    // The pointer drag's named twin (web rule 311(d) / 320(a)). A drag can
    // reparent anywhere the keys cannot reach, so a surface that offers the
    // gesture and not this is a WCAG 2.1.1 failure — and the outline's own row
    // menu has carried it since #2954, so leaving it out here would be exactly
    // the divergence #2960 exists to close.
    ...(onMoveToRequest
      ? [{ key: 'move-to', label: 'Move to…', onSelect: () => onMoveToRequest(taskId) }]
      : []),
    {
      key: 'insert-below',
      label: ROW_VOCABULARY.create.insertBelowMenu,
      onSelect: () => buildMode.insertBelow(taskId),
    },
    {
      // The outline's twin of the list row's item (#3256). It carried no `disabled`
      // at all, so a phase here offered the act with nothing to stop it.
      key: 'milestone',
      label: isMilestoneRow ? 'Milestone' : 'Make a milestone',
      checked: isMilestoneRow,
      disabled: isSummaryRow,
      disabledReason: isSummaryRow ? MILESTONE_REFUSES_SUMMARY : undefined,
      onSelect: () =>
        isMilestoneRow ? buildMode.convertToTask(taskId) : buildMode.convertToMilestone(taskId),
    },
    {
      key: 'duplicate',
      label: 'Duplicate',
      onSelect: () => buildMode.duplicateSubtree(taskId),
    },
    {
      key: 'delete',
      label: 'Delete',
      destructive: true,
      onSelect: () => buildMode.deleteTask(taskId),
    },
  ];
}

/**
 * `ScheduleMainArea`'s empty-canvas state, in priority order: an AGILE
 * methodology mismatch, then a still-writing template seed, then a blank
 * build-mode canvas, then the plain "add a task" empty state. See the call
 * site's comments for why each one outranks the next.
 */
function ScheduleMainAreaEmptyState({
  effectiveMethodology,
  projectId,
  itl,
  scheduleSeeding,
  buildModeActive,
  blankProjectFacts,
  templateApply,
  readOnly,
  handleImportFile,
  handleAddPhase,
  setShowAddForm,
}: Pick<
  ScheduleMainAreaProps,
  | 'effectiveMethodology'
  | 'projectId'
  | 'scheduleSeeding'
  | 'buildModeActive'
  | 'blankProjectFacts'
  | 'templateApply'
  | 'readOnly'
  | 'handleImportFile'
  | 'handleAddPhase'
  | 'setShowAddForm'
> & { itl: ReturnType<typeof useIterationLabel> }) {
  if (scheduleSeeding) {
    // #3312: a template apply is still writing. Fully replaces the blank
    // canvas rather than layering over it. That canvas's whole sentence is
    // "this empty project is a plan surface YOU fill" — an empty horizon
    // plus an aside of ways to fill it — and that is wrong right now,
    // because the user is not the one filling it. Drawing the ruler behind
    // a skeleton says "still empty" at the same moment the skeleton says
    // "filling", and the reader believes the ruler, because it is the
    // larger element. AGILE keeps priority above: that project has no
    // schedule to build regardless of what is being written into it.
    return <ScheduleSeedingState />;
  }
  if (effectiveMethodology === 'AGILE') {
    // After the seeding wait, which is a truer answer while a template is still
    // writing. No blank canvas or build affordances here: an Agile team plans in
    // the Grid and in iterations.
    return (
      <AgileScheduleEmptyState
        projectId={projectId}
        iterationPlural={itl.plural}
        templateApply={readOnly ? undefined : templateApply}
      />
    );
  }
  if (buildModeActive) {
    // #2733: a blank project is a canvas, not a card. The horizon draws
    // against the chosen calendar so an empty project reads as a plan
    // surface, and the fill options sit quietly at the edge so they do not
    // compete with the live row already holding the caret in the outline.
    return (
      <BlankProjectStart
        facts={blankProjectFacts}
        templateApply={readOnly ? undefined : templateApply}
        onImportFile={readOnly ? undefined : handleImportFile}
        onAddPhase={readOnly ? undefined : handleAddPhase}
      />
    );
  }
  return (
    <ScheduleEmptyState
      onAddTask={readOnly ? undefined : () => setShowAddForm(true)}
      // `handleAddPhase` is only passed under shell v2, so it doubles as the flag.
      onImport={readOnly || !handleAddPhase ? undefined : handleImportFile}
      onAddPhase={readOnly ? undefined : handleAddPhase}
    />
  );
}

/**
 * Shell v2 grid footer (#5106 "one warning, where it is"): the one place the
 * grid says how many rows are in trouble. The per-row "no committed start" chips
 * roll up into this single count, which is also the filter's switch.
 */
function ScheduleGridFooterV2({
  tasks,
  width,
  noStartOnly,
  onToggleNoStart,
}: {
  tasks: Task[];
  width: number;
  noStartOnly: boolean;
  onToggleNoStart: () => void;
}) {
  const w = gridWarnings(tasks);
  return (
    <div
      data-testid="schedule-grid-footer"
      className="absolute bottom-0 left-0 z-10 flex h-8 items-center gap-3 border-t border-neutral-border bg-neutral-surface-raised px-3 text-xs text-neutral-text-secondary"
      style={{ width }}
    >
      <span>{gridFooterText(w)}</span>
      {(w.noCommittedStart > 0 || noStartOnly) && (
        <button
          type="button"
          aria-pressed={noStartOnly}
          onClick={onToggleNoStart}
          data-testid="schedule-no-start-filter"
          className="rounded-chip border border-semantic-at-risk px-2 py-0.5 text-semantic-at-risk hover:bg-neutral-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
        >
          {w.noCommittedStart} no committed start · {noStartOnly ? 'show all' : 'show'}
        </button>
      )}
    </div>
  );
}

function ScheduleMainArea(props: ScheduleMainAreaProps) {
  // The marker lane's v2 Commit label and definitions (#5106) read the same flag.
  const shellV2 = useFeatureFlag(SCHEDULE_SHELL_V2_FLAG);
  // The canvas scroll spacer's height is the engine's row model expressed in the
  // DOM (#2997) — it is what makes the last row reachable. Read through the hook
  // so a pointer-class flip resizes it, not just the canvas.
  const rowHeight = useRowHeight();
  // The other half of that spacer: its origin. The cadence rail grows the chart
  // header band, and a spacer still sized from the ruler alone makes the last
  // row unreachable by exactly the rail's height (#3012).
  const chartHeaderHeight = useChartHeaderHeight();
  // The split pane, measured once for BOTH writers of `widths.task` — the
  // splitter and the outline header's own Task resize handle (#2960). Two
  // controls over one persisted value must enforce and announce one range, or
  // the narrower is a decorative promise and the wider is the escape hatch.
  const paneWidth = useObservedWidth(props.timelineContainerRef);
  // Right-click over the BAR TRACK (#2978). The outline's rows are real DOM on
  // both layouts since #2960 and carry the full row menu; the track is a canvas,
  // so a right-click there produced the browser's "Save Image As…" menu with
  // nothing of the plan on offer. The row is resolved from the pointer's y
  // instead (`timelineRowIndexAt`).
  //
  // Deliberately NOT by re-enabling pointer events on ScheduleAriaOverlay: that
  // `pointerEvents: 'none'` is load-bearing — the canvas beneath needs the
  // pointer for drag-to-reschedule and drag-to-link.
  const timelineBuildMode = useBuildMode();
  const [timelineMenu, setTimelineMenu] = useState<{
    anchor: { x: number; y: number };
    taskId: string;
  } | null>(null);
  // The open menu's row, for the flags the milestone toggle reads (#3256).
  const timelineMenuRow = timelineMenu
    ? props.allTasks.find((t) => t.id === timelineMenu.taskId)
    : undefined;

  const {
    foldAll,
    isMobile,
    allTasks,
    projectId,
    readOnly,
    readMode,
    canEditRow,
    outlineRendered,
    scheduleSeeding,
    isLoading,
    error,
    setShowAddForm,
    setTimelineContainer,
    visibleTasks,
    pendingTaskIds,
    taskListScrollRef,
    widths,
    visible,
    setWidth,
    totalWidth,
    summaryIds,
    childCountById,
    expandedIds,
    toggleExpand,
    focusChainIds,
    depChipsById,
    setHoveredTaskId,
    hoveredTaskId,
    handleAddDependencyRequest,
    sprintsById,
    getSprintDownstream,
    hoverSprintDownstream,
    onOutlineClickCapture,
    visiblePhaseInWaitingIds,
    handleAddPhaseFirstChild,
    pendingAutoEditId,
    setPendingAutoEditId,
    plannedByPhase,
    resourcePool,
    buildModeActive,
    handleCommitDraftRow,
    handleImportFile,
    blankProjectFacts,
    canvasScrollRef,
    handleCanvasScroll,
    links,
    sprintBands,
    emptySprints,
    cadenceSegments,
    zoomLevel,
    chartOptions,
    handleEngineReady,
    mcResult,
    scheduleScales,
    panelWidth,
    sprints,
    effectiveMethodology,
    rowModes,
    defaultMode,
    onClassifyRequest,
    onMoveRow,
    onMoveToRequest,
    onAnnounce,
    canLink,
    onShowTasks,
    onAppendTaskAtEnd,
    appendAtEndReadOnly,
  } = props;

  const itl = useIterationLabel(projectId ?? undefined);
  const totalCanvasWidth = scheduleScales?.totalWidth ?? 0;
  const maxTaskWidth = maxTaskWidthFor(paneWidth, totalWidth - widths.task, widths.task);
  // The bar track's floor, taken out of the pane before the outline gets the rest
  // (#3279). Only the Timeline surface passes this — the Grid has no bar track, so
  // there is nothing there for the outline to crowd out.
  const outlineCoarsePointer = useIsCoarsePointer();
  const outlineLeftReserve = resolveOutlineLeftReserve(
    outlineCoarsePointer,
    !readOnly,
    shownWbsWidth(visible, widths),
  );
  const outlinePaneWidth = outlinePaneWidthFor(
    paneWidth,
    totalWidth,
    SPLITTER_WIDTH,
    outlineLeftReserve,
  );

  /**
   * Where the canvas actually starts — which is NOT `panelWidth` once the clamp
   * fires (#3344).
   *
   * `panelWidth` is the outline's *asked-for* width (its columns plus the two
   * left lanes). `outlinePaneWidth` is what it was *given*, and `TaskListPanel`
   * paints at that with `overflow-hidden`. The overlays that hang off the
   * outline's right edge — the legend, and the unscheduled tray, whose header,
   * rail and card strip are all `paddingLeft`-ed by this number — must use the
   * width that exists on screen, or they indent past the canvas by the amount
   * the outline was clipped and push their own content out of the viewport.
   *
   * This was already wrong before the float columns: at 1280 with the sidebar
   * expanded the eight-column outline asked for 738 against a 708px budget, so
   * the tray was 30px out and nobody noticed. Two more columns took the gap to
   * 142 and pushed the tray's cards off the right edge — visible only as six
   * unrelated gutter specs failing, because `toBeVisible()` is the assertion
   * that finally sees it (web rule 370's own lesson, from the other side).
   *
   * The milestone pulse (`panelWidth` at its `x` offset) has the same defect and
   * is NOT fixed here: it lives in a sibling component that never sees
   * `paneWidth`, so correcting it means hoisting the measurement rather than
   * changing an argument. Filed separately rather than folded in.
   */
  const overlayAnchorWidth = panelWidth > 0 ? outlinePaneWidth : 0;

  if (isMobile) {
    // Dedicated mobile-first Schedule surface (#1671, ADR-0348) — a DOM
    // list-timeline that replaces the desktop canvas below md. Owns its own
    // loading/error/empty states; edits delegate to the shared TaskDetailDrawer
    // (mounted below) via scheduleStore.selectedTaskId.
    return (
      <MobileSchedule
        tasks={allTasks}
        projectId={projectId}
        readOnly={readOnly}
        readMode={readMode}
        isLoading={isLoading}
        error={error}
        onAddTask={() => setShowAddForm(true)}
        effectiveMethodology={effectiveMethodology}
        seeding={scheduleSeeding}
        templateApply={readOnly ? undefined : props.templateApply}
        v2={props.mobileV2 ?? undefined}
        rowModes={rowModes}
        defaultMode={defaultMode}
        sprints={sprints}
        links={props.allLinks}
        canLink={canLink}
      />
    );
  }

  // What the outline holds below its last row: the append footer, and the room
  // kept clear for the v2 grid footer. The canvas spacer carries the same
  // height, or the scroll sync pulls the outline back before its end is reached.
  const outlineTailHeight = outlineRendered
    ? (onAppendTaskAtEnd ? rowHeight : 0) + (props.gridFooter ? 32 : 0)
    : 0;

  return (
    <>
      {props.linkStubs && (
        <AncestorBreadcrumb
          tasks={visibleTasks}
          engine={props.linkStubs.engine}
          canvasScrollRef={canvasScrollRef}
          onGoTo={props.linkStubs.onGoTo}
        />
      )}
      {/* A methodology flip to AGILE hides Schedule from the nav
          (methodologyTabs.ts) but never touches the dates it holds (#2619) —
          without this, a project with a real CPM schedule renders the ordinary
          populated surface with nothing saying it now sits outside the project's
          workflow. Above the split pane and outside `canvasScrollRef`, so the
          one signal on this surface cannot be scrolled off screen.

          Gated on `allTasks` (UNFILTERED), never `visibleTasks` — this is a
          statement about the project, not about the active filter, and a filter
          hiding every row would otherwise silence it (rule 388). It is also what
          lets the copy stay count-free honestly: `visibleTasks` and Calendar's
          dated set are different denominators for the same fact. The desktop
          early returns above have already resolved `isLoading` / `error`, so
          `allTasks` here can never be a loading `[]` (rule 392). */}
      {allTasks.length > 0 && effectiveMethodology === 'AGILE' && (
        <MethodologyMismatchBanner
          projectId={projectId}
          className="mx-6 mt-2"
          message="This project is configured as Agile, but it already has a schedule — these dates stay reachable even though they sit outside its workflow."
        />
      )}
      <div
        // The floor keeps rows and bars on screen when a docked tray would
        // otherwise take the whole column (rule 354(c)).
        className="relative flex flex-1 min-h-32 overflow-hidden"
        ref={setTimelineContainer}
        onClickCapture={onOutlineClickCapture}
      >
        {/* ONE outline, on BOTH surfaces (#2960). Grid and Timeline are two
            surfaces over the same row model: the same `visibleTasks`, the same
            `expandedIds`, the same markup. Timeline differs only in the column
            profile it is handed (`surfaceColumnVisibility` — WBS + Task, with
            Dur / Start / Finish / % / Owner swapped for the bar track), so
            phase bands, depth guides, fold carets, the mode gutter, the ⋮⋮ grip
            and the insert points cannot diverge between them.

            The exception is an AGILE project with nothing scheduled: its empty
            state says this view does not apply, and a live draft row beside that
            card would invite the author to fill in a form the card just said is
            not part of their workflow. */}
        {outlineRendered && (
          <>
            <TaskListPanel
              tasks={visibleTasks}
              pendingTaskIds={pendingTaskIds}
              scrollRef={taskListScrollRef}
              widths={widths}
              visible={visible}
              setWidth={setWidth}
              totalWidth={totalWidth}
              renderedWidth={outlinePaneWidth}
              maxTaskWidth={maxTaskWidth}
              summaryIds={summaryIds}
              childCountById={childCountById}
              expandedIds={expandedIds}
              onToggle={toggleExpand}
              foldAll={foldAll}
              readOnly={readOnly}
              focusChainIds={focusChainIds}
              rowFilter={props.rowFilter}
              depChipsById={depChipsById}
              onHoverChange={setHoveredTaskId}
              hoveredTaskId={hoveredTaskId}
              onAddDependencyRequest={handleAddDependencyRequest}
              sprintsById={sprintsById}
              getSprintDownstream={getSprintDownstream}
              phaseInWaitingIds={visiblePhaseInWaitingIds}
              onAddPhaseFirstChild={handleAddPhaseFirstChild}
              autoEditTaskId={pendingAutoEditId}
              onAutoEditConsumed={() => setPendingAutoEditId(null)}
              plannedByPhase={plannedByPhase}
              resourcePool={resourcePool}
              onCommitDraftRow={readOnly ? undefined : handleCommitDraftRow}
              seeding={scheduleSeeding}
              rowModes={rowModes}
              defaultMode={defaultMode}
              onClassifyRequest={onClassifyRequest}
              onMoveRow={onMoveRow}
              onMoveToRequest={onMoveToRequest}
              onAnnounce={onAnnounce}
              onAppendTaskAtEnd={onAppendTaskAtEnd}
              appendAtEndReadOnly={appendAtEndReadOnly}
              bottomReserve={props.gridFooter ? 32 : 0}
            />
            {/* Panel splitter — drag to resize the name column. Present on both
                surfaces: on the Timeline it is what makes a deeply nested WBS
                readable, since the name cell indents by `(level-1) * WBS_INDENT`
                inside a column that is now the outline's whole width budget. */}
            {props.gridFooter}
            <PanelSplitter
              currentTaskWidth={widths.task}
              setWidth={setWidth}
              maxTaskWidth={maxTaskWidth}
            />
          </>
        )}

        {visibleTasks.length === 0 ? (
          <ScheduleMainAreaEmptyState
            effectiveMethodology={effectiveMethodology}
            projectId={projectId}
            itl={itl}
            scheduleSeeding={scheduleSeeding}
            buildModeActive={buildModeActive}
            blankProjectFacts={blankProjectFacts}
            templateApply={props.templateApply}
            readOnly={readOnly}
            handleImportFile={handleImportFile}
            handleAddPhase={props.handleAddPhase}
            setShowAddForm={setShowAddForm}
          />
        ) : (
          <div
            ref={canvasScrollRef}
            data-testid="schedule-canvas-scroll"
            className="flex-1 min-w-0 overflow-auto relative z-0"
            onScroll={handleCanvasScroll}
            onContextMenu={(e) => {
              // `BuildModeProvider` is mounted for every desktop user, viewers
              // included (`buildModeActive = !isMobile`), so a non-null build
              // mode is NOT an entitlement check. Without this a viewer got a
              // context menu offering Indent, Duplicate and Delete over the bar
              // track while the outline correctly offered them nothing — web
              // rule 302: absence, not a control that refuses.
              if (!timelineBuildMode) return;
              const box = e.currentTarget.getBoundingClientRect();
              const index = timelineRowIndexAt(
                e.clientY - box.top,
                e.currentTarget.scrollTop,
                visibleTasks.length,
              );
              if (index === null) return;
              const task = visibleTasks[index];
              if (!task) return;
              // Resolved per ROW, through the same helper the outline's own row
              // menu uses — `task.canEdit` is a settled server verdict and wins
              // outright, so a row the outline correctly refuses to author must
              // not be authorable over its bar either (#2960).
              if (!canEditRow(task)) return;
              // Only now: leaving preventDefault to the miss case would suppress
              // the browser menu over the ruler and empty space too, where there
              // is nothing of ours to offer instead.
              e.preventDefault();
              timelineBuildMode.focus.focusRow(task.id);
              setTimelineMenu({ anchor: { x: e.clientX, y: e.clientY }, taskId: task.id });
            }}
          >
            {/* Scrollable content area sized to the full canvas width.
                minWidth:'100%' ensures the timeline fills the viewport even when
                the task date range is narrower than the available panel width (#92). */}
            <div
              style={{
                width: totalCanvasWidth > 0 ? totalCanvasWidth : '100%',
                minWidth: '100%',
                height: chartHeaderHeight + visibleTasks.length * rowHeight + outlineTailHeight,
                position: 'relative',
              }}
            >
              {/* Canvas layers fill the viewport. width/height driven by
                  --gantt-vw/vh CSS vars set by the engine on _applyDpr(). Using
                  100% here would resolve to totalCanvasWidth (the scroll spacer's
                  width), making position:sticky left:0 impossible to satisfy (#96). */}
              <div
                style={{
                  position: 'sticky',
                  top: 0,
                  left: 0,
                  width: 'var(--gantt-vw, 100%)',
                  height: 'var(--gantt-vh, 100%)',
                  pointerEvents: 'none',
                }}
              >
                <CanvasScheduleTimeline
                  tasks={visibleTasks}
                  allTasks={allTasks}
                  expandedIds={expandedIds}
                  links={links ?? []}
                  sprintBands={sprintBands}
                  cadenceSegments={cadenceSegments}
                  emptySprints={emptySprints}
                  rowModes={rowModes}
                  rowFilter={props.rowFilter}
                  authoring={timelineBuildMode}
                  canEditRow={canEditRow}
                  zoomLevel={zoomLevel}
                  chartOptions={chartOptions}
                  containerRef={canvasScrollRef}
                  onEngineReady={handleEngineReady}
                />
                {/* P50/P80/P95 vertical markers — scroll-synced via DOM ref writes (#333) */}
                <MonteCarloGanttMarkers
                  shellV2={shellV2}
                  result={mcResult ?? null}
                  scaleData={scheduleScales}
                  canvasScrollRef={canvasScrollRef}
                />
                {/* Today / P80 / Target labels, one 18px lane under the tiers (#4068) */}
                <TimescaleMarkerLane
                  shellV2={shellV2}
                  result={mcResult ?? null}
                  scaleData={scheduleScales}
                  canvasScrollRef={canvasScrollRef}
                />
                {props.linkStubs && (
                  <RowMinimap
                    tasks={visibleTasks}
                    engine={props.linkStubs.engine}
                    outline={props.linkStubs.outline}
                    canvasScrollRef={canvasScrollRef}
                  />
                )}
              </div>
              {props.linkStubs?.linksVisible && (
                <LinkStubLayer
                  {...props.linkStubs}
                  tasks={visibleTasks}
                  links={links ?? []}
                  scales={scheduleScales}
                  canvasScrollRef={canvasScrollRef}
                />
              )}
            </div>
          </div>
        )}

        <SprintBlastChip count={hoverSprintDownstream} />
        {/* Always mounted, so the region exists before it speaks. */}
        <div role="status" className="sr-only" data-testid="schedule-density-status">
          {densityAnnouncement(props.density ?? null)}
        </div>

        {/* Timeline row menu (#2978) — the same portal the Grid opens, reached by
            hit-testing the pointer's row rather than by a DOM row that does not
            exist in this view. */}
        {timelineMenu && timelineBuildMode && (
          <BuildModeRowMenu
            anchor={timelineMenu.anchor}
            items={timelineRowMenuItems(
              timelineBuildMode,
              timelineMenu.taskId,
              {
                isMilestone: timelineMenuRow?.isMilestone ?? false,
                isSummary: timelineMenuRow?.isSummary ?? false,
              },
              onMoveToRequest,
            )}
            onClose={() => setTimelineMenu(null)}
          />
        )}

        {/* Floating legend overlay (#474, ADR-0064) — anchored to the bottom-left of
            the canvas viewport. Hidden below `lg` per design rule 12. */}
        {props.shellV2LegendPlacement === null && (
          <ScheduleLegend
            taskListWidth={overlayAnchorWidth}
            canLink={props.canLinkDependencies}
            closeFocusRef={props.legendTriggerRef}
            baselineShown={props.chartOptions?.showBaselineBars === true}
            baselineLabel={props.baselineLabel}
            baselineSlipShown={props.baselineSlipShown}
            aboveChip={
              props.baselineLabel !== undefined && props.chartOptions?.showBaselineBars === true
            }
          />
        )}
        {props.shellV2LegendPlacement === 'timeline-header' && (
          <div
            className="pointer-events-none absolute right-2 top-1 z-10"
            style={{ left: overlayAnchorWidth + 8 }}
          >
            <div className="flex justify-end">
              <ScheduleLegendV2
                placement="timeline-header"
                baselineShown={props.chartOptions?.showBaselineBars === true}
                baselineLabel={props.baselineLabel}
                baselineNote={props.baselineNote}
                baselineSlipShown={props.baselineSlipShown}
                sprintWindowWord={props.sprintWindowWord}
                density={props.density}
                modes={props.legendModes}
              />
            </div>
          </div>
        )}
        {/* The drawn-baseline chip (ADR-1756 U2) sits bottom right, clear of the
            date tiers. Always mounted, so its live region exists before it speaks. */}
        <div
          className="pointer-events-none absolute bottom-2 right-2 z-10 hidden justify-end md:flex"
          style={{ left: overlayAnchorWidth + 8 }}
        >
          {props.drawnBaselineChip}
        </div>
      </div>

      {/* Unscheduled strip and trays (#213, #2986). Desktop only; the phone has its own two
          cards. Whether the strip shows is the component's call: its live region has to
          outlive the act that empties it (#3131). */}
      {projectId && (
        <UnscheduledGutter
          tasks={allTasks}
          projectId={projectId}
          scaleData={scheduleScales}
          canvasScrollRef={canvasScrollRef}
          sprints={sprints}
          canEdit={!readOnly}
          canLink={canLink}
          onShowTasks={onShowTasks}
        />
      )}
    </>
  );
}
