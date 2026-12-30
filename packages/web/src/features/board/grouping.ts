/**
 * Board swimlane grouping (issue 324; `epic` added in issue 364, `sprint` in 608).
 *
 * The board can group its swimlanes four ways:
 *   - `phase`    — by WBS summary parent (the original `buildPhases` in BoardView)
 *   - `sprint`   — by the card's sprint, active sprint first, "No sprint" last
 *   - `assignee` — by the card's primary assignee, with an "Unassigned" lane
 *   - `epic`     — by the card's parent epic (Task.parent_epic), with a
 *                  "(No epic)" lane for ungrouped cards
 *
 * This module owns the *sprint*, *assignee* and *epic* grouping so BoardView's phase logic
 * stays put (and the surface area of this change against a parallel board edit
 * stays small). All modes produce the same `BoardLane` shape, so the lane
 * render, the per-status `phaseTaskMap`, and the drag handler are mode-agnostic.
 *
 * Team grouping and drag-to-reassign are deliberately out of scope — see 324/364:
 * team needs a `task.team` API field (it is derived via TeamMembership today),
 * and reassign-on-drag (changing a sprint, assignee or parent epic by dropping a
 * card into another lane) is a separate write-path design pass; a sprint change
 * also goes through the scope-injection gate (ADR-0102). The epic lens is
 * therefore read-only: the epic FK is edited from the card's detail drawer.
 */
import type { ApiSprint, Task } from '@/types';

/** A swimlane on the board. `summaryTask` is undefined for non-phase lanes. */
export interface BoardLane {
  id: string;
  name: string;
  tasks: Task[];
  summaryTask: Task | undefined;
  /** Short state marker shown beside the lane name (the active sprint lane). */
  badge?: string;
}

/** Lane id for cards with no assignee. A literal (never a resource id). */
export const UNASSIGNED_LANE_ID = 'unassigned';

/**
 * The lane a task belongs to under assignee grouping: its primary assignee's
 * resource id (the first of `assignees`, matching how the card chip picks the
 * lead) or the `unassigned` sentinel. Used by the drag handler to detect a
 * cross-lane (reassign) drop without re-deriving the grouping.
 */
export function primaryAssigneeLaneId(task: Task): string {
  return task.assignees[0]?.resourceId ?? UNASSIGNED_LANE_ID;
}

/**
 * Group leaf cards into one lane per primary assignee. Summary tasks are WBS
 * structure, not assignable work, so they are excluded entirely (in phase mode
 * they are lane *headers*; here they have no place). Lanes are sorted
 * alphabetically by assignee name with the "Unassigned" lane pinned last, and
 * only lanes that actually hold cards are returned (no empty-assignee noise).
 */
export function buildAssigneeLanes(allTasks: Task[]): BoardLane[] {
  const byLane = new Map<string, { name: string; tasks: Task[] }>();
  for (const t of allTasks) {
    if (t.isSummary) continue;
    const primary = t.assignees[0];
    const laneId = primary?.resourceId ?? UNASSIGNED_LANE_ID;
    const laneName = primary?.name ?? 'Unassigned';
    const existing = byLane.get(laneId);
    if (existing) existing.tasks.push(t);
    else byLane.set(laneId, { name: laneName, tasks: [t] });
  }

  const assigneeLanes: BoardLane[] = [];
  let unassigned: BoardLane | null = null;
  for (const [id, { name, tasks }] of byLane) {
    const lane: BoardLane = { id, name, tasks, summaryTask: undefined };
    if (id === UNASSIGNED_LANE_ID) unassigned = lane;
    else assigneeLanes.push(lane);
  }
  assigneeLanes.sort((a, b) => a.name.localeCompare(b.name));
  return unassigned ? [...assigneeLanes, unassigned] : assigneeLanes;
}

/** Lane id for cards with no parent epic. A literal (never a task id). */
export const NO_EPIC_LANE_ID = '__no_epic__';

/**
 * The lane a task belongs to under epic grouping: its `parentEpic` id, or the
 * `(No epic)` sentinel. Used by the drag handler to detect a cross-lane drop
 * (a deferred reassign) without re-deriving the grouping — mirrors
 * `primaryAssigneeLaneId`.
 */
export function epicLaneId(task: Task): string {
  return task.parentEpic ?? NO_EPIC_LANE_ID;
}

/**
 * Group leaf cards into one lane per parent epic. Summary tasks (WBS structure)
 * and epic-type tasks (grouping nodes, never cards) are excluded — in epic mode
 * an epic is a lane *header*, not a card under its own lane. `epicNames` maps an
 * epic task id to its display name (built by the caller from the full task set,
 * since an epic story's parent may sit outside the committed/in-sprint slice);
 * an id absent from the map falls back to "Epic". Lanes are sorted
 * alphabetically by epic name with the "(No epic)" lane pinned last, and only
 * lanes that actually hold cards are returned (no empty-epic noise).
 */
export function buildEpicLanes(
  allTasks: Task[],
  epicNames: ReadonlyMap<string, string>,
): BoardLane[] {
  const byLane = new Map<string, { name: string; tasks: Task[] }>();
  for (const t of allTasks) {
    if (t.isSummary || t.taskType === 'epic') continue;
    const laneId = t.parentEpic ?? NO_EPIC_LANE_ID;
    const laneName = laneId === NO_EPIC_LANE_ID ? '(No epic)' : (epicNames.get(laneId) ?? 'Epic');
    const existing = byLane.get(laneId);
    if (existing) existing.tasks.push(t);
    else byLane.set(laneId, { name: laneName, tasks: [t] });
  }

  const epicLanes: BoardLane[] = [];
  let noEpic: BoardLane | null = null;
  for (const [id, { name, tasks }] of byLane) {
    const lane: BoardLane = { id, name, tasks, summaryTask: undefined };
    if (id === NO_EPIC_LANE_ID) noEpic = lane;
    else epicLanes.push(lane);
  }
  epicLanes.sort((a, b) => a.name.localeCompare(b.name));
  return noEpic ? [...epicLanes, noEpic] : epicLanes;
}

/** Lane id for cards in no sprint. A literal (never a sprint id). */
export const NO_SPRINT_LANE_ID = '__no_sprint__';

/** The lane a task belongs to under sprint grouping — mirrors `epicLaneId`. */
export function sprintLaneId(task: Task): string {
  return task.sprintId ?? NO_SPRINT_LANE_ID;
}

/** Upcoming work sits under the active sprint; finished history sinks. */
const SPRINT_STATE_ORDER: Record<ApiSprint['state'], number> = {
  ACTIVE: 0,
  PLANNED: 1,
  COMPLETED: 2,
  CANCELLED: 3,
};

function compareSprints(a: ApiSprint | undefined, b: ApiSprint | undefined): number {
  // A sprint missing from the list (not loaded yet, or past its first page)
  // sorts after every known one rather than jumping above the active sprint.
  if (!a || !b) return (a ? 0 : 1) - (b ? 0 : 1);
  const byState = SPRINT_STATE_ORDER[a.state] - SPRINT_STATE_ORDER[b.state];
  if (byState !== 0) return byState;
  // Planned: next up first. Closed: most recent first.
  return a.state === 'PLANNED'
    ? a.start_date.localeCompare(b.start_date)
    : b.start_date.localeCompare(a.start_date);
}

/**
 * Group leaf cards into one lane per sprint, the active sprint pinned first and
 * marked, "No sprint" pinned last. Summary tasks are excluded. Only lanes that
 * hold cards are returned, except that with `pinEmptyActive` an active sprint
 * with no card still gets its (empty) lane, so long as the board has any lane at
 * all — a board with no cards keeps its ordinary empty state. Callers pass
 * `pinEmptyActive: false` when the board is scoped to one sprint.
 */
export function buildSprintLanes(
  allTasks: Task[],
  sprints: ApiSprint[],
  { noun, pinEmptyActive }: { noun: { singular: string; lower: string }; pinEmptyActive: boolean },
): BoardLane[] {
  const byId = new Map(sprints.map((s) => [s.id, s]));
  const byLane = new Map<string, Task[]>();
  for (const t of allTasks) {
    if (t.isSummary) continue;
    const laneId = sprintLaneId(t);
    const existing = byLane.get(laneId);
    if (existing) existing.push(t);
    else byLane.set(laneId, [t]);
  }
  if (byLane.size === 0) return [];
  if (pinEmptyActive) {
    for (const s of byId.values()) {
      if (s.state === 'ACTIVE' && !byLane.has(s.id)) byLane.set(s.id, []);
    }
  }

  const noSprint = byLane.get(NO_SPRINT_LANE_ID);
  byLane.delete(NO_SPRINT_LANE_ID);
  const lanes: BoardLane[] = [...byLane]
    .sort(([a], [b]) => compareSprints(byId.get(a), byId.get(b)))
    .map(([id, tasks]) => ({
      id,
      name: byId.get(id)?.name ?? noun.singular,
      tasks,
      summaryTask: undefined,
      ...(byId.get(id)?.state === 'ACTIVE' ? { badge: 'Active' } : {}),
    }));
  if (noSprint) {
    lanes.push({
      id: NO_SPRINT_LANE_ID,
      name: `No ${noun.lower}`,
      tasks: noSprint,
      summaryTask: undefined,
    });
  }
  return lanes;
}
