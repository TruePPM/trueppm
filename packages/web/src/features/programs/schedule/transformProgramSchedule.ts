import type { PendingEdge } from '@/hooks/useCrossProjectReview';
import type { Task, TaskLink } from '@/types';
import type {
  ProgramSchedule,
  ProgramScheduleLane,
  ProgramScheduleTask,
} from '../hooks/useProgramSchedule';

/**
 * Transform the `GET /programs/{id}/schedule/` payload into the flat
 * `Task[]`/`TaskLink[]` the canvas Gantt engine consumes (ADR-0182).
 *
 * Project lanes are realized as **synthetic per-project summary rows**: each
 * lane becomes a top-level `isSummary` task (`id = "lane:{projectId}"`) and
 * every member-project task is reparented under it. The engine renders tasks in
 * array order, so emitting `[lane, ...its tasks, nextLane, ...]` yields the lane
 * grouping with the engine's existing summary/indent rendering — no engine
 * row-model change (ADR-0030 "constrained mode, not a new library").
 *
 * Render-don't-derive (ADR-0115): criticality (`isCritical`), cross-project-ness
 * (`crossProject`), external redaction (`isExternal`), and — since #3597 — each
 * full task's and lane's working-day `duration` all come straight from the
 * server; nothing is recomputed in the browser. (The one exception is an
 * ADR-0120 D5 redacted card's `duration`, which has no server value to read —
 * see `inclusiveDays`.)
 */

/** Prefix marking a synthetic project-lane summary row (no backing entity). */
export const LANE_ID_PREFIX = 'lane:';

/** True for the synthetic lane summary rows this transform emits. */
export function isLaneId(taskId: string): boolean {
  return taskId.startsWith(LANE_ID_PREFIX);
}

/** Lane summary id for a member project. */
export function laneIdFor(projectId: string): string {
  return `${LANE_ID_PREFIX}${projectId}`;
}

/** The member-project id a lane summary id refers to. */
export function projectIdFromLaneId(laneId: string): string {
  return laneId.slice(LANE_ID_PREFIX.length);
}

/**
 * Inclusive CALENDAR-day span between two ISO `YYYY-MM-DD` dates (≥1).
 *
 * Deliberately kept for exactly one caller (`leafTask`'s external-task branch,
 * #3597): an ADR-0120 D5 redacted card has no server `duration` field — only
 * `early_start`/`early_finish` are exposed for a task in a project the
 * requester cannot read — so it is the only remaining shape with no
 * working-day value to read. Every other duration on this page (full tasks,
 * lane rollups) reads a server-computed working-day value instead; do not
 * reintroduce this as a shortcut for either.
 */
function inclusiveDays(startIso: string, finishIso: string): number {
  const start = Date.parse(`${startIso}T00:00:00Z`);
  const finish = Date.parse(`${finishIso}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(finish) || finish < start) return 1;
  return Math.round((finish - start) / 86_400_000) + 1;
}

function minIso(values: string[]): string {
  return values.reduce((acc, v) => (acc === '' || v < acc ? v : acc), '');
}

function maxIso(values: string[]): string {
  return values.reduce((acc, v) => (v > acc ? v : acc), '');
}

function laneSummaryTask(lane: ProgramScheduleLane, laneTasks: ProgramScheduleTask[]): Task {
  const starts = laneTasks.map((t) => t.early_start).filter((d): d is string => !!d);
  const finishes = laneTasks.map((t) => t.early_finish).filter((d): d is string => !!d);
  const start = minIso(starts);
  const finish = maxIso(finishes) || start;
  return {
    id: laneIdFor(lane.id),
    wbs: '',
    name: lane.name,
    start,
    finish,
    // Server-computed working days over the lane's own rolled-up span (#3597) —
    // replaces a client-derived calendar-day count that read ~1.4x too long
    // whenever the span crossed a weekend.
    duration: lane.duration,
    progress: 0,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: true,
    isMilestone: false,
    isLaneClosed: !lane.accessible,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
  };
}

function leafTask(task: ProgramScheduleTask, laneId: string): Task {
  const name = task.is_external ? task.title : task.name;
  const earlyStart = task.early_start;
  const earlyFinish = task.early_finish;
  const start = earlyStart ?? '';
  const finish = earlyFinish ?? start;
  return {
    id: task.id,
    wbs: '',
    name,
    start,
    finish,
    // The engine only anchors a non-summary task's dependency arrows when it has
    // a committed start (`plannedStart`) or sprint (GanttRenderer gate). Program
    // tasks carry CPM dates but no `planned_start`, so seed `plannedStart` from
    // `early_start` (render-only, never persisted) — otherwise cross-project
    // arrows would have no endpoints to draw to. A task with no `early_start`
    // stays unscheduled (null → the gutter), matching the single-project view.
    plannedStart: earlyStart,
    // A full task's `duration` is a server-computed working-day value (#3597) —
    // the same field the project schedule reads for this task, per ADR-0115. An
    // externally-redacted card (ADR-0120 D5) carries no `duration` at all, so it
    // keeps the pre-#3597 calendar-day approximation from its two exposed dates.
    duration: task.is_external
      ? earlyStart && earlyFinish
        ? inclusiveDays(earlyStart, earlyFinish)
        : 1
      : task.duration,
    progress: 0,
    parentId: laneId,
    isCritical: task.is_critical ?? false,
    isComplete: false,
    isSummary: false,
    isMilestone: task.is_milestone,
    // #4079: full and redacted rows both carry it — it only says which edge of
    // an already-disclosed day the diamond sits on.
    milestoneAtDayEnd: task.is_milestone && !!task.milestone_at_day_end,
    isExternal: task.is_external,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
  };
}

export interface ProgramScheduleEngineData {
  tasks: Task[];
  links: TaskLink[];
}

/**
 * Build the engine `tasks`/`links` arrays from a program schedule payload.
 *
 * Tasks are emitted lane-by-lane in payload order (lanes are pre-sorted by
 * `start_date`, `name` server-side); each lane summary precedes its own tasks.
 */
export function transformProgramSchedule(
  schedule: ProgramSchedule,
  pendingEdges: PendingEdge[] = [],
): ProgramScheduleEngineData {
  const tasksByProject = new Map<string, ProgramScheduleTask[]>();
  for (const task of schedule.tasks) {
    const bucket = tasksByProject.get(task.project_id);
    if (bucket) bucket.push(task);
    else tasksByProject.set(task.project_id, [task]);
  }

  const tasks: Task[] = [];
  for (const lane of schedule.projects) {
    const laneTasks = tasksByProject.get(lane.id) ?? [];
    tasks.push(laneSummaryTask(lane, laneTasks));
    const laneId = laneIdFor(lane.id);
    for (const task of laneTasks) {
      tasks.push(leafTask(task, laneId));
    }
  }

  // A link is critical when both endpoints sit on the program-true critical
  // path (mirrors the single-project post-join in useScheduleTasks). The engine
  // does not color arrows by criticality (rule 73), but the flag stays on the
  // wire contract.
  const criticalIds = new Set(schedule.critical_path);
  const links: TaskLink[] = schedule.links.map((link) => ({
    // The payload has no link id (edges are anonymous leaf-level pairs); a
    // composite key is stable across re-fetches and unique per (pair, type).
    id: `${link.predecessor_id}-${link.dep_type}->${link.successor_id}`,
    sourceId: link.predecessor_id,
    targetId: link.successor_id,
    type: link.dep_type,
    lag: link.lag_days,
    isCritical: criticalIds.has(link.predecessor_id) && criticalIds.has(link.successor_id),
    crossProject: link.is_cross_project,
  }));

  // Proposed edges are inert, so the merged schedule omits them; draw those whose
  // two ends are on the chart (ADR-0120 D2/D6).
  const onChart = new Set(schedule.tasks.map((t) => t.id));
  for (const edge of pendingEdges) {
    if (!onChart.has(edge.predecessor) || !onChart.has(edge.successor)) continue;
    links.push({
      id: `pending-${edge.id}`,
      sourceId: edge.predecessor,
      targetId: edge.successor,
      type: edge.depType,
      lag: edge.lag,
      isCritical: false,
      crossProject: true,
      pending: true,
    });
  }

  return { tasks, links };
}
