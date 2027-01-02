import type { DeliveryMode, Task } from '@/types';
import { postOrderRollup } from './postOrderRollup';

/**
 * How a Schedule outline row presents its delivery mode (#2737, ADR-0801).
 *
 * The two hybrid axes are orthogonal and only one of them describes *how work
 * executes*: `delivery_mode`. `governance_class` is a label saying which way of working the
 * subtree follows, and is deliberately NOT rendered here — a row cannot carry two competing
 * glance signals without one of them being read as the other, and the axis a
 * planner needs to see at a glance is the one the rollup engine keys on.
 *
 * The project's default mode renders nothing (#3300). A 400-row Waterfall plan would
 * otherwise carry 400 identical chips, and so would an Agile plan if the silent mode
 * were always Waterfall. Which mode that is comes from the server, and the outline's
 * foot line and the legend both name it, so a blank is explained and never a guess.
 *
 * The kind is named `waterfall`, not `gated` (#3308). `gated` is a
 * value on the OTHER axis — `governance_class` — and this module resolves its
 * kinds purely from `delivery_mode`, so a task that is `waterfall` + `flow`
 * rendered a chip reading GATED and announced "Gated" to a screen reader: a
 * governance claim asserting the opposite of the row's actual governance value.
 * That is exactly the collapse the paragraph above forbids, committed by the
 * render layer. Every token this module emits — kind, chip label, description,
 * speech — must stay on the delivery axis.
 */
export type RowModeKind = 'waterfall' | 'scrum' | 'kanban' | 'mixed' | 'milestone' | 'unknown';

/** The single-mode kinds a `mixed` row can be composed of, in canonical order. */
export const SINGLE_MODE_ORDER = ['waterfall', 'scrum', 'kanban'] as const;
export type SingleModeKind = (typeof SINGLE_MODE_ORDER)[number];

export interface RowMode {
  kind: RowModeKind;
  /**
   * The row is in the mode new tasks here start in, so it draws nothing. Set from the
   * server's `Project.default_delivery_mode`, never from a mode name in this file.
   */
  isDefault?: boolean;
  /** The stored value of an `unknown` row, as a newer server sent it. */
  raw?: string;
  /**
   * The distinct modes this row resolves from — one entry for a single-mode
   * row, two or three for `mixed`, none for a milestone or an unknown value, always
   * in {@link SINGLE_MODE_ORDER}. The
   * gutter is built from this list rather than from `kind`, so a `scrum +
   * kanban` phase is drawn from its actual two hues instead of a generic
   * "something is mixed" wash that would name neither.
   */
  parts: SingleModeKind[];
}

/**
 * The delivery mode a single row contributes to its ancestors' rollup, or
 * `null` when it contributes nothing.
 *
 * Milestones contribute `null`, and that is the load-bearing case. `is_milestone
 * ⟺ delivery_mode = 'milestone' ⟺ duration = 0` is one coupled fact (see
 * `task_classification._classify_row`), so a gate sitting inside an otherwise
 * uniform phase is not evidence that the phase mixes delivery modes — it is a
 * gate. Counting it would mark almost every phase in every plan `MIXED`, which
 * would make the signal useless on exactly the plans it exists for.
 */
function contributedMode(task: Task): SingleModeKind | null {
  if (task.isMilestone) return null;
  const mode: DeliveryMode = task.deliveryMode ?? 'waterfall';
  return isWorkMode(mode) ? mode : null;
}

function isWorkMode(mode: string): mode is SingleModeKind {
  return (SINGLE_MODE_ORDER as readonly string[]).includes(mode);
}

/** A row that says something other than a mode of work, or `null`. */
function standaloneMode(task: Task): RowMode | null {
  if (task.isMilestone || task.deliveryMode === 'milestone')
    return { kind: 'milestone', parts: [] };
  const stored: string | undefined = task.deliveryMode;
  return stored !== undefined && !isWorkMode(stored)
    ? { kind: 'unknown', raw: stored, parts: [] }
    : null;
}

function toRowMode(parts: Set<SingleModeKind>): RowMode {
  const ordered = SINGLE_MODE_ORDER.filter((m) => parts.has(m));
  return {
    kind: ordered.length > 1 ? 'mixed' : (ordered[0] ?? 'waterfall'),
    parts: ordered.length ? ordered : ['waterfall'],
  };
}

/**
 * Resolve every task's presented mode, rolling descendants up into parents.
 *
 * A parent reads from **its descendants**, not from its own `delivery_mode`.
 * That is deliberate and matches the design handoff (case 04): after cascading
 * scrum onto phase 4 while 4.1 keeps a waterfall override, phase 4 reads `MIXED`
 * even though its own field now says scrum. The chip describes the subtree the
 * planner is looking at. The row's own stored value is in the "Delivery mode" field
 * of the task drawer and the task page (`sections/ClassificationFields`), and in the
 * "Now" block of the classification popover.
 *
 * A parent whose descendants are all milestones (so they contribute nothing)
 * falls back to its own mode rather than to the `waterfall` default — otherwise a
 * gate-only phase in a scrum branch would silently read as waterfall.
 *
 * O(n) over the task list: one pass to index children, one post-order walk.
 * Callers memoize on the task array.
 */
export function computeRowModes(
  tasks: Task[],
  /** `Project.default_delivery_mode`. While it is unknown, every row names its mode. */
  defaultMode?: DeliveryMode,
): Map<string, RowMode> {
  const { resolved, childIds } = postOrderRollup(tasks, contributedMode, toRowMode);
  for (const task of tasks) {
    const own = childIds.has(task.id) ? null : standaloneMode(task);
    const mode = own ?? resolved.get(task.id);
    if (mode) {
      resolved.set(task.id, mode.kind === defaultMode ? { ...mode, isDefault: true } : mode);
    }
  }
  return resolved;
}

export interface ModePresentation {
  /** Drawn before the word, so the mode does not rest on color. */
  glyph: string;
  /** The mode's word, as the chip, the legend and the drawer all write it. */
  label: string;
  /** Sentence naming what the mode means, for the chip's title/aria-label. */
  description: string;
  /** CSS colors for each band of the gutter, top to bottom. */
  colors: string[];
}

/**
 * Per-part color, as a CSS custom property rather than a literal.
 *
 * `--agile` / `--kanban` are the same hues the canvas uses (`COLOR.deliveryScrum`
 * / `COLOR.deliveryKanban` in GanttRenderer.ts) and the same ones ScheduleLegend's
 * swatches already draw, so a row's gutter, its bar texture and the legend entry
 * that explains them cannot drift apart. `--ink-2` carries the waterfall band: it is
 * the neutral that flips light/dark, which `--navy` (light-only) does not.
 */
const PART_COLOR: Record<SingleModeKind, string> = {
  waterfall: 'var(--ink-2)',
  scrum: 'var(--agile)',
  kanban: 'var(--kanban)',
};

const GLYPH: Record<RowModeKind, string> = {
  waterfall: '▬',
  scrum: '◷',
  kanban: '⇶',
  mixed: '◐',
  milestone: '◆',
  unknown: '?',
};

export const MODE_LABEL: Record<RowModeKind, string> = {
  waterfall: 'Waterfall',
  scrum: 'Scrum',
  kanban: 'Kanban',
  mixed: 'Mixed',
  milestone: 'Milestone',
  unknown: 'Unknown',
};

/** A stored `delivery_mode` in words. A value this client does not know is "Unknown". */
export function deliveryModeLabel(mode: string): string {
  return isWorkMode(mode) || mode === 'milestone' ? MODE_LABEL[mode] : MODE_LABEL.unknown;
}

const SINGLE_DESCRIPTION: Record<SingleModeKind, string> = {
  waterfall: 'Waterfall — progress is entered explicitly and dates are governed by the schedule',
  scrum: 'Scrum — progress rolls up from story-point burndown, and velocity feeds Monte Carlo',
  kanban: 'Kanban — progress rolls up from item throughput',
};

/** Whether a row draws its mode: every mode except the project's default. */
export function isModeVisible(mode: RowMode | undefined): mode is RowMode {
  return mode !== undefined && !mode.isDefault;
}

export function modePresentation(mode: RowMode): ModePresentation {
  const base = { glyph: GLYPH[mode.kind], label: MODE_LABEL[mode.kind] };
  if (mode.kind === 'milestone')
    return {
      ...base,
      description: 'Milestone — a zero-duration gate, not a mode a phase rolls up',
      colors: ['var(--ink-2)'],
    };
  if (mode.kind === 'unknown')
    return {
      ...base,
      description: `Unknown delivery mode: ${mode.raw ?? ''}`,
      colors: ['var(--ink-2)'],
    };
  if (mode.kind !== 'mixed') {
    return {
      ...base,
      description: SINGLE_DESCRIPTION[mode.kind],
      colors: [PART_COLOR[mode.kind]],
    };
  }
  const names = mode.parts.map((p) => SINGLE_DESCRIPTION[p].split(' —')[0].toLowerCase());
  return {
    ...base,
    description: `Mixed subtree — this branch contains ${names.join(' and ')} work. Dependencies still cross the boundary; nothing forks.`,
    colors: mode.parts.map((p) => PART_COLOR[p]),
  };
}

/**
 * The `background` value for a mode gutter: one solid band per contributing
 * mode, split evenly top to bottom.
 *
 * A `mixed` phase is drawn from the hues actually present rather than a fixed
 * two-tone, so `scrum + kanban` and `waterfall + scrum` are visibly different
 * branches instead of both reading "mixed, somehow".
 */
export function gutterBackground(colors: string[]): string {
  if (colors.length === 1) return colors[0];
  const step = 100 / colors.length;
  const stops = colors.map((c, i) => `${c} ${i * step}% ${(i + 1) * step}%`);
  return `linear-gradient(180deg, ${stops.join(', ')})`;
}

/**
 * The delivery-mode phrase a screen reader hears for a row.
 *
 * Every row has one, the project's default mode included: a sighted reader learns what
 * a blank means from the foot line and the legend, and speech has no blank to explain.
 *
 * Shorter than {@link modePresentation}'s `description` on purpose. This is read on
 * every row a user arrows through, so it names the modes and stops.
 */
export function rowModeSpeech(mode: RowMode): string {
  if (mode.kind === 'mixed') {
    return `Mixed delivery — this branch contains ${mode.parts.join(' and ')} work`;
  }
  if (mode.kind === 'unknown') return `Unknown delivery mode ${mode.raw ?? ''}`.trimEnd();
  return `${MODE_LABEL[mode.kind]} delivery`;
}

/** The non-default modes a plan contains, in legend order. */
export function modesPresent(modes: ReadonlyMap<string, RowMode>): RowMode[] {
  const byKind = new Map<RowModeKind, RowMode>();
  for (const mode of modes.values()) {
    if (isModeVisible(mode) && !byKind.has(mode.kind)) byKind.set(mode.kind, mode);
  }
  const order: RowModeKind[] = ['waterfall', 'scrum', 'kanban', 'mixed', 'milestone', 'unknown'];
  return order.flatMap((kind) => byKind.get(kind) ?? []);
}

/** The outline's one-line key to its blank Mode cells. */
export function blankModeSentence(defaultMode: DeliveryMode): string {
  return `A blank Mode cell means ${deliveryModeLabel(defaultMode)}, this project's default.`;
}
