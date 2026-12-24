/**
 * Row classification for the Schedule's filter (ADR-0631, ADR-1697).
 *
 * The Schedule is the one surface where hiding filtered-out rows is actively
 * wrong. A non-matching task still *drives dates* — it owns the dependency
 * arrows that explain why a remaining bar sits where it does — so removing it
 * would make a critical-path view lie. Locked decision 4 of ADR-0620:
 * **dim and highlight, never hide**, with an opt-in escape hatch.
 *
 * This module is pure and canvas-free: it turns (tasks, matching ids) into a
 * per-row state that both the task table and the renderer read. Keeping it here
 * rather than inside either consumer is what stops the two sides of the split
 * view disagreeing about which row is dimmed.
 *
 * Three states, and a fourth condition that suppresses all of them:
 *
 * - `match`   — in the server's match set. Full contrast, outlined bar, marker.
 * - `context` — a summary that does not itself match but has matching
 *               descendants. Full contrast, no marker, plus an `N of M match`
 *               hint. Without this state a phase would dim while its own
 *               children stayed lit, which reads as a rendering bug.
 * - `dim`     — everything else. Still laid out, still positioned, just lower
 *               contrast.
 * - **zero matches** — dimming does not apply at all. Dimming every row reads
 *               as broken rather than as an empty result (frame A4).
 */

import type { Task } from '@/types';
import type { FilterHighlight } from './engine/GanttEngine';

export type RowFilterState = 'match' | 'context' | 'dim';

export interface ScheduleFilterClassification {
  /** Whether the filter is off entirely: every row shows as usual. */
  isInactive: boolean;
  /**
   * The filter is on but nothing matched. Callers must render every row at full
   * contrast; `stateById` is empty so a caller that forgets still cannot dim.
   */
  isZeroMatch: boolean;
  /** Per-task state. Empty when inactive or zero-match, so the default is "no dimming". */
  stateById: Map<string, RowFilterState>;
  /** Matching-descendant counts for `context` rows, keyed by summary task id. */
  contextCounts: Map<string, { matched: number; total: number }>;
  /** How many of the given tasks match. */
  matchCount: number;
}

const INACTIVE: ScheduleFilterClassification = {
  isInactive: true,
  isZeroMatch: false,
  stateById: new Map(),
  contextCounts: new Map(),
  matchCount: 0,
};

/** Matched-vs-total leaf counts for one subtree — the `N of M` context chip. */
interface Tally {
  matched: number;
  total: number;
  /** Any row at all matches in here, a phase included; `matched` counts leaves only. */
  hit: boolean;
}

/** Index every task under its parent, so the walk can descend without rescanning. */
function groupByParent(allTasks: readonly Task[]): Map<string, Task[]> {
  const childrenByParent = new Map<string, Task[]>();
  for (const task of allTasks) {
    if (!task.parentId) continue;
    const siblings = childrenByParent.get(task.parentId);
    if (siblings) siblings.push(task);
    else childrenByParent.set(task.parentId, [task]);
  }
  return childrenByParent;
}

/**
 * Memoized post-order walk of one subtree's match tally.
 *
 * `tallies` is both the memo and the cycle guard. A deep WBS would otherwise
 * re-walk the same subtree once per ancestor — O(n·depth) on a view that
 * repaints on every filter change.
 */
function tallyFor(
  task: Task,
  childrenByParent: Map<string, Task[]>,
  matched: Set<string>,
  tallies: Map<string, Tally>,
): Tally {
  const cached = tallies.get(task.id);
  if (cached) return cached;

  // Seed with the row itself only when it is a leaf: `N of M` counts real work
  // items, so a phase must not inflate M by counting sub-phases as tasks.
  const children = childrenByParent.get(task.id) ?? [];
  const tally: Tally =
    children.length === 0
      ? { matched: matched.has(task.id) ? 1 : 0, total: 1, hit: matched.has(task.id) }
      : { matched: 0, total: 0, hit: matched.has(task.id) };

  // Set before recursing so a malformed cyclic parentId terminates rather than
  // overflowing the stack — a bad payload must degrade, not crash the view.
  tallies.set(task.id, tally);
  for (const child of children) {
    const childTally = tallyFor(child, childrenByParent, matched, tallies);
    tally.matched += childTally.matched;
    tally.total += childTally.total;
    tally.hit ||= childTally.hit;
  }
  return tally;
}

/**
 * Classify every task against the server's match set.
 *
 * @param allTasks Every task the Schedule could draw, not just the unfolded rows. A
 *   collapsed summary must still know its descendants match — that is what keeps the
 *   `N of M match` hint alive when the row is collapsed.
 * @param matchingIds Ids the shared filter matched, or null when nothing is filtering
 *   (or no answer has arrived yet, which must not dim on a guess).
 */
export function classifyScheduleRows(
  allTasks: readonly Task[],
  matchingIds: ReadonlySet<string> | null,
): ScheduleFilterClassification {
  if (matchingIds === null) return INACTIVE;

  const matched = new Set<string>();
  for (const task of allTasks) if (matchingIds.has(task.id)) matched.add(task.id);

  if (matched.size === 0) {
    return {
      isInactive: false,
      isZeroMatch: true,
      stateById: new Map(),
      contextCounts: new Map(),
      matchCount: 0,
    };
  }

  const childrenByParent = groupByParent(allTasks);

  const stateById = new Map<string, RowFilterState>();
  const contextCounts: ScheduleFilterClassification['contextCounts'] = new Map();
  // Memo shared across the walk — see `tallyFor`.
  const tallies = new Map<string, Tally>();

  for (const task of allTasks) {
    if (matched.has(task.id)) {
      stateById.set(task.id, 'match');
      continue;
    }
    const tally = tallyFor(task, childrenByParent, matched, tallies);
    if (tally.hit) {
      stateById.set(task.id, 'context');
      if (tally.matched > 0) {
        contextCounts.set(task.id, { matched: tally.matched, total: tally.total });
      }
    } else {
      stateById.set(task.id, 'dim');
    }
  }

  return {
    isInactive: false,
    isZeroMatch: false,
    stateById,
    contextCounts,
    matchCount: matched.size,
  };
}

/**
 * Read one row's state, defaulting to `match` (full contrast).
 *
 * Defaulting to `match` rather than `dim` is deliberate: an unknown id must
 * render at full contrast. Dimming is the destructive-looking outcome, so the
 * failure mode of a missing entry should be "shows normally", never "looks
 * disabled".
 */
export function rowFilterState(
  classification: ScheduleFilterClassification,
  taskId: string,
): RowFilterState {
  return classification.stateById.get(taskId) ?? 'match';
}

/**
 * The engine's paint instruction, or null when nothing should dim. Null on a zero match
 * too: a wholly greyed-out chart reads as broken rather than as an empty result.
 */
export function filterHighlight(c: ScheduleFilterClassification): FilterHighlight | null {
  if (c.stateById.size === 0) return null;
  const dimmed = new Set<string>();
  const matched = new Set<string>();
  for (const [id, state] of c.stateById) {
    if (state === 'dim') dimmed.add(id);
    else if (state === 'match') matched.add(id);
  }
  return { dimmed, matched };
}

/** What a screen reader hears after a row's name while a filter is on, or undefined. */
export function rowFilterDescription(
  c: ScheduleFilterClassification,
  taskId: string,
): string | undefined {
  if (isRowDimmed(c, taskId)) return "doesn't match filter";
  return contextHint(c, taskId) ?? undefined;
}

/** True when this row should be painted at reduced contrast. */
export function isRowDimmed(classification: ScheduleFilterClassification, taskId: string): boolean {
  return classification.stateById.get(taskId) === 'dim';
}

/**
 * Apply the opt-in `Only matching rows` switch to a row list.
 *
 * `context` rows survive: dropping a phase whose children match would orphan
 * them in the outline. Off by default — turning it on is the user asserting they
 * want a shorter list and accept losing the surrounding explanation.
 */
export function applyHideNonMatching(
  rows: readonly Task[],
  classification: ScheduleFilterClassification,
  hideNonMatching: boolean,
): Task[] {
  if (!hideNonMatching || classification.isInactive || classification.isZeroMatch) {
    return rows as Task[];
  }
  return rows.filter((t) => classification.stateById.get(t.id) !== 'dim');
}

/**
 * The `N of M match` hint for a context row, or `null` when the row is not one.
 *
 * Survives collapse by construction — the tally is computed over the full task
 * list, never over the visible rows.
 */
export function contextHint(
  classification: ScheduleFilterClassification,
  taskId: string,
): string | null {
  const counts = classification.contextCounts.get(taskId);
  if (!counts) return null;
  return `${counts.matched} of ${counts.total} match`;
}
