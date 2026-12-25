import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { Task, TaskStatus } from '@/types';
import { BoardIcon } from '@/components/Icons';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';

/** A swimlane as the lane list needs it. */
export interface LaneShape {
  id: string;
  name: string;
  tasks: Task[];
}

/** The task-level lenses that can empty a lane out entirely. */
export interface LaneVisibilityFilters {
  cpOnly: boolean;
  dueSoonDays: number | null;
  mineActive: boolean;
  debtOnly: boolean;
  riskLinkedOnly: boolean;
}

/**
 * Whether a lens other than "My tasks" is hiding lanes. "My tasks" is asked
 * separately because it has its own empty state.
 */
export function laneFilterActive(f: Omit<LaneVisibilityFilters, 'mineActive'>): boolean {
  return f.cpOnly || f.dueSoonDays !== null || f.debtOnly || f.riskLinkedOnly;
}

/**
 * Which lanes to render.
 *
 * Phase-lane focus mode (issue 1460) supersedes every other rule: when a lane is
 * focused, only that lane renders. A stale `?focus=` (phase no longer present)
 * falls through and shows all.
 *
 * Otherwise, after the task-level filters have run, a lane with no visible cards
 * is hidden — without this the empty-state branch can never render, because
 * lanes would stay even when every cell has been emptied by the filter.
 */
export function visibleLanes(
  lanes: LaneShape[],
  focusedLaneId: string | null,
  laneCells: Map<string, Record<TaskStatus, Task[]>>,
  f: LaneVisibilityFilters,
): LaneShape[] {
  if (focusedLaneId && lanes.some((p) => p.id === focusedLaneId)) {
    return lanes.filter((phase) => phase.id === focusedLaneId);
  }
  const taskFilterActive = f.cpOnly || f.dueSoonDays !== null || f.mineActive || f.debtOnly;
  return lanes.filter((phase) => {
    if (taskFilterActive) {
      const cells = laneCells.get(phase.id);
      const visibleCount = Object.values(cells ?? {}).reduce((n, arr) => n + arr.length, 0);
      if (visibleCount === 0) return false;
    }
    if (!f.riskLinkedOnly) return true;
    return phase.tasks.some((t) => (t.linkedRisksCount ?? 0) > 0);
  });
}

/**
 * A board scoped to one iteration. `label` and `labelPlural` are the project's lowercase
 * iteration noun (`useIterationLabel()`'s `lower` / `lowerPlural`), passed down because
 * these components render without a QueryClient in their unit tests.
 */
export interface SprintScope {
  name?: string;
  label: string;
  labelPlural?: string;
  onShowAll: () => void;
}

/** The user's own tasks that the board is not drawing, and where they went. */
export interface MineElsewhere {
  backlog: number;
  otherIteration: number;
}

interface EmptyLanesProps {
  mineActive: boolean;
  onShowAllTasks: () => void;
  /** A lens hid every lane: the board has tasks, so first-run copy would be false. */
  filtered: boolean;
  onClearFilters: () => void;
  /**
   * Set when the board is scoped to a sprint and the project has tasks, so empty lanes
   * mean "nothing in this sprint", not "nothing on this board". `onShowAll` is the
   * switcher's own "All tasks (project)" choice. `label` is the project's lowercase
   * iteration noun (`useIterationLabel().lower`), passed down because this component
   * renders without a QueryClient in its unit tests.
   */
  sprintScope?: SprintScope | null;
  /**
   * With "My tasks" on: how many of the user's own tasks sit in the backlog or in another
   * iteration, so the empty state names where they are instead of saying there are none.
   */
  mineElsewhere?: MineElsewhere | null;
  /**
   * Every card in scope is a backlog card. Epic and assignee grouping draw no lane
   * for those, so the board is bare beside a full backlog rail.
   */
  backlogOnly?: boolean;
  canCreate: boolean;
  onAddTask: () => void;
  /**
   * Set only when the project has rows this board does not draw (summaries,
   * milestones, another sprint). On an empty project the schedule is empty too,
   * so the link would lead from one empty state to another.
   */
  onOpenSchedule?: () => void;
}

/**
 * What "My tasks" with no cards means. "None assigned to you" is only true when the user
 * has nothing anywhere in the project; tasks in the backlog or in another iteration are
 * assigned to them and just not on this board, so the copy says where they are.
 */
function mineEmptyCopy(
  sprintScope: SprintScope | null | undefined,
  otherIteration: number,
  inBacklog: number,
): string {
  if (otherIteration === 0 && inBacklog === 0) {
    return 'No tasks assigned to you in this project yet.';
  }
  const where = sprintScope
    ? `in ${sprintScope.name || `this ${sprintScope.label}`}`
    : 'on this board';
  const parts: string[] = [];
  if (otherIteration > 0 && sprintScope) {
    parts.push(
      `${otherIteration} ${otherIteration === 1 ? 'task' : 'tasks'} in other ${
        sprintScope.labelPlural ?? `${sprintScope.label}s`
      }`,
    );
  }
  if (inBacklog > 0) {
    parts.push(
      `${inBacklog}${parts.length === 0 ? ` ${inBacklog === 1 ? 'task' : 'tasks'}` : ''} in the backlog`,
    );
  }
  return `Nothing assigned to you is ${where}. You have ${parts.join(' and ')}.`;
}

/**
 * No lanes to draw. A filtered board gets its own state because it is not
 * empty, and the fix is one click away. Clearing a filter is not a write, so
 * that button stays for a read-only viewer; the first-run action row does not.
 */
function EmptyLanes({
  mineActive,
  onShowAllTasks,
  filtered,
  onClearFilters,
  sprintScope,
  mineElsewhere,
  backlogOnly = false,
  canCreate,
  onAddTask,
  onOpenSchedule,
}: EmptyLanesProps) {
  const createActions = canCreate ? (
    <>
      <Button onClick={onAddTask}>+ Add task</Button>
      {onOpenSchedule && (
        <Button variant="secondary" onClick={onOpenSchedule}>
          Open the schedule
        </Button>
      )}
    </>
  ) : undefined;
  // Before "My tasks": with both on, "Show all tasks" alone would leave the
  // other lens hiding everything.
  if (filtered) {
    return (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={BoardIcon}
        title="No tasks match these filters"
        description="This board has tasks, but the filters you have on hide all of them."
        action={
          <Button variant="secondary" onClick={onClearFilters}>
            Clear filters
          </Button>
        }
      />
    );
  }
  // Before "My tasks": with no lanes at all, turning that lens off brings none back.
  if (backlogOnly) {
    const scope = sprintScope ? sprintScope.name || `this ${sprintScope.label}` : 'on this board';
    return (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={BoardIcon}
        title={`Every card ${sprintScope ? 'in ' : ''}${scope} is in the backlog`}
        description="Cards appear here once they leave the backlog."
        action={
          sprintScope ? (
            <Button variant="secondary" onClick={sprintScope.onShowAll}>
              Show all tasks
            </Button>
          ) : (
            createActions
          )
        }
      />
    );
  }
  if (mineActive) {
    const otherIteration = sprintScope ? (mineElsewhere?.otherIteration ?? 0) : 0;
    const inBacklog = mineElsewhere?.backlog ?? 0;
    return (
      <div
        className="flex flex-col items-center justify-center py-16 gap-3 text-neutral-text-secondary text-sm"
        role="status"
      >
        <p>{mineEmptyCopy(sprintScope, otherIteration, inBacklog)}</p>
        <Link
          to="/me/work"
          data-testid="my-tasks-empty-all-projects-link"
          className="text-brand-primary underline hover:no-underline focus:ring-2 focus:ring-brand-primary focus:outline-none rounded-control"
        >
          See your work across all projects →
        </Link>
        {sprintScope && otherIteration > 0 && (
          <Button variant="secondary" onClick={sprintScope.onShowAll}>
            {`Show all ${sprintScope.labelPlural ?? `${sprintScope.label}s`}`}
          </Button>
        )}
        <button
          type="button"
          onClick={onShowAllTasks}
          className="border border-brand-primary/40 rounded-control px-3 py-1.5 text-xs
                          text-brand-primary font-medium
                          hover:bg-brand-primary/10
                          focus:ring-2 focus:ring-brand-primary focus:outline-none"
        >
          Show all tasks
        </button>
      </div>
    );
  }
  // After "My tasks", which has the sharper answer. Before first-run: the project has
  // tasks, so "add your first task" would be false and would hide where they went.
  if (sprintScope) {
    return (
      <EmptyState
        className="h-full bg-neutral-surface"
        icon={BoardIcon}
        title={
          sprintScope.name
            ? `No tasks in ${sprintScope.name}`
            : `No tasks in this ${sprintScope.label}`
        }
        description={`This project has tasks, but none are assigned to this ${sprintScope.label}.`}
        action={
          <Button variant="secondary" onClick={sprintScope.onShowAll}>
            Show all tasks
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      className="h-full bg-neutral-surface"
      icon={BoardIcon}
      title="No tasks yet on this board"
      description="Add your first task — it will appear here and across every view."
      action={createActions}
    />
  );
}

interface BoardPhaseLanesProps extends EmptyLanesProps {
  lanes: LaneShape[];
  renderLane: (lane: LaneShape) => ReactNode;
}

/** The lane list: the empty states, or the lanes themselves. */
export function BoardPhaseLanes({ lanes, renderLane, ...empty }: BoardPhaseLanesProps) {
  if (lanes.length === 0) return <EmptyLanes {...empty} />;
  return <>{lanes.map((lane) => renderLane(lane))}</>;
}
