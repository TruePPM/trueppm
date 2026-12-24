import { ROW_VOCABULARY } from '../rowVocabulary';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Task, TaskStatus } from '@/types';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useUnscheduledTasks } from '@/hooks/useUnscheduledTasks';
import { useToggleComplete } from '@/hooks/useTaskMutations';
import { toast } from '@/components/Toast';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { EmptyState } from '@/components/EmptyState';
import { MethodologyEmptyState } from '@/features/shell/MethodologyEmptyState';
import { MethodologyMismatchBanner } from '@/features/shell/MethodologyMismatchBanner';
import { ScheduleSeedingState } from '../ScheduleSeedingState';
import { Button } from '@/components/Button';
import {
  CalendarIcon,
  CheckIcon,
  ChevronRightIcon,
  GanttIcon,
  PlusIcon,
  WarningIcon,
} from '@/components/Icons';
import { statusRollupPhrase } from '@/features/grid/ui';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import type { Methodology } from '@/types';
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
import { MobileQuickAdd } from './MobileQuickAdd';
import { ScheduleSearchButton } from '../ScheduleSearchButton';

const UNSCHEDULED_COLLAPSED_KEY = 'trueppm.mobile.schedule.unscheduled.collapsed';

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
  isLoading: boolean;
  error: Error | null;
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
  /**
   * Shell v2 on a phone (#5106). The v2 toolbar sits above this list and its
   * controls act here: the shared filter dims the rows it does not match, the
   * Schedule's own two toggles narrow the list (summaries stay so each row keeps
   * its phase), Today scrolls to and
   * focuses the first row still running on or after today, and the legend is
   * drawn above the list. The toolbar carries Add task, so the header's own
   * "+ Task" steps aside.
   */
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
 * `scheduleStore.selectedTaskId`) for online, `canEdit`-gated edits; leaf rows
 * offer a one-tap complete (web-rule 184), and authors get a quick-add (#1634). Scheduling and drag are delegated to
 * the drawer; offline writes are deferred to the native app (ADR-0348).
 */
export function MobileSchedule({
  tasks,
  projectId,
  readOnly,
  isLoading,
  error,
  onAddTask,
  effectiveMethodology,
  seeding = false,
  v2,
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
  const shownTasks = useMemo(() => {
    const rows = milestonesOnly ? listTasks.filter((t) => t.isSummary || t.isMilestone) : listTasks;
    return rowFilter ? applyHideNonMatching(rows, rowFilter, onlyMatching) : rows;
  }, [listTasks, milestonesOnly, rowFilter, onlyMatching]);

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
          {listTasks.length} task{listTasks.length === 1 ? '' : 's'}
        </p>
      </div>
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
  } else if (tasks.length === 0 && effectiveMethodology === 'AGILE') {
    // AGILE hides this view's nav entry (methodologyTabs.ts), but the route
    // stays reachable by direct URL on purpose (issue #2619).
    body = (
      <MethodologyEmptyState
        className="h-full bg-neutral-surface"
        projectId={projectId}
        icon={CalendarIcon}
        title="Schedule isn't part of this project's workflow"
        description={`This project runs on ${itl.lowerPlural}, not a phase-gated schedule.`}
        adminHint={`If a full CPM schedule fits better here, switch the methodology in Settings.`}
        primaryLabel={`Go to ${itl.plural}`}
        primaryTo={projectId ? `/projects/${projectId}/sprints` : '#'}
      />
    );
  } else if (tasks.length === 0 && seeding) {
    // A template apply is still writing (#3312). After the AGILE branch, which
    // says this view does not apply at all, and after `error`, which is a real
    // failure rather than a wait.
    body = <ScheduleSeedingState />;
  } else if (tasks.length === 0) {
    body = (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={CalendarIcon}
        title={ROW_VOCABULARY.empty.title}
        description={ROW_VOCABULARY.empty.mobileDescription}
        action={
          projectId && !readOnly ? (
            <Button onClick={onAddTask}>{ROW_VOCABULARY.create.emptyStateButton}</Button>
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
        No rows match the filter.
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
            window={window}
            onOpen={() => setSelectedTaskId(task.id)}
            onComplete={() => handleComplete(task)}
            completeDisabled={toggleComplete.isPending}
            filterDimmed={rowFilter !== undefined && isRowDimmed(rowFilter, task.id)}
            filterNote={rowFilter && rowFilterDescription(rowFilter, task.id)}
          />
        ))}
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
      <UnscheduledTray tasks={unscheduled} onOpen={(id) => setSelectedTaskId(id)} />
      {v2 && !isLoading && !error && listTasks.length > 0 && (
        <div className="flex-shrink-0 border-b border-neutral-border bg-neutral-surface px-4 py-1.5">
          {v2.legend}
        </div>
      )}
      {body}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

interface RowProps {
  task: Task;
  window: ScheduleWindow;
  onOpen: () => void;
  onComplete: () => void;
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
  window,
  onOpen,
  onComplete,
  completeDisabled,
  filterDimmed,
  filterNote,
}: RowProps) {
  const [justCompleted, setJustCompleted] = useState(false);
  const isGroup = task.isSummary || task.isPhase;
  const isMilestone = !!task.isMilestone;
  const canComplete = !isGroup && !isMilestone && !!task.canEdit;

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
        </div>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Unscheduled tray
// ---------------------------------------------------------------------------

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(UNSCHEDULED_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

interface TrayProps {
  tasks: Task[];
  onOpen: (id: string) => void;
}

function UnscheduledTray({ tasks, onOpen }: TrayProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => readCollapsed());
  const prevCount = useRef(tasks.length);

  // Auto-expand once when unscheduled work first appears, mirroring the desktop
  // gutter — a task that just fell out of a plan shouldn't hide behind a chevron.
  useEffect(() => {
    if (prevCount.current === 0 && tasks.length > 0) setCollapsed(false);
    prevCount.current = tasks.length;
  }, [tasks.length]);

  const toggle = () => {
    setCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem(UNSCHEDULED_COLLAPSED_KEY, String(next));
      } catch {
        // Non-fatal — private mode / disabled storage just loses persistence.
      }
      return next;
    });
  };

  // No tasks → no tray at all (absence is the empty state).
  if (tasks.length === 0) return null;

  return (
    <div className="flex-shrink-0 border-b border-neutral-border bg-neutral-surface">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-controls="mobile-unscheduled-list"
        className="flex min-h-11 w-full items-center gap-2 px-4 text-sm font-medium text-neutral-text-primary
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={`h-4 w-4 text-neutral-text-secondary motion-safe:transition-transform ${
            collapsed ? '' : 'rotate-90'
          }`}
        />
        Unscheduled
        <span className="tppm-mono ml-auto rounded-chip bg-semantic-at-risk-bg px-1.5 py-0.5 text-xs text-semantic-at-risk">
          {tasks.length}
        </span>
      </button>
      {/* Capped so a run of quick-adds (#1634) cannot push the timeline off screen. */}
      {!collapsed && (
        <ul
          id="mobile-unscheduled-list"
          className="max-h-[30vh] divide-y divide-neutral-border overflow-y-auto"
        >
          {tasks.map((task) => (
            <li key={task.id}>
              <button
                type="button"
                onClick={() => onOpen(task.id)}
                aria-label={`${task.name}, unscheduled — open to set a start date`}
                className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left active:bg-neutral-surface-sunken
                  focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary"
              >
                {(task.qualifiedId ?? task.shortIdDisplay) && (
                  <span className="tppm-mono shrink-0 rounded-chip bg-neutral-surface-sunken px-1.5 py-0.5 text-xs text-neutral-text-secondary">
                    {task.qualifiedId ?? task.shortIdDisplay}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-sm text-neutral-text-primary">
                  {task.name}
                </span>
                <span className="shrink-0 text-xs text-neutral-text-secondary">Schedule ›</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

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
