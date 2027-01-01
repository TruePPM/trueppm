/**
 * The shell v2 Schedule toolbar's concession ladder (#4796, rule 343).
 *
 * Pass 2 cuts the v1 toolbar's eleven equal-weight controls to three tiers:
 *
 * - **Primary** — Filter, Zoom, Add item. Never fold. Zoom may *collapse* to a
 *   select-style trigger that still shows the current tier, and Add item may
 *   collapse to an icon button that keeps its accessible name, but neither
 *   ever leaves the bar.
 * - **Inline** — Today, Baseline. In the bar at 1440, demoted
 *   into the overflow as the bar narrows. Critical-only is gone: critical is a shared
 *   filter key, set in Filter.
 * - **Overflow** — Group, Columns, Expand all, Collapse all, Dependency links (the design's "Link mode": it shows or hides the arrows, so it is named for what it does), Export. Always in
 *   the labeled overflow; the overflow's accessible name carries the count.
 *
 * The legend is information, not a control (rule 343 (e): a readout may only
 * shorten, never hide), so its only rung *relocates* it into the timeline
 * header; it never reaches the overflow.
 *
 * Filter's chips are not a rung. They live in the bar's one flexible zone
 * (`TOOLBAR_FLEX_ATTR`), which is charged at its fully collapsed width, so they are down
 * to "+N more" before the first rung is spent.
 *
 * **Order.** The design's ladder reads "1024 folds Baseline;
 * 768 folds Today and Zoom becomes a select; 390 makes Add item an icon". Rule
 * 343 (d) is binding over a design's interleaving: every collapse is spent
 * before any demotion, because a collapse costs a glance and a demotion costs a
 * hunt. The readouts shorten first, then Zoom collapses and the legend relocates, then the two inline
 * commands demote in the design's relative order, and Add item — tier A —
 * collapses last (rule 343 (e): tier A concedes last or never). The widths the
 * design names are where its own strings landed; the loop measures, so the
 * real thresholds move with the project's strings, the rail and edit rights.
 */

import type { SentenceDensity } from '../toolbar/toolbarLadder';

export type Placement = 'bar' | 'overflow';

/** Where every width-sensitive part of the v2 toolbar stands right now. */
export interface ScheduleV2Composition {
  /**
   * The sentence saying where Add item will put the row. `none` keeps it for a screen
   * reader only.
   */
  insertTarget: SentenceDensity;
  /**
   * The mode chip, the rights badge, the plan state and the session's change count.
   * `short` drops their explanations and keeps the fact itself.
   */
  readouts: 'full' | 'short';
  /** `segmented`: −/tier/+/Fit inline; `select`: one `Month ▾` trigger. */
  zoom: 'segmented' | 'select';
  /** Toolbar row, or relocated into the timeline header. Never hidden. */
  legend: 'bar' | 'timeline-header';
  baseline: Placement;
  today: Placement;
  /** `labeled`: "+ Item"; `icon`: `+`. The button is named "Add item" either way. */
  addTask: 'labeled' | 'icon';
}

export interface ScheduleV2Rung {
  id: string;
  /** `collapse` keeps the control in the bar; `demote` moves it to the overflow. */
  kind: 'collapse' | 'demote';
  /** Seed saving in px; the fit loop replaces it with the observed one. */
  estimate: number;
  apply: (draft: ScheduleV2Composition) => void;
}

export const SCHEDULE_V2_BASE: Readonly<ScheduleV2Composition> = {
  insertTarget: 'full',
  readouts: 'full',
  zoom: 'segmented',
  legend: 'bar',
  baseline: 'bar',
  today: 'bar',
  addTask: 'labeled',
};

export const SCHEDULE_V2_LADDER: readonly ScheduleV2Rung[] = [
  // --- Collapses: nothing leaves the bar. -------------------------------
  // The readouts shorten before any control changes shape (rule 343 e), so moving
  // the outline cursor, which changes the sentence, never moves a button.
  {
    id: 'insert-short',
    kind: 'collapse',
    estimate: 110,
    apply: (c) => {
      c.insertTarget = 'short';
    },
  },
  {
    id: 'insert-none',
    kind: 'collapse',
    estimate: 88,
    apply: (c) => {
      c.insertTarget = 'none';
    },
  },
  {
    id: 'readouts-short',
    kind: 'collapse',
    estimate: 160,
    apply: (c) => {
      c.readouts = 'short';
    },
  },
  {
    id: 'zoom-select',
    kind: 'collapse',
    estimate: 96,
    apply: (c) => {
      c.zoom = 'select';
    },
  },
  {
    id: 'legend-header',
    kind: 'collapse',
    estimate: 300,
    apply: (c) => {
      c.legend = 'timeline-header';
    },
  },
  // --- Demotions, in the design's relative order. -----------------------
  {
    id: 'baseline',
    kind: 'demote',
    estimate: 84,
    apply: (c) => {
      c.baseline = 'overflow';
    },
  },
  {
    id: 'today',
    kind: 'demote',
    estimate: 60,
    apply: (c) => {
      c.today = 'overflow';
    },
  },
  // --- Tier A concedes last, and only collapses. ------------------------
  {
    id: 'add-task-icon',
    kind: 'collapse',
    estimate: 64,
    apply: (c) => {
      c.addTask = 'icon';
    },
  },
];

export const SCHEDULE_V2_MAX_STEP = SCHEDULE_V2_LADDER.length;

/** The composition after the first `step` rungs have been spent. */
export function resolveV2Composition(step: number): ScheduleV2Composition {
  const draft: ScheduleV2Composition = { ...SCHEDULE_V2_BASE };
  const n = Math.max(0, Math.min(step, SCHEDULE_V2_LADDER.length));
  for (let i = 0; i < n; i++) SCHEDULE_V2_LADDER[i].apply(draft);
  return draft;
}

/** The commands that live in the overflow at every width. */
export const ALWAYS_OVERFLOW = [
  'group',
  'columns',
  'expandAll',
  'collapseAll',
  'linkMode',
  'export',
] as const;
export type DemotableCommand = 'baseline' | 'today';

/**
 * Inline commands currently demoted, in bar order. `baselineAvailable` is false
 * when the project has no baseline to draw: a Baseline toggle with nothing to
 * draw is a control that lies, so it is in neither the bar nor the overflow.
 */
export function demotedCommands(
  c: ScheduleV2Composition,
  baselineAvailable: boolean,
): DemotableCommand[] {
  const out: DemotableCommand[] = [];
  if (c.today === 'overflow') out.push('today');
  if (baselineAvailable && c.baseline === 'overflow') out.push('baseline');
  return out;
}

/**
 * How many commands the overflow menu holds right now — counted from what it
 * renders, never from `ALWAYS_OVERFLOW`'s length. Group is offered only with
 * edit rights, and Columns and Export only when they have a row to show, so a
 * fixed count would name items a reader cannot find. Expand all, Collapse all,
 * Dependency links and All links and labels are always present on the desktop.
 */
export function overflowCommandCount(present: {
  group: boolean;
  columns: boolean;
  exportItems: boolean;
  demoted: number;
  /** The v1 acts carried into the overflow (#5106), one per row rendered. */
  actions?: number;
  /** The four rows that act on the desktop outline and chart; absent on the phone list (#5106). */
  outlineControls?: boolean;
}): number {
  return (
    (present.group ? 1 : 0) +
    (present.columns ? 1 : 0) +
    (present.outlineControls === false ? 0 : 4) +
    (present.exportItems ? 1 : 0) +
    present.demoted +
    (present.actions ?? 0)
  );
}

/** The overflow trigger's accessible name — it carries the count (#4796). */
export function overflowLabel(count: number): string {
  return `More schedule actions, ${count} ${count === 1 ? 'item' : 'items'}`;
}
