import type { Task, TaskStatus } from '@/types';
import type { BoardColumnDef } from '@/hooks/useBoardConfig';
import { buildEpicLanes } from '../grouping';
import { ROOT_LANE_ID, buildLaneIndex, collectLaneHeads } from '../laneAssignment';
import { wipState, type WipState } from '../wip';

/** A phase lane of the Pass 2 board: a container's cards, grouped under one header. */
export interface Board2Lane {
  id: string;
  name: string;
  tasks: Task[];
}

/** Float, in working days, at or under which a not-yet-critical card reads as near-critical. */
export const NEAR_CRITICAL_FLOAT_DAYS = 5;

/** Cards a Done cell shows before collapsing the rest behind "N more done". */
export const DONE_VISIBLE = 2;

/** The glyph beside each status word in a column header or pill, so none rides on color. */
export const STATUS_COLUMN_GLYPH: Record<TaskStatus, string> = {
  BACKLOG: '◌',
  NOT_STARTED: '○',
  IN_PROGRESS: '◐',
  REVIEW: '◑',
  ON_HOLD: '‖',
  COMPLETE: '✓',
};

/** A column never gets narrower than this: a card title still reads in two lines. */
export const COLUMN_FLOOR_PX = 152;
/** Width of a folded Done column: its word and a count, and it lets six open columns fit at 1280. */
export const DONE_FOLDED_PX = 60;
/** From this many status columns, Done folds on its own rather than the board scrolling sideways. */
export const DONE_AUTO_COLLAPSE_AT = 7;

/** Whether Done is folded: the person's own choice, else the automatic rule. */
export function isDoneCollapsed(choice: boolean | null, columnCount: number): boolean {
  return choice ?? columnCount >= DONE_AUTO_COLLAPSE_AT;
}

/** Equal columns with a floor; a folded Done gives its width back to the others. */
export function columnTemplate(statuses: readonly TaskStatus[], doneCollapsed: boolean): string {
  const open = `minmax(${COLUMN_FLOOR_PX}px, 1fr)`;
  if (statuses.length === 0) return open;
  return statuses
    .map((s) => (s === 'COMPLETE' && doneCollapsed ? `${DONE_FOLDED_PX}px` : open))
    .join(' ');
}

export type BoardGroup = 'phase' | 'person' | 'epic' | 'none';

export const GROUP_LABEL: Record<BoardGroup, string> = {
  phase: 'Phase',
  person: 'Person',
  epic: 'Epic',
  none: 'None',
};

/** The stored grouping, else Phase when the project has phases and no lanes when it has none. */
export function boardGroup(stored: BoardGroup | undefined, tasks: readonly Task[]): BoardGroup {
  return stored ?? (collectLaneHeads(tasks).length > 0 ? 'phase' : 'none');
}

/**
 * Group the committed cards into phase lanes. Reuses the shipped lane rule
 * (`laneAssignment`): a container is never a card, root-level work lands in a lane
 * named for the project, and a lane with no cards is absent. `lanesOn === false`
 * flattens everything into one lane, which the page renders without a lane header.
 * `keep` narrows the CARDS only: the containers that name the lanes must stay in
 * `tasks`, or a filtered board loses its phases and every card falls into the root lane.
 */
export function groupIntoLanes(
  tasks: readonly Task[],
  projectName: string | undefined,
  lanesOn = true,
  keep: (t: Task) => boolean = () => true,
): Board2Lane[] {
  const placements = buildLaneIndex(tasks);
  const byLane = new Map<string, Task[]>();
  for (const t of tasks) {
    const placement = placements.get(t.id);
    if (!placement || !keep(t)) continue;
    const arr = byLane.get(placement.laneId) ?? [];
    arr.push(t);
    byLane.set(placement.laneId, arr);
  }
  if (!lanesOn) {
    const all = [...byLane.values()].flat();
    return all.length > 0 ? [{ id: 'all', name: projectName ?? 'Project', tasks: all }] : [];
  }
  const lanes: Board2Lane[] = collectLaneHeads(tasks)
    .map((head) => ({ id: head.id, name: head.name, tasks: byLane.get(head.id) ?? [] }))
    .filter((l) => l.tasks.length > 0);
  const root = byLane.get(ROOT_LANE_ID) ?? [];
  if (root.length > 0)
    lanes.push({ id: ROOT_LANE_ID, name: projectName ?? 'Project', tasks: root });
  return lanes;
}

/** Lane id for cards nobody owns when the board is swimlaned by person. */
export const UNASSIGNED_LANE_ID = 'person:unassigned';

/**
 * Swimlanes by person: one lane per first assignee (the same owner the card shows),
 * ordered by name, with unowned cards in a final "Unassigned" lane. Cards are the
 * same set `groupIntoLanes` yields, so containers are never lanes' members.
 */
export function groupIntoPersonLanes(
  tasks: readonly Task[],
  keep: (t: Task) => boolean = () => true,
): Board2Lane[] {
  const cards = groupIntoLanes(tasks, undefined, false, keep).flatMap((l) => l.tasks);
  const byPerson = new Map<string, Board2Lane>();
  const unassigned: Task[] = [];
  for (const t of cards) {
    const owner = t.assignees[0];
    if (!owner) {
      unassigned.push(t);
      continue;
    }
    const id = `person:${owner.resourceId}`;
    const lane = byPerson.get(id) ?? { id, name: owner.name, tasks: [] };
    lane.tasks.push(t);
    byPerson.set(id, lane);
  }
  const lanes = [...byPerson.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (unassigned.length > 0) {
    lanes.push({ id: UNASSIGNED_LANE_ID, name: 'Unassigned', tasks: unassigned });
  }
  return lanes;
}

/**
 * Swimlanes by parent epic, ordered by name, with a final "(No epic)" lane. The same
 * rule as the v1 board (`buildEpicLanes`): an epic names a lane and is never a card.
 * Read-only: a drop changes the status, never the card's epic.
 */
export function groupIntoEpicLanes(
  tasks: readonly Task[],
  epicNames: ReadonlyMap<string, string>,
  keep: (t: Task) => boolean = () => true,
): Board2Lane[] {
  const cards = groupIntoLanes(tasks, undefined, false, keep).flatMap((l) => l.tasks);
  return buildEpicLanes(cards, epicNames).map(({ id, name, tasks: inLane }) => ({
    id: `epic:${id}`,
    name,
    tasks: inLane,
  }));
}

export interface LaneSummary {
  count: number;
  critical: number;
  /** ISO dates of the earliest start and latest finish among the lane's cards, if any card is dated. */
  start: string | null;
  finish: string | null;
}

/** Header facts for one lane: card count, critical-card count and the date span. */
export function summarizeLane(tasks: readonly Task[]): LaneSummary {
  let start: string | null = null;
  let finish: string | null = null;
  let critical = 0;
  for (const t of tasks) {
    if (t.isCritical) critical += 1;
    if (t.start && (start === null || t.start < start)) start = t.start;
    if (t.finish && (finish === null || t.finish > finish)) finish = t.finish;
  }
  return { count: tasks.length, critical, start, finish };
}

export interface ColumnHead {
  status: TaskStatus;
  label: string;
  count: number;
  wipLimit: number | null;
  wip: WipState;
}

/** Per-status header facts across the whole board. WIP flagging is advisory (never blocks a drop). */
export function columnHeads(
  columns: readonly BoardColumnDef[],
  tasks: readonly Task[],
): ColumnHead[] {
  const placements = buildLaneIndex(tasks);
  const counts = new Map<TaskStatus, number>();
  for (const t of tasks) {
    if (!placements.has(t.id)) continue;
    counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
  }
  return columns.map((c) => {
    const count = counts.get(c.status) ?? 0;
    return {
      status: c.status,
      label: c.label,
      count,
      wipLimit: c.wipLimit,
      wip: wipState(count, c.wipLimit),
    };
  });
}

export type CardChip =
  | { kind: 'critical' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'near'; floatDays: number };

/**
 * Critical and float are CPM outputs, and CPM leaves backlog rows out, so a card moved
 * back to the backlog still carries its last values. Nothing may show them (#332, #381).
 */
export function isCpmCritical(t: Task): boolean {
  return t.isCritical && t.status !== 'BACKLOG';
}

/** The status chips a card wears, in priority order. Blocked and critical can both show. */
export function cardChips(t: Task): CardChip[] {
  const chips: CardChip[] = [];
  if (isCpmCritical(t)) chips.push({ kind: 'critical' });
  const reason = (t.blockedReason ?? '').trim();
  // `blockedReason` is withheld from some readers, but `blockedSince` is not, so a flagged
  // card reads as blocked for everyone (and matches the Blocked filter they can apply).
  if (reason || t.blockedSince || t.isBlocked) {
    const fallback = t.blockedSince ? 'flagged by the team' : 'waiting on a predecessor';
    chips.push({ kind: 'blocked', reason: reason || fallback });
  }
  const f = t.totalFloat;
  if (
    t.status !== 'BACKLOG' &&
    !t.isCritical &&
    f != null &&
    f > 0 &&
    f <= NEAR_CRITICAL_FLOAT_DAYS
  ) {
    chips.push({ kind: 'near', floatDays: f });
  }
  return chips;
}

/** Cells in a Done column: the first {@link DONE_VISIBLE} and how many are folded. */
export function splitDone<T>(
  cards: readonly T[],
  expanded: boolean,
): { shown: T[]; hidden: number } {
  if (expanded || cards.length <= DONE_VISIBLE) return { shown: [...cards], hidden: 0 };
  return { shown: cards.slice(0, DONE_VISIBLE), hidden: cards.length - DONE_VISIBLE };
}
