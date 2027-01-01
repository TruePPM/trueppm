import {
  DEFAULT_COL_WIDTHS,
  defaultVisibilityFor,
  MIN_COL_WIDTHS,
  type ColumnKey,
} from '@/hooks/useColumnWidths';
import type { ScheduleViewMode } from '@/stores/scheduleStore';
import type { Task } from '@/types';
import { isMissingCommittedStart } from '../missingCommittedStart';

/** The grid's share of the split pane when the reader has not moved the divider (#4503). */
export const V2_GRID_SHARE = 0.4;
/**
 * The narrowest Task column the default will open with. A level-3 row with a chip
 * spends ~84px of it on indent and chip, leaving ~124px of name (#5368).
 */
export const V2_READABLE_TASK_WIDTH = 208;
/** The fixed outline width of the Timeline, and of the Grid until the split pane is measured. */
export const V2_GRID_WIDTH = 632;
/** Non-task columns of the full v2 set (wbs 48 + mode 96 + owner 72 + finish 74 + float 56). */
export const V2_FIXED_COLUMNS_WIDTH = 346;
/** Default columns given up, one step at a time, when 40% cannot hold them and a readable name. */
const V2_HIDE_STEPS: readonly (readonly ColumnKey[])[] = [
  [],
  ['mode', 'totalFloat'],
  ['mode', 'totalFloat', 'finish'],
];

/** Width of the non-task columns that are showing, plus the row's grip and nudge lanes. */
function takenWidth(
  reserve: number,
  explicit: Partial<Record<ColumnKey, boolean>>,
  hidden: readonly ColumnKey[],
): number {
  const defaults = defaultVisibilityFor(null, true);
  return (Object.keys(DEFAULT_COL_WIDTHS) as ColumnKey[]).reduce(
    (sum, k) =>
      k !== 'task' && (explicit[k] ?? (defaults[k] && !hidden.includes(k)))
        ? sum + DEFAULT_COL_WIDTHS[k]
        : sum,
    reserve,
  );
}

/**
 * Which default columns a split pane `paneWidth` px wide leaves out on `surface`.
 *
 * Decided from the DEFAULT set at its DEFAULT widths only: were the reader's widths
 * or column choices read here, widening or showing one column would hide another
 * (and unmount its resize handle mid-drag). The Timeline renders only ID, Task and
 * Mode and keeps all three.
 */
export function v2HiddenColumns(
  paneWidth: number,
  reserve: number,
  surface: ScheduleViewMode = 'grid',
): readonly ColumnKey[] {
  if (paneWidth <= 0 || surface === 'timeline') return [];
  const target = Math.round(paneWidth * V2_GRID_SHARE);
  let hidden: readonly ColumnKey[] = [];
  for (hidden of V2_HIDE_STEPS) {
    if (takenWidth(reserve, {}, hidden) + V2_READABLE_TASK_WIDTH <= target) break;
  }
  return hidden;
}

/**
 * The width the Task column opens at. On the Grid it is what 40% of the pane leaves
 * after the showing columns; a readable name outranks the ratio, so the grid can be
 * wider than 40%. Those columns are budgeted at their DEFAULT widths: budgeting the
 * reader's would hand every pixel added to a column back out of Task, and that column's
 * resize handle would never move. The 40% split is the Grid's alone: the Timeline, and a pane not yet
 * measured, keep the fixed width.
 *
 * `explicit` is the reader's own column choices, which count against the budget.
 * `insertReserve` is the lane the row adds for its insert `+` when the WBS column is
 * hidden; it does not decide which columns hide, because that reads defaults only.
 */
export function v2TaskWidth(
  paneWidth: number,
  reserve: number,
  explicit: Partial<Record<ColumnKey, boolean>>,
  surface: ScheduleViewMode = 'grid',
  insertReserve = 0,
): number {
  if (paneWidth <= 0 || surface === 'timeline') {
    return Math.max(MIN_COL_WIDTHS.task, V2_GRID_WIDTH - V2_FIXED_COLUMNS_WIDTH - reserve);
  }
  const hidden = v2HiddenColumns(paneWidth, reserve, surface);
  const target = Math.round(paneWidth * V2_GRID_SHARE);
  return Math.max(
    V2_READABLE_TASK_WIDTH,
    target - insertReserve - takenWidth(reserve, explicit, hidden),
  );
}
/** The opening window: 12 weeks, starting 16 days before today (#5106). */
export const V2_WINDOW_DAYS = 84;
/**
 * Whole days: `openingWindow` rounds the center date, so a fractional lead would
 * shift the left edge by a day. 16/84 puts the today line at 19% of the width,
 * inside the left fifth.
 */
export const V2_LEAD_DAYS = 16;
/** Children shown under an expanded phase before the "N more" chip (#5106). */
export const V2_CHILD_CAP = 10;

const DAY_MS = 86_400_000;

/** ISO date `days` from `today` (fractional days round to the nearest whole day). */
export function shiftIso(today: string, days: number): string {
  const t = Date.parse(`${today}T00:00:00Z`) + Math.round(days) * DAY_MS;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * The opening viewport: px/day that fits 12 weeks into the timeline, and the
 * date at the viewport's center (the engine centers on a date), so that the
 * left edge lands 16 days before today.
 */
export function openingWindow(
  today: string,
  viewportPx: number,
): { pxPerDay: number; centerIso: string } {
  return {
    pxPerDay: viewportPx / V2_WINDOW_DAYS,
    centerIso: shiftIso(today, -V2_LEAD_DAYS + V2_WINDOW_DAYS / 2),
  };
}

/**
 * Ids to expand on open: the root phase that contains `today` (or, when none
 * does, the first unfinished root phase) and every summary beneath it. Other
 * phases open collapsed so today's work is the thing above the fold.
 */
export function openingExpandedIds(tasks: readonly Task[], today: string): string[] {
  const byParent = new Map<string, Task[]>();
  const roots: Task[] = [];
  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    const parent = t.parentId ?? null;
    if (parent && ids.has(parent)) {
      const list = byParent.get(parent) ?? [];
      list.push(t);
      byParent.set(parent, list);
    } else roots.push(t);
  }
  const phases = roots.filter((t) => t.isSummary);
  if (phases.length === 0) return [];
  const contains = (t: Task) => !!t.start && !!t.finish && t.start <= today && today <= t.finish;
  const current =
    phases.find(contains) ??
    phases.find((t) => (t.progress ?? 0) < 100) ??
    phases[phases.length - 1];
  const out: string[] = [];
  const walk = (t: Task) => {
    if (!t.isSummary) return;
    out.push(t.id);
    for (const c of byParent.get(t.id) ?? []) walk(c);
  };
  walk(current);
  return out;
}

/** Loaded tasks above which a plan opens collapsed around its critical path (ADR-1485). */
export const V2_COLLAPSED_OPEN_TASKS = 1000;
/** Rows a collapsed opening may list. One more level is opened only while it stays under. */
export const V2_COLLAPSED_OPEN_ROWS = 600;

/**
 * Ids to expand when a plan is too long to open by phase: the summaries above a critical
 * task, one outline level at a time, for as long as every level fits in `maxRows`. Other
 * branches stay folded, so the rows on screen are the ones that set the finish date.
 *
 * A level is opened whole or not at all. Stopping partway would show some critical
 * branches and not others, with nothing to say which. Returns null when no phase holds a
 * critical task, so the caller can open by date instead.
 */
export function criticalExpandedIds(
  tasks: readonly Task[],
  maxRows: number = V2_COLLAPSED_OPEN_ROWS,
  cap: number = V2_CHILD_CAP,
): string[] | null {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const childCount = new Map<string, number>();
  let rows = 0;
  for (const t of tasks) {
    if (t.parentId && byId.has(t.parentId)) {
      childCount.set(t.parentId, (childCount.get(t.parentId) ?? 0) + 1);
    } else rows += 1;
  }
  const critical = new Set<string>();
  for (const t of tasks) {
    if (t.isSummary || !t.isCritical || t.isComplete) continue;
    for (let p = t.parentId ? byId.get(t.parentId) : undefined; p && !critical.has(p.id); ) {
      critical.add(p.id);
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }
  }
  if (critical.size === 0) return null;
  const depthOf = (t: Task): number => {
    let depth = 0;
    for (let p = t.parentId ? byId.get(t.parentId) : undefined; p; depth += 1) {
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }
    return depth;
  };
  const levels: string[][] = [];
  for (const id of critical) {
    const t = byId.get(id);
    if (t) (levels[depthOf(t)] ??= []).push(id);
  }
  const out: string[] = [];
  for (const level of levels) {
    // The ten-child cap holds the rest of a long phase behind one "N more" row.
    const added = level.reduce((n, id) => n + Math.min(childCount.get(id) ?? 0, cap), 0);
    if (rows + added > maxRows) break;
    rows += added;
    out.push(...level);
  }
  return out;
}

/** Which phases a plan opens with: by critical path on a large plan, else today's phase. */
export function openingPhaseIds(tasks: readonly Task[], today: string): string[] {
  const critical = tasks.length > V2_COLLAPSED_OPEN_TASKS ? criticalExpandedIds(tasks) : null;
  return critical ?? openingExpandedIds(tasks, today);
}

/**
 * The date to center on so today keeps its opening place (the left fifth) at a zoom
 * the reader chose earlier, rather than at the 12-week default.
 */
export function openingCenterAt(today: string, viewportPx: number, pxPerDay: number): string {
  return shiftIso(today, (0.5 - V2_LEAD_DAYS / V2_WINDOW_DAYS) * (viewportPx / pxPerDay));
}

export interface CapResult<T extends { id: string }> {
  rows: T[];
  /** Hidden-child count per capped parent id. */
  hiddenByParent: Map<string, number>;
}

/**
 * Cap each expanded parent's direct children at `cap`, hiding the rest (and
 * their subtrees) until the parent id is in `showAll`. Ids in `exempt` (a
 * selected or jumped-to row and its ancestors) are never hidden. `parentOf` returns a
 * row's parent id. Order is preserved.
 */
export function capChildren<T extends { id: string }>(
  rows: readonly T[],
  parentOf: (row: T) => string | null,
  showAll: ReadonlySet<string>,
  cap = V2_CHILD_CAP,
  exempt: ReadonlySet<string> = new Set(),
): CapResult<T> {
  const seen = new Map<string, number>();
  const hiddenParents = new Set<string>();
  const hiddenByParent = new Map<string, number>();
  const out: T[] = [];
  for (const row of rows) {
    const parent = parentOf(row);
    if (parent && hiddenParents.has(parent)) {
      // Descendant of a hidden row: hidden with it.
      hiddenParents.add(row.id);
      continue;
    }
    if (parent && !showAll.has(parent) && !exempt.has(row.id)) {
      const n = (seen.get(parent) ?? 0) + 1;
      seen.set(parent, n);
      if (n > cap) {
        hiddenParents.add(row.id);
        hiddenByParent.set(parent, (hiddenByParent.get(parent) ?? 0) + 1);
        continue;
      }
    }
    out.push(row);
  }
  return { rows: out, hiddenByParent };
}

export interface GridWarnings {
  total: number;
  noCommittedStart: number;
  blocked: number;
}

/** The numbers the grid footer and the header roll-up print (#5106 "one warning"). */
export function gridWarnings(tasks: readonly Task[]): GridWarnings {
  let noCommittedStart = 0;
  let blocked = 0;
  for (const t of tasks) {
    if (t.isSummary) continue;
    if (isMissingCommittedStart(t)) noCommittedStart += 1;
    if (t.blockedReason) blocked += 1;
  }
  return { total: tasks.filter((t) => !t.isSummary).length, noCommittedStart, blocked };
}

/** "12 tasks · 2 blocked · 3 no committed start" — only non-zero warnings appear. */
export function gridFooterText(w: GridWarnings): string {
  const parts = [`${w.total} ${w.total === 1 ? 'task' : 'tasks'}`];
  if (w.blocked > 0) parts.push(`${w.blocked} blocked`);
  return parts.join(' · ');
}
