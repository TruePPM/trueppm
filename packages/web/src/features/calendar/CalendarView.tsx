/**
 * CalendarView — month/week calendar with chip-fragment task overlays.
 *
 * URL params managed by useCalendarFilter:
 *   ?calView=month|week   (defaults to month)
 *   ?calAnchor=YYYY-MM-DD (defaults to today)
 *
 * Design decisions (from architect + VoC reviews):
 *   - Explicit is_milestone field used — never infer from duration==0
 *   - Fragment chips for multi-week tasks (never truncated mid-row)
 *   - Month view is the default; week toggle in toolbar
 *   - Mobile (< 768px): vertical date-grouped list instead of grid
 *   - Today button + prev/next chevrons for navigation
 *
 * Clicking a chip or milestone selects the task and opens an inline detail
 * banner (name, dates, status, assignees) with a link to the full task detail
 * route. The task object is already loaded for chip rendering, so the banner
 * reuses it — no extra fetch.
 */

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { Methodology, Task, TaskStatus } from '@/types';
import { useCalendarFilter } from './useCalendarFilter';
import { useCalendarWorkingTime } from './useCalendarWorkingTime';
import { CalendarGrid } from './CalendarGrid';
import { CalendarViewModeToggle } from './CalendarViewModeToggle';
import {
  parseUTCDate,
  formatViewLabel,
  formatDayLabel,
  buildChips,
  buildMilestoneMarks,
  viewWindowBounds,
  filterTasksByResource,
  describeWeekSprints,
  type WeekStartDay,
  type WorkingTimeInputs,
} from './calendarUtils';
import { statusRollupPhrase } from '@/features/grid/ui';
import { useCalendarTasks } from '@/hooks/useCalendarTasks';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { useSprints } from '@/hooks/useSprints';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useCurrentUserResourceId } from '@/hooks/useCurrentUserResourceId';
import { todayLocalIso } from '@/features/schedule/scheduleUtils';
import { ROLE_MEMBER } from '@/lib/roles';
import { QueryErrorState } from '@/components/QueryErrorState';
import { EmptyState } from '@/components/EmptyState';
import { MethodologyEmptyState } from '@/features/shell/MethodologyEmptyState';
import { MethodologyMismatchBanner } from '@/features/shell/MethodologyMismatchBanner';
import { Button } from '@/components/Button';
import { CalendarIcon } from '@/components/Icons';
import { TaskFormModal } from '@/features/board/TaskFormModal';

// ---------------------------------------------------------------------------
// Task detail banner — inline, avoids a full modal (keeps the calendar in view)
// ---------------------------------------------------------------------------

/** Human-readable board-status labels (mirrors the board card popover). */
const STATUS_LABEL: Record<TaskStatus, string> = {
  BACKLOG: 'Backlog',
  NOT_STARTED: 'To Do',
  IN_PROGRESS: 'In progress',
  REVIEW: 'Review',
  ON_HOLD: 'On hold',
  COMPLETE: 'Complete',
};

function statusDotClass(status: TaskStatus): string {
  switch (status) {
    case 'COMPLETE':
      return 'bg-semantic-on-track';
    case 'IN_PROGRESS':
      return 'bg-brand-primary';
    case 'REVIEW':
      return 'bg-semantic-at-risk';
    default:
      return 'bg-neutral-text-disabled';
  }
}

/**
 * Format a task's date window for the banner. Milestones (or zero-span tasks)
 * collapse to a single date; everything else shows "start – finish".
 */
function formatTaskDates(task: Task): string {
  if (!task.start) return 'No dates';
  const start = formatDayLabel(parseUTCDate(task.start));
  if (task.isMilestone || !task.finish || task.finish === task.start) return start;
  return `${start} – ${formatDayLabel(parseUTCDate(task.finish))}`;
}

interface TaskDetailBannerProps {
  task: Task;
  projectId: string | undefined;
  onClose: () => void;
}

export function TaskDetailBanner({ task, projectId, onClose }: TaskDetailBannerProps) {
  const assigneeNames = task.assignees.map((a) => a.name).join(', ');

  return (
    <section
      aria-label={`Task detail: ${task.name}`}
      className="border-b border-neutral-border bg-neutral-surface-raised px-4 py-2 flex items-center gap-3 flex-wrap"
    >
      <span className="text-sm text-neutral-text-primary font-medium">{task.name}</span>

      <span className="inline-flex items-center gap-1.5 text-xs text-neutral-text-secondary">
        {task.statusSource === 'none' ? (
          <span>
            —<span className="sr-only">no status</span>
          </span>
        ) : task.statusSource === 'derived' ? (
          <span>{statusRollupPhrase(task.status, task.statusRollupCount ?? 0)}</span>
        ) : (
          <>
            <span
              aria-hidden="true"
              className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${statusDotClass(task.status)}`}
            />
            {STATUS_LABEL[task.status]}
          </>
        )}
      </span>

      <span className="text-xs text-neutral-text-secondary tppm-mono">{formatTaskDates(task)}</span>

      <span className="text-xs text-neutral-text-secondary">
        {assigneeNames ? assigneeNames : 'Unassigned'}
      </span>

      <div className="flex-1" />

      {projectId && (
        <Link
          to={`/projects/${projectId}/tasks/${task.id}`}
          className="text-xs font-medium text-brand-primary hover:underline
            focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none rounded"
        >
          Open full detail
        </Link>
      )}

      <button
        type="button"
        onClick={onClose}
        aria-label="Close task detail"
        className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary
          focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none rounded"
      >
        Close
      </button>
    </section>
  );
}

// ---------------------------------------------------------------------------
// CalendarView
// ---------------------------------------------------------------------------

/**
 * The calendar pane's body: error / loading / AGILE-mismatch-empty / plain-
 * empty / the populated grid — in that priority order (rule 246/248: a
 * failed or in-flight fetch must never masquerade as "no tasks yet").
 */
function CalendarGridArea({
  error,
  isLoading,
  tasks,
  effectiveMethodology,
  projectId,
  itl,
  calView,
  weekStartDay,
  workingTime,
  workingTimeIncomplete,
  canCreate,
  onAddTask,
  onRetry,
  anchorIso,
  onTaskClick,
  sprintBoundaries,
  groupByAssignee,
  mineOnlyEmpty,
  onClearMineOnly,
}: {
  error: ReturnType<typeof useCalendarTasks>['error'];
  isLoading: boolean;
  tasks: Task[];
  effectiveMethodology: Methodology;
  projectId: string | undefined;
  itl: ReturnType<typeof useIterationLabel>;
  calView: 'month' | 'week';
  weekStartDay: WeekStartDay;
  workingTime: WorkingTimeInputs;
  workingTimeIncomplete: boolean;
  canCreate: boolean;
  onAddTask: () => void;
  onRetry: () => void;
  anchorIso: string;
  onTaskClick: (taskId: string) => void;
  sprintBoundaries: Set<string>;
  groupByAssignee: boolean;
  /** "My tasks only" is on and removed every task — not the same as an empty project. */
  mineOnlyEmpty: boolean;
  onClearMineOnly: () => void;
}) {
  if (error) {
    return <QueryErrorState message="Couldn't load the calendar." onRetry={onRetry} />;
  }
  if (isLoading) {
    return (
      <div
        role="status"
        aria-label="Loading calendar"
        aria-busy="true"
        className="flex h-full flex-col gap-1 p-3 bg-neutral-surface"
      >
        {Array.from({ length: 5 }).map((_, i) => (
          <div
            key={i}
            className="h-full rounded motion-safe:animate-pulse bg-neutral-surface-sunken"
          />
        ))}
      </div>
    );
  }
  if (mineOnlyEmpty) {
    return (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={CalendarIcon}
        title="Nothing assigned to you"
        description={`None of the tasks in this ${calView} are assigned to you.`}
        action={
          <div className="flex flex-col items-center gap-2">
            <Button variant="secondary" onClick={onClearMineOnly}>
              Show all tasks
            </Button>
            {/* The lens is one project; /me/work is the cross-project view (#611). */}
            <Link
              to="/me/work"
              data-testid="my-tasks-all-projects-link"
              className="text-sm text-brand-primary underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded-control"
            >
              See your work across all projects →
            </Link>
          </div>
        }
      />
    );
  }
  if (tasks.length === 0 && effectiveMethodology === 'AGILE') {
    return (
      <MethodologyEmptyState
        className="h-full bg-neutral-surface"
        projectId={projectId}
        icon={CalendarIcon}
        title="Calendar isn't part of this project's workflow"
        description={`This project runs on ${itl.lowerPlural}, not a phase-gated calendar.`}
        adminHint={`If a calendar view fits better here, switch the methodology in Settings.`}
        primaryLabel={`Go to ${itl.plural}`}
        primaryTo={projectId ? `/projects/${projectId}/sprints` : '#'}
      />
    );
  }
  if (tasks.length === 0) {
    return (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={CalendarIcon}
        title="No tasks yet"
        description={`Tasks with dates appear here across the ${calView}. Add your first task to get started.`}
        action={
          canCreate && projectId ? (
            <Button variant="primary" onClick={onAddTask}>
              + Add task
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <CalendarGrid
      anchorIso={anchorIso}
      calView={calView}
      weekStartDay={weekStartDay}
      workingTime={workingTime}
      workingTimeIncomplete={workingTimeIncomplete}
      tasks={tasks}
      onTaskClick={onTaskClick}
      sprintBoundaries={sprintBoundaries}
      groupByAssignee={groupByAssignee}
    />
  );
}

/** A toolbar on/off filter: an `aria-pressed` toggle button with the rule-4 ring. */
function FilterToggle({
  label,
  pressed,
  onToggle,
}: {
  label: string;
  pressed: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onToggle}
      className={`
        border rounded h-7 px-3 text-xs font-medium whitespace-nowrap flex-shrink-0
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary
        focus-visible:ring-offset-1 focus-visible:ring-offset-neutral-surface-raised
        ${
          pressed
            ? 'border-brand-primary bg-brand-primary text-neutral-text-inverse'
            : 'border-neutral-border bg-neutral-surface text-neutral-text-secondary hover:bg-neutral-surface-raised'
        }
      `}
    >
      {label}
    </button>
  );
}

export function CalendarView() {
  const {
    calView,
    anchorIso,
    setCalView,
    groupByAssignee,
    setGroupByAssignee,
    mineOnly,
    setMineOnly,
    goToToday,
    goNext,
    goPrev,
  } = useCalendarFilter();
  const projectId = useProjectId();
  const itl = useIterationLabel(projectId);
  // Server-resolved preset (web-rule 196) — AGILE hides this view's nav entry
  // (methodologyTabs.ts), but the route stays reachable by direct URL on purpose
  // (issue #2619). Drives the explanatory empty state below.
  const projectRead = useProject(projectId);
  const projectDetail = projectRead.data;
  const effectiveMethodology = projectDetail?.effective_methodology ?? 'HYBRID';
  const { role } = useCurrentUserRole(projectId);
  const breakpoint = useBreakpoint();
  // Viewers (role < MEMBER) have no create affordance to offer — omit the CTA.
  // While role is loading (null) we withhold it too, avoiding a flash of a
  // button a Viewer can't use (mirrors ScheduleEmptyState's gating).
  const canCreate = role !== null && role >= ROLE_MEMBER;
  const [showAddForm, setShowAddForm] = useState(false);
  // Sprint-boundary markers (issue 1230): reuse the existing sprints list to dot
  // the day cells where a sprint starts or finishes, so cadence lands on the
  // calendar without a new endpoint. Degrades to no dots when the project has no
  // sprints (or the list is still loading).
  const { sprints } = useSprints(projectId ?? null);
  const sprintBoundaries = new Set<string>(sprints.flatMap((s) => [s.start_date, s.finish_date]));

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const anchor = parseUTCDate(anchorIso);
  const { workingTime, weekStartDay, layoutSettling, workingTimeIncomplete } =
    useCalendarWorkingTime({
      projectId,
      effectiveCalendar: projectDetail?.effective_calendar,
      calendarSource: projectDetail?.calendar_source,
      projectLoading: projectRead.isLoading && projectRead.failureCount === 0,
      projectFailed: !!projectRead.error && !projectDetail,
      anchor,
      calView,
    });
  const label = formatViewLabel(anchor, calView, weekStartDay);
  // Fetch only tasks overlapping the rendered grid (leading/trailing days of
  // adjacent months included); the API's start__gte/finish__lte are overlap
  // filters on early_finish and the span start (scheduled_start ?? early_start). Mobile list and grid share this window.
  const bounds = viewWindowBounds(anchor, calView, weekStartDay);
  const {
    tasks: allTasks,
    isLoading,
    error,
    refetch,
  } = useCalendarTasks({
    startGte: bounds.start,
    finishLte: bounds.end,
  });

  // "My tasks only" (#3171) is client-side: assignments are already on each task,
  // and the server's own `is_me` flag (not a user-id comparison here) names the
  // current user's roster resource. While that lookup is in flight the filter is
  // not applied, so a slow roster never flashes an empty calendar; a failed one is
  // said rather than read as "nothing assigned to you".
  const {
    resourceIds: myResourceIds,
    isLoading: myResourceLoading,
    isError: myResourceFailed,
  } = useCurrentUserResourceId(projectId);
  const applyMine = mineOnly && !myResourceLoading && !myResourceFailed;
  const tasks = applyMine ? filterTasksByResource(allTasks, myResourceIds) : allTasks;
  const mineOnlyEmpty = applyMine && allTasks.length > 0 && tasks.length === 0;
  // Swimlanes are a Week-grid concept; the phone agenda has no row to split.
  const showGroupToggle = calView === 'week' && breakpoint !== 'sm';
  const sprintHeader =
    calView === 'week' ? describeWeekSprints(sprints, anchor, weekStartDay, todayLocalIso()) : null;

  // WCAG 4.1.3 — switching mode or stepping the window swaps grid content with
  // no focus change, so a screen-reader user gets nothing. The region is mounted
  // permanently and empty on first paint: a live region inserted together with
  // its own text is announced inconsistently across AT, and announcing on load
  // would narrate a view the user never changed.
  //
  // "This window holds no tasks" is one state rendered by two breakpoint-selected
  // components — CalendarMobileList's role="status" below md, CalendarGrid's
  // centered hint above it — and only the mobile one was announced. The contract
  // belongs to the state, not to either renderer, so the emptiness is decided
  // here and folded into this one announcer rather than given a second live
  // region of its own (web rule 354).
  const windowIsEmpty =
    tasks.length > 0 &&
    buildChips(tasks, anchor, calView, weekStartDay).length === 0 &&
    buildMilestoneMarks(tasks, anchor, calView, weekStartDay).length === 0;

  const [announcement, setAnnouncement] = useState('');
  const firstRender = useRef(true);
  const announcedWeekStartDay = useRef(weekStartDay);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    // The week start settling when the project's calendar resolves is not a change
    // the user made, so it must not narrate a view they never moved.
    if (announcedWeekStartDay.current !== weekStartDay) {
      announcedWeekStartDay.current = weekStartDay;
      return;
    }
    const mode = calView === 'week' ? 'Week' : 'Month';
    const window = formatViewLabel(parseUTCDate(anchorIso), calView, weekStartDay);
    setAnnouncement(`${mode} view, ${window}${windowIsEmpty ? ', no tasks' : ''}`);
  }, [calView, anchorIso, windowIsEmpty, weekStartDay]);

  // The clicked task is already loaded for chip rendering — resolve it by id
  // rather than re-fetching. Falls back to null if it scrolled out of the window.
  const selectedTask = selectedTaskId ? (tasks.find((t) => t.id === selectedTaskId) ?? null) : null;

  function handleTaskClick(taskId: string) {
    setSelectedTaskId((prev) => (prev === taskId ? null : taskId));
  }

  return (
    <div className="flex flex-col h-full overflow-hidden bg-neutral-surface">
      {/* Toolbar */}
      <div
        className="flex items-center gap-2 px-4 h-10 border-b border-neutral-border
          bg-neutral-surface-raised flex-shrink-0"
      >
        {/* Navigation cluster */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={goPrev}
            aria-label={`Previous ${calView}`}
            className="border border-neutral-border rounded h-7 w-7 flex items-center justify-center
              text-neutral-text-secondary hover:text-neutral-text-primary
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            <svg aria-hidden="true" className="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
              <path
                fillRule="evenodd"
                d="M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z"
                clipRule="evenodd"
              />
            </svg>
          </button>

          <button
            type="button"
            onClick={goToToday}
            className="border border-neutral-border rounded h-7 px-3 text-xs font-medium
              text-neutral-text-secondary hover:text-neutral-text-primary
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            Today
          </button>

          <button
            type="button"
            onClick={goNext}
            aria-label={`Next ${calView}`}
            className="border border-neutral-border rounded h-7 w-7 flex items-center justify-center
              text-neutral-text-secondary hover:text-neutral-text-primary
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            <svg aria-hidden="true" className="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
              <path
                fillRule="evenodd"
                d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z"
                clipRule="evenodd"
              />
            </svg>
          </button>
        </div>

        {/* Window label — month name, or the week's date range in week mode.
            shrink-0 + nowrap: the cross-year form ("Dec 29, 2025 – Jan 4, 2026")
            is ~25 chars and would otherwise wrap inside this h-10 strip. */}
        <h2 className="text-sm font-semibold text-neutral-text-primary ml-1 whitespace-nowrap flex-shrink-0">
          {label}
        </h2>

        {/* The sprint(s) this week sits inside (#3170). Plain text beside the
            heading, not part of it, so the heading's name stays the date range. */}
        {sprintHeader && (
          <span
            data-testid="calendar-week-sprint"
            title={sprintHeader}
            className="min-w-0 truncate text-xs text-neutral-text-secondary"
          >
            {sprintHeader}
          </span>
        )}

        <div className="flex-1" />

        <FilterToggle
          label="My tasks only"
          pressed={mineOnly}
          onToggle={() => setMineOnly(!mineOnly)}
        />
        {showGroupToggle && (
          <FilterToggle
            label="Group by assignee"
            pressed={groupByAssignee}
            onToggle={() => setGroupByAssignee(!groupByAssignee)}
          />
        )}

        {/* View mode toggle: Month | Week */}
        <CalendarViewModeToggle value={calView} onChange={setCalView} />
      </div>

      {/* Mode/window announcements (WCAG 4.1.3) — permanently mounted, empty
          until the first user-driven change. */}
      <span role="status" aria-live="polite" className="sr-only">
        {announcement}
      </span>

      {/* Selected task detail banner */}
      {selectedTask && (
        <TaskDetailBanner
          task={selectedTask}
          projectId={projectId}
          onClose={() => setSelectedTaskId(null)}
        />
      )}

      {/* A methodology flip to AGILE hides Calendar from the nav
          (methodologyTabs.ts) but never touches the dates it holds (#2619) —
          without this, a project with real scheduled work renders the ordinary
          populated calendar with nothing saying the surface now sits outside its
          workflow. Sits ABOVE the height-filling grid container rather than
          inside it: a child there would fight `flex-1 min-h-0`.

          Carries its own resolved-data guard (rule 392) because it is outside
          the ternary below that owns `error` / `isLoading` — an in-flight or
          failed fetch reads `tasks.length === 0`, which is "unknown", not "this
          project has no schedule to warn about". */}
      {!isLoading && !error && tasks.length > 0 && effectiveMethodology === 'AGILE' && (
        <MethodologyMismatchBanner
          projectId={projectId}
          className="mx-3 mt-2"
          message="This project is configured as Agile, but it already has a schedule — these dates stay reachable even though they sit outside its workflow."
        />
      )}

      {/* Calendar grid — fills remaining height. Distinguish loading / error /
          empty from a populated grid (rule 246/248): a failed or in-flight fetch
          must never masquerade as "no tasks yet". */}
      {mineOnly && myResourceFailed && (
        <p role="alert" className="px-3 py-2 text-sm text-neutral-text-secondary">
          Couldn&apos;t load the project roster, so every task is shown.
        </p>
      )}
      <div className="flex-1 min-h-0 overflow-hidden">
        <CalendarGridArea
          error={error}
          isLoading={isLoading || layoutSettling}
          tasks={tasks}
          effectiveMethodology={effectiveMethodology}
          projectId={projectId}
          itl={itl}
          calView={calView}
          weekStartDay={weekStartDay}
          workingTime={workingTime}
          workingTimeIncomplete={workingTimeIncomplete}
          canCreate={canCreate}
          onAddTask={() => setShowAddForm(true)}
          onRetry={refetch}
          anchorIso={anchorIso}
          onTaskClick={handleTaskClick}
          sprintBoundaries={sprintBoundaries}
          groupByAssignee={groupByAssignee}
          mineOnlyEmpty={mineOnlyEmpty}
          onClearMineOnly={() => setMineOnly(false)}
        />
      </div>

      {showAddForm && projectId && (
        <TaskFormModal
          projectId={projectId}
          isMobile={breakpoint === 'sm'}
          onClose={() => setShowAddForm(false)}
        />
      )}
    </div>
  );
}
