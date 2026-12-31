import type { Task, TaskStatus } from '@/types';
import type { BoardColumnDef } from '@/hooks/useBoardConfig';
import {
  buildLaneKeyIndex,
  collapseTracks,
  expandColumnTracks,
  hasNamedLanes,
  parseTrackKey,
  resolveTrackKey,
  type BoardTrack,
} from '../statusLanes';
import { wipState, type WipState } from '../wip';
import { COLUMN_FLOOR_PX, DONE_FOLDED_PX, columnTemplate } from './board2Model';

/** The grid's `gap-2`, in pixels. */
const GAP_PX = 8;

/** Header facts for one named lane, counted across the whole board. */
export interface LaneHead {
  /** The track's key, `status#laneKey`. */
  key: string;
  status: TaskStatus;
  label: string;
  columnLabel: string;
  count: number;
  wipLimit: number | null;
  wip: WipState;
}

/** The columns as the grid draws them: one track per status, or one per named lane. */
export interface BoardLanes {
  /** False on a board with no named lanes, where every track key is its status. */
  laned: boolean;
  tracks: BoardTrack[];
  /** The track a card is drawn in. A lane that is unset or deleted reads as the first. */
  trackOf: (task: Task) => string;
  /** How many tracks a status column spans. */
  span: (status: TaskStatus) => number;
  /** The place a move names: "Review", or "Review · QA" for a lane. */
  labelOf: (trackKey: string) => string | undefined;
  /**
   * The lane value a move to this track writes, or undefined to leave the field out. An
   * unlaned board sends the body it always has, and `''` clears the lane of the column the
   * card left. The backlog has no lanes, and the server clears the value itself.
   */
  laneValue: (trackKey: string) => string | undefined;
  /** CSS grid template: every track keeps the column floor, so a split never crushes a card. */
  template: string;
  /** Width below which a split board scrolls sideways. Undefined when nothing is split. */
  minWidth: number | undefined;
}

/**
 * How named lanes subdivide the status columns, from the same rules the v1 board uses
 * (`statusLanes.ts`). Folding Done folds its lanes with it.
 */
export function boardLanes(columns: readonly BoardColumnDef[], doneCollapsed: boolean): BoardLanes {
  const laned = hasNamedLanes(columns);
  const index = buildLaneKeyIndex(columns);
  const tracks = collapseTracks(
    expandColumnTracks(columns),
    new Set<TaskStatus>(doneCollapsed ? ['COMPLETE'] : []),
  );
  const labels = new Map(
    tracks.map((t) => [t.key, t.laneKey ? `${t.columnLabel} · ${t.label}` : t.label]),
  );
  const width = tracks.reduce(
    (sum, t) =>
      sum + (t.status === 'COMPLETE' && doneCollapsed ? DONE_FOLDED_PX : COLUMN_FLOOR_PX) + GAP_PX,
    -GAP_PX,
  );
  return {
    laned,
    tracks,
    trackOf: (task) =>
      task.status === 'COMPLETE' && doneCollapsed ? task.status : resolveTrackKey(task, index),
    span: (status) => tracks.filter((t) => t.status === status).length,
    labelOf: (key) => labels.get(key),
    laneValue: (key) => {
      const { status, laneKey } = parseTrackKey(key);
      return laned && status !== 'BACKLOG' ? (laneKey ?? '') : undefined;
    },
    template: columnTemplate(
      tracks.map((t) => t.status),
      doneCollapsed,
    ),
    minWidth: laned ? width : undefined,
  };
}

/** Header facts for each named lane. `cards` is the board's cards, before any filter. */
export function laneHeads(lanes: BoardLanes, cards: readonly Task[]): LaneHead[] {
  if (!lanes.laned) return [];
  const counts = new Map<string, number>();
  for (const t of cards) {
    const key = lanes.trackOf(t);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return lanes.tracks
    .filter((t) => t.laneKey !== null)
    .map((t) => {
      const count = counts.get(t.key) ?? 0;
      return {
        key: t.key,
        status: t.status,
        label: t.label,
        columnLabel: t.columnLabel,
        count,
        wipLimit: t.wipLimit,
        wip: wipState(count, t.wipLimit),
      };
    });
}
