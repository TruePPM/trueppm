import { ROW_VOCABULARY } from '../rowVocabulary';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ApiSprint, DeliveryMode, Task, TaskLink, TaskStatus, Methodology } from '@/types';
import { rowModeSpeech, type RowMode } from '../deliveryModePresentation';
import { ModeChip, ModeFootLine } from '../RowModeIndicators';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useUnscheduledTasks } from '@/hooks/useUnscheduledTasks';
import { MobileUnscheduled } from '../unscheduled/MobileUnscheduled';
import { useToggleComplete } from '@/hooks/useTaskMutations';
import { toast } from '@/components/Toast';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { EmptyState } from '@/components/EmptyState';
import { AgileScheduleEmptyState } from '../AgileScheduleEmptyState';
import { MethodologyMismatchBanner } from '@/features/shell/MethodologyMismatchBanner';
import { ScheduleSeedingState } from '../ScheduleSeedingState';
import { Button } from '@/components/Button';
import { CalendarIcon, CheckIcon, GanttIcon, PlusIcon, WarningIcon } from '@/components/Icons';
import { statusRollupPhrase } from '@/features/grid/ui';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import {
  barGeometry,
  compareWbs,
  computeScheduleWindow,
  markerLeftPct,
  todayLeftPct,
  wbsDepth,
  type BarGeometry,
  type ScheduleWindow,
} from './mobileScheduleGeometry';
import {
  applyHideNonMatching,
  isRowDimmed,
  rowFilterDescription,
  type ScheduleFilterClassification,
} from '../scheduleRowFilter';
import { ApplyTemplateOffer, type ApplyTemplateOfferProps } from '../ApplyTemplateOffer';
import { MobileQuickAdd } from './MobileQuickAdd';
import { MobileQuickEditSheet } from './MobileQuickEditSheet';
import { useProject } from '@/hooks/useProject';
import { useCurrentUserResourceId } from '@/hooks/useCurrentUserResourceId';
import { foldsPlanningDetail } from '@/lib/roles';
import { keepMyTasks } from './myTasks';
import { ScheduleSearchButton } from '../ScheduleSearchButton';

const STATUS_LABEL: Record<TaskStatus, string> = {
  BACKLOG: 'Backlog',
  NOT_STARTED: 'Not started',
  IN_PROGRESS: 'In progress',
  REVIEW: 'In review',
  ON_HOLD: 'On hold',
  COMPLETE: 'Complete',
};

export interface MobileScheduleProps {
  /** The full task set for the project (WBS is resolved client-side). */
  tasks: Task[];
  projectId: string | null;
  /** True when the current role cannot create/edit — hides the "+ Task" CTA. */
  readOnly: boolean;
  /**
   * A plan author chose Read mode (ADR-0776 §5). Always false for someone without plan
   * authoring rights: they have no mode chip to leave a stored Read preference with, and
   * a row's own `canEdit` decides what they may quick-edit or complete (a Scheduler with
   * the Product Owner facet may edit a story without authoring the plan).
   */
  readMode: boolean;
  isLoading: boolean;
  error: Error | null;
  sprints?: ApiSprint[];
  /** Dependencies, for the tray's placement action (#2991). */
  links?: TaskLink[];
  /** Whether this role may link tasks. */
  canLink?: boolean;
  /** Opens the desktop-shared "add task" form (mounted by ScheduleView). */
  onAddTask: () => void;
  /** Server-resolved preset (web-rule 196, issue #2619) — AGILE hides this
   *  view's nav entry (methodologyTabs.ts), but the route stays reachable by
   *  direct URL on purpose. Drives the explanatory empty state below. */
  effectiveMethodology: Methodology;
  /**
   * A template apply is still writing this project's rows (#3312). Replaces the
   * "No items yet" card, which on a project that was just seeded from a template
   * reads as "the apply failed" rather than "it hasn't finished".
   */
  seeding?: boolean;
  /** Offers "Apply a template" on an empty project (#5579); absent when refused. */
  templateApply?: ApplyTemplateOfferProps['templateApply'];
  /**
   * Shell v2 on a phone (#5106). The v2 toolbar sits above this list and its
   * controls act here: the shared filter dims the rows it does not match, the
   * Schedule's own two toggles narrow the list (summaries stay so each row keeps
   * its phase), Today scrolls to and
   * focuses the first row still running on or after today, and the legend is
   * drawn above the list. The toolbar carries Add task, so the header's own
   * "+ Task" steps aside.
   */
  /** Each row's delivery mode, rolled up, and the mode a row without a chip is in. */
  rowModes?: ReadonlyMap<string, RowMode>;
  defaultMode?: DeliveryMode;
  v2?: {
    milestonesOnly: boolean;
    /** Hide what the filter does not match instead of dimming it. */
    onlyMatching: boolean;
    rowFilter: ScheduleFilterClassification;
    /** Bumped by the toolbar's Today; each change is one scroll. */
    todaySignal: number;
    legend: ReactNode;
  };
}

/**
 * Mobile-first Schedule surface (#1671, ADR-0348, web-rule 249) — a
 * vertically-scrolling DOM list-timeline that replaces the desktop canvas Gantt
 * below `md`. Modeled on the `MobileBoard` reflow (web-rule 193): a dedicated
 * tree gated behind `isMobile`, never a restyle of the canvas.
 *
 * Mostly read/navigate: a row tap opens the shared `TaskDetailDrawer` (via
 * `scheduleStore.selectedTaskId`) for online, `canEdit`-gated edits, or, for a
 * contributor on a row they may edit, the quick-edit sheet (#2863); leaf rows
 * offer a one-tap complete (web-rule 184), and authors get a quick-add (#1634). Scheduling and drag are delegated to
 * the drawer; offline writes are deferred to the native app (ADR-0348).
 */
export function MobileSchedule({
  tasks,
  projectId,
  readOnly,
  readMode,
  isLoading,
  error,
  onAddTask,
  effectiveMethodology,
  seeding = false,
  templateApply,
  v2,
  rowModes,
  defaultMode,
  sprints = [],
  links = [],
  canLink = false,
}: MobileScheduleProps) {
  const queryClient = useQueryClient();
  const setSelectedTaskId = useScheduleStore((s) => s.setSelectedTaskId);
  const toggleComplete = useToggleComplete();
  const itl = useIterationLabel(projectId ?? undefined);

  const unscheduled = useUnscheduledTasks(tasks);

  // The list body is every task NOT routed to the unscheduled tray, in WBS order.
  const listTasks = useMemo(() => {
    const trayIds = new Set(unscheduled.map((t) => t.id));
    return tasks.filter((t) => !trayIds.has(t.id)).sort((a, b) => compareWbs(a.wbs, b.wbs));
  }, [tasks, unscheduled]);

  // The window spans the whole list, filtered or not, so a filter never moves a bar.
  const window = useMemo(() => computeScheduleWindow(listTasks), [listTasks]);
  const milestonesOnly = v2?.milestonesOnly ?? false;
  const onlyMatching = v2?.onlyMatching ?? false;
  const rowFilter = v2?.rowFilter;
  // "My tasks" (#2863). Same `is_me` roster facts as the Calendar's toggle; until they
  // arrive the list is not narrowed, so a slow roster never flashes an empty one, and a
  // failed one is said rather than read as "nothing is yours".
  const [mineOnly, setMineOnly] = useState(false);
  const {
    resourceIds: myResourceIds,
    isLoading: mineLoading,
    isError: mineFailed,
  } = useCurrentUserResourceId(projectId ?? undefined);
  const applyMine = mineOnly && !mineLoading && !mineFailed;
  const shownTasks = useMemo(() => {
    let rows = milestonesOnly ? listTasks.filter((t) => t.isSummary || t.isMilestone) : listTasks;
    if (applyMine) rows = keepMyTasks(rows, myResourceIds);
    return rowFilter ? applyHideNonMatching(rows, rowFilter, onlyMatching) : rows;
  }, [listTasks, milestonesOnly, rowFilter, onlyMatching, applyMine, myResourceIds]);
  const myCount = useMemo(
    () => listTasks.filter((t) => t.assignees.some((a) => myResourceIds.has(a.resourceId))).length,
    [listTasks, myResourceIds],
  );

  // Contributors get the quick-edit sheet on a row they may edit; everyone else, and
  // every phase or milestone, opens the drawer as before (web rule 507, #2863).
  const quickEdits = foldsPlanningDetail(
    useProject(projectId ?? undefined).data?.shows_planning_detail,
  );
  const [quickEditId, setQuickEditId] = useState<string | null>(null);
  const quickEditTask = quickEditId ? tasks.find((t) => t.id === quickEditId) : undefined;
  const closeQuickEdit = useCallback(() => setQuickEditId(null), []);
  const openRow = (task: Task) => {
    const leaf = !task.isSummary && !task.isPhase && !task.isMilestone;
    if (quickEdits && leaf && !readMode && task.canEdit === true) setQuickEditId(task.id);
    else setSelectedTaskId(task.id);
  };

  const listRef = useRef<HTMLUListElement>(null);
  const todaySignal = v2?.todaySignal ?? 0;
  useEffect(() => {
    if (todaySignal === 0) return;
    const todayIso = new Date().toISOString().slice(0, 10);
    const target =
      shownTasks.find((t) => !t.isSummary && t.finish !== null && t.finish >= todayIso) ??
      shownTasks[shownTasks.length - 1];
    if (!target) return;
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-task-id="${CSS.escape(target.id)}"]`,
    );
    row?.scrollIntoView({ block: 'start' });
    row?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    // Only the signal triggers a scroll; a later data refresh must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [todaySignal]);

  const handleComplete = (task: Task) => {
    if (!projectId || task.isComplete) return;
    toggleComplete.mutate(
      { id: task.id, projectId, previousStatus: task.status },
      { onSuccess: () => toast.warm(`Nice — ${task.name} done.`) },
    );
  };

  const header = (
    <div className="flex min-h-11 flex-shrink-0 items-center gap-2 border-b border-neutral-border bg-neutral-surface px-4 py-2">
      <div className="min-w-0">
        <h1 className="text-base font-semibold text-neutral-text-primary">Schedule</h1>
        <p className="text-xs text-neutral-text-secondary">
          {applyMine ? `${myCount} of ` : ''}
          {listTasks.length} task{listTasks.length === 1 ? '' : 's'}
        </p>
      </div>
      {listTasks.length > 0 && (
        <button
          type="button"
          aria-pressed={mineOnly}
          onClick={() => setMineOnly(!mineOnly)}
          className={`inline-flex min-h-11 shrink-0 items-center rounded-control border px-3 text-sm font-medium
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
            ${v2 ? 'ml-auto' : ''}
            ${
              mineOnly
                ? 'border-brand-primary bg-brand-primary text-neutral-text-inverse'
                : 'border-neutral-border bg-neutral-surface text-neutral-text-secondary'
            }`}
        >
          My tasks
        </button>
      )}
      {!v2 && (
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {/* The v1 phone rail is a closed drawer, so no ⌘K opener is visible (#3895). */}
          <ScheduleSearchButton touch />
          {projectId && !readOnly && (
            <button
              type="button"
              onClick={onAddTask}
              className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-control bg-brand-primary px-3 text-sm font-medium text-neutral-text-inverse
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              <PlusIcon className="h-4 w-4" aria-hidden="true" />
              Task
            </button>
          )}
        </div>
      )}
    </div>
  );

  // Body region swaps by state; header + tray + MC card frame stays put.
  let body: ReactNode;
  if (isLoading) {
    body = <LoadingSkeleton />;
  } else if (error) {
    body = (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={WarningIcon}
        title="Couldn't load the schedule"
        description="Check your connection and try again."
        action={
          <Button
            variant="secondary"
            onClick={() => {
              if (!projectId) return;
              void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
              void queryClient.invalidateQueries({ queryKey: ['dependencies', projectId] });
            }}
          >
            Try again
          </Button>
        }
      />
    );
  } else if (tasks.length === 0 && seeding) {
    // A template apply is still writing (#3312). After `error`, which is a real
    // failure rather than a wait.
    body = <ScheduleSeedingState />;
  } else if (tasks.length === 0 && effectiveMethodology === 'AGILE') {
    body = (
      <AgileScheduleEmptyState
        projectId={projectId}
        iterationPlural={itl.plural}
        templateApply={templateApply}
      />
    );
  } else if (tasks.length === 0) {
    body = (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={CalendarIcon}
        title={ROW_VOCABULARY.empty.title}
        description={ROW_VOCABULARY.empty.mobileDescription}
        action={
          projectId && !readOnly ? (
            <>
              <Button className="min-h-11" onClick={onAddTask}>
                {ROW_VOCABULARY.create.emptyStateButton}
              </Button>
              <ApplyTemplateOffer templateApply={templateApply} />
            </>
          ) : undefined
        }
      />
    );
  } else if (listTasks.length === 0 || !window) {
    // Tasks exist but none are scheduled yet — the tray above still offers the
    // tap-to-schedule path, so this is guidance, not a dead end.
    body = (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={GanttIcon}
        title="Not scheduled yet"
        description="These tasks don't have dates yet. Open a task to set a start date, or run the scheduler, and the timeline will fill in."
      />
    );
  } else if (shownTasks.length === 0) {
    body = (
      <p
        className="px-4 py-6 text-sm text-neutral-text-secondary"
        data-testid="mobile-filter-empty"
      >
        {applyMine && myCount === 0
          ? 'No scheduled tasks are assigned to you in this project.'
          : 'No rows match the filter.'}
      </p>
    );
  } else {
    body = (
      <ul
        ref={listRef}
        className="flex-1 divide-y divide-neutral-border overflow-y-auto overscroll-contain"
      >
        {shownTasks.map((task) => (
          <MobileScheduleRow
            key={task.id}
            task={task}
            mode={rowModes?.get(task.id)}
            window={window}
            onOpen={() => openRow(task)}
            onComplete={() => handleComplete(task)}
            readMode={readMode}
            completeDisabled={toggleComplete.isPending}
            filterDimmed={rowFilter !== undefined && isRowDimmed(rowFilter, task.id)}
            filterNote={rowFilter && rowFilterDescription(rowFilter, task.id)}
          />
        ))}
        <li aria-hidden="true" className="sticky bottom-0">
          <ModeFootLine defaultMode={defaultMode} />
        </li>
      </ul>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-neutral-surface-sunken">
      {header}
      {/* The phone half of the same signal the desktop surface carries (#2619).
          Mobile already ships the EMPTY half of this fix (the AGILE branch of
          `body` above), so omitting the populated half here would recreate on
          mobile exactly the emptiness-gated blind spot this change exists to
          close. Carries its own resolved-data guard (rule 392) — `body` owns
          `isLoading` / `error`, and this sits outside it, where `tasks.length`
          would otherwise read a loading `0` as "nothing to warn about". */}
      {!isLoading && !error && tasks.length > 0 && effectiveMethodology === 'AGILE' && (
        <MethodologyMismatchBanner
          projectId={projectId}
          className="mx-4 mt-2"
          message="This project is configured as Agile, but it already has a schedule — these dates stay reachable even though they sit outside its workflow."
        />
      )}
      {/* Same gate as "+ Task" (#1634); absent where the body says this view
          does not apply or could not load. */}
      {projectId &&
        !readOnly &&
        !isLoading &&
        !error &&
        !(tasks.length === 0 && effectiveMethodology === 'AGILE') && (
          <MobileQuickAdd key={projectId} projectId={projectId} />
        )}
      {projectId && !isLoading && !error && (
        <MobileUnscheduled
          projectId={projectId}
          tasks={tasks}
          sprints={sprints}
          links={links}
          canEdit={!readOnly}
          canLink={canLink}
          onOpenTask={setSelectedTaskId}
        />
      )}
      {v2 && !isLoading && !error && listTasks.length > 0 && (
        <div className="flex-shrink-0 border-b border-neutral-border bg-neutral-surface px-4 py-1.5">
          {v2.legend}
        </div>
      )}
      {mineOnly && mineFailed && (
        <p role="alert" className="px-4 py-2 text-sm text-neutral-text-secondary">
          Couldn&apos;t load the project roster, so every task is shown.
        </p>
      )}
      {body}
      {projectId && quickEditTask && (
        <MobileQuickEditSheet
          key={quickEditTask.id}
          task={quickEditTask}
          projectId={projectId}
          onClose={closeQuickEdit}
          onOpenDetails={() => {
            setQuickEditId(null);
            setSelectedTaskId(quickEditTask.id);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

interface RowProps {
  task: Task;
  mode: RowMode | undefined;
  window: ScheduleWindow;
  onOpen: () => void;
  onComplete: () => void;
  /** Read mode (ADR-0776 §5): the row opens the drawer and offers no write. */
  readMode: boolean;
  completeDisabled: boolean;
  /** Outside the active filter: quieter, still listed and still in the same place. */
  filterDimmed: boolean;
  /** What the filter makes of the row, for `aria-description`. */
  filterNote?: string;
}

/**
 * The 44px complete checkbox, or a same-width spacer when the viewer cannot
 * complete the task — the spacer keeps every row's line-1 grid aligned whether
 * or not the control is there.
 */
function CompleteToggle({
  taskName,
  isComplete,
  canComplete,
  completeDisabled,
  justCompleted,
  setJustCompleted,
  onComplete,
}: {
  taskName: string;
  isComplete: boolean;
  canComplete: boolean;
  completeDisabled: boolean;
  justCompleted: boolean;
  setJustCompleted: (next: boolean) => void;
  onComplete: () => void;
}) {
  if (!canComplete) return <span aria-hidden="true" className="w-11 shrink-0" />;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        setJustCompleted(true);
        onComplete();
      }}
      disabled={isComplete || completeDisabled}
      aria-pressed={isComplete}
      aria-label={isComplete ? `${taskName} is complete` : `Mark ${taskName} complete`}
      className="pointer-events-auto relative z-10 grid h-11 w-11 shrink-0 place-items-center rounded-control
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
        disabled:cursor-default"
    >
      <span
        onAnimationEnd={() => setJustCompleted(false)}
        className={[
          'grid h-[18px] w-[18px] place-items-center rounded-[5px] border-[1.5px] text-xs leading-none',
          isComplete
            ? 'border-brand-primary bg-brand-primary text-neutral-text-inverse'
            : 'border-neutral-border text-transparent',
          justCompleted ? 'motion-safe:animate-checkpop' : '',
        ].join(' ')}
      >
        <CheckIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
      </span>
    </button>
  );
}

/**
 * Line 2 of a row — the shared-scale mini-timeline.
 *
 * Three distinct marks, not three styles of one: a milestone is a diamond at a
 * point, a summary group is a thin un-filled span, and a leaf task is a track
 * that also carries progress fill and the today line. All three share the
 * window's scale so rows are comparable down the list.
 */
function MiniTimelineTrack({
  isMilestone,
  isGroup,
  marker,
  geom,
  today,
  isCritical,
  isComplete,
  progress,
  dimmed,
}: {
  isMilestone: boolean;
  /** `isSummary || isPhase`; both are optional upstream, hence the undefined. */
  isGroup: boolean | undefined;
  marker: number;
  geom: BarGeometry;
  today: number | null;
  isCritical: boolean;
  isComplete: boolean;
  progress: number;
  /** Outside the active filter. A critical bar keeps its outline at full strength. */
  dimmed: boolean;
}) {
  const fade = dimmed ? 'opacity-[0.42]' : '';
  if (isMilestone) {
    return (
      <div className="relative h-3 flex-1">
        <span
          aria-hidden="true"
          style={{ left: `${marker}%` }}
          className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rotate-45 rounded-[2px] bg-brand-accent ${fade}`}
        />
      </div>
    );
  }
  if (isGroup) {
    return (
      <div className="relative h-1.5 flex-1">
        <span
          aria-hidden="true"
          style={{ left: `${geom.leftPct}%`, width: `${geom.widthPct}%` }}
          className={`absolute inset-y-0 rounded-full bg-neutral-border ${fade}`}
        />
      </div>
    );
  }
  return (
    <div
      aria-hidden="true"
      className="relative h-2.5 flex-1 overflow-hidden rounded-full bg-neutral-surface-sunken"
    >
      <div
        style={{ left: `${geom.leftPct}%`, width: `${geom.widthPct}%` }}
        className={`absolute inset-y-0 rounded-full bg-brand-primary/25 ring-1 ring-inset ${
          isCritical ? 'ring-semantic-critical' : `ring-brand-primary/30 ${fade}`
        }`}
      >
        {progress > 0 && (
          <div
            style={{ width: `${Math.min(progress, 100)}%` }}
            className={`absolute inset-y-0 left-0 rounded-full ${
              isComplete ? 'bg-semantic-on-track' : 'bg-brand-primary'
            } ${isCritical ? fade : ''}`}
          />
        )}
      </div>
      {today !== null && (
        <span
          aria-hidden="true"
          style={{ left: `${today}%` }}
          className="absolute inset-y-0 w-[1.5px] bg-semantic-at-risk opacity-60"
        />
      )}
    </div>
  );
}

function MobileScheduleRow({
  task,
  mode,
  window,
  onOpen,
  onComplete,
  readMode,
  completeDisabled,
  filterDimmed,
  filterNote,
}: RowProps) {
  const [justCompleted, setJustCompleted] = useState(false);
  const isGroup = task.isSummary || task.isPhase;
  const isMilestone = !!task.isMilestone;
  const canComplete = !isGroup && !isMilestone && !readMode && !!task.canEdit;

  const indentPx = wbsDepth(task.wbs) * 12;
  const geom = barGeometry(task, window);
  const marker = markerLeftPct(task, window);
  const today = todayLeftPct(window, Date.now());

  const datesText = isMilestone
    ? fmtUtcShort(task.finish)
    : `${fmtUtcShort(task.start)} – ${fmtUtcShort(task.finish)}`;

  // A computed status must not read as a committed one: derived announces the rollup,
  // an empty phase announces no status at all (never "Not started").
  const statusText =
    task.statusSource === 'none'
      ? 'no status'
      : task.statusSource === 'derived'
        ? statusRollupPhrase(task.status, task.statusRollupCount ?? 0)
        : STATUS_LABEL[task.status];
  const ariaLabel =
    `${task.name}, ${statusText}, ${datesText}` +
    (mode ? `, ${rowModeSpeech(mode)}` : '') +
    (task.isCritical ? ', on the critical path' : '') +
    (task.isBlocked ? ', blocked' : '');

  return (
    <li className="relative" style={{ paddingLeft: indentPx }} data-task-id={task.id}>
      {/* Full-bleed open target. An overlay button (not a wrapping button)
          keeps the complete control from nesting inside another button —
          invalid HTML that mis-announces for screen readers. The visual content
          below is pointer-events-none so taps fall through to this layer; the
          complete button re-enables pointer events and lifts above it (z-10). */}
      {/* aria-description is allowed on every role (ARIA 1.3); the rule's data predates it. */}
      {/* eslint-disable-next-line jsx-a11y/role-supports-aria-props */}
      <button
        type="button"
        onClick={onOpen}
        aria-label={ariaLabel}
        aria-description={filterNote}
        className="absolute inset-0 rounded-none active:bg-neutral-surface-sunken
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary"
      />
      <div className="pointer-events-none flex min-h-[64px] flex-col gap-1.5 px-3 py-2">
        {/* Line 1 — identity + dates + complete control */}
        <div className="flex w-full items-center gap-2">
          {/* Critical rail — grayscale-safe luminance edge, always occupies the
              slot so text never reflows (rules 234/235). */}
          <span
            aria-hidden="true"
            className={`h-4 w-1 shrink-0 rounded-full ${
              task.isCritical ? 'bg-semantic-critical' : 'bg-transparent'
            }`}
          />
          {(task.qualifiedId ?? task.shortIdDisplay) && (
            <span className="tppm-mono shrink-0 rounded-chip bg-neutral-surface-sunken px-1.5 py-0.5 text-xs text-neutral-text-secondary">
              {task.qualifiedId ?? task.shortIdDisplay}
            </span>
          )}
          <span
            className={`min-w-0 flex-1 truncate text-sm ${isGroup ? 'font-semibold' : ''} ${
              task.isComplete
                ? 'text-neutral-text-disabled line-through'
                : filterDimmed
                  ? 'text-neutral-text-secondary'
                  : 'text-neutral-text-primary'
            }`}
          >
            {task.name}
          </span>
          {/* Critical is already in the row's aria-label; the glyph is a
              redundant sighted-only cue (rule 235), so hide it from AT. */}
          {task.isCritical && (
            <WarningIcon className="h-3 w-3 shrink-0 text-semantic-critical" aria-hidden="true" />
          )}
          {task.isBlocked && (
            <span className="tppm-mono shrink-0 rounded-chip bg-semantic-at-risk-bg px-1.5 py-0.5 text-xs font-medium text-semantic-at-risk">
              Blocked
            </span>
          )}
          {/* Dates hide below 360px so a critical + blocked row never squeezes
              the name to nothing — the line-2 strip and aria-label still carry them. */}
          <span className="tppm-mono hidden shrink-0 text-xs text-neutral-text-secondary min-[360px]:inline">
            {datesText}
          </span>
          <CompleteToggle
            taskName={task.name}
            isComplete={task.isComplete}
            canComplete={canComplete}
            completeDisabled={completeDisabled}
            justCompleted={justCompleted}
            setJustCompleted={setJustCompleted}
            onComplete={onComplete}
          />
        </div>

        {/* Line 2 — the shared-scale mini-timeline */}
        <div className="flex w-full items-center gap-2 pr-11">
          <MiniTimelineTrack
            isMilestone={isMilestone}
            isGroup={isGroup}
            marker={marker}
            geom={geom}
            today={today}
            isCritical={task.isCritical}
            isComplete={task.isComplete}
            progress={task.progress}
            dimmed={filterDimmed}
          />
          {!isMilestone && !isGroup && task.progress > 0 && (
            <span className="tppm-mono shrink-0 text-xs text-neutral-text-secondary">
              {Math.round(task.progress)}%
            </span>
          )}
          <ModeChip mode={mode} />
        </div>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Unscheduled tray
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Loading skeleton (rule 248 idiom — labeled list, pulsing aria-hidden ghosts)
// ---------------------------------------------------------------------------

function LoadingSkeleton() {
  return (
    <ul role="status" aria-label="Loading schedule" className="flex flex-col gap-1 px-4 py-3">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <li
          key={i}
          aria-hidden="true"
          className="h-16 rounded-card bg-neutral-surface-sunken motion-safe:animate-pulse"
        />
      ))}
    </ul>
  );
}
