/**
 * The Schedule canvas's named layers, back to front, and the density rules that
 * thin them out (ADR-1485, child 9).
 *
 * Two readers resolve the same rules from the same function: the engine, to decide
 * what to draw, and the host, to tell the reader what is not drawn. Hiding a link
 * or a label silently is not allowed, so a rule added here needs its words in the
 * legend too (`useScheduleDensity`).
 */
import type { TaskLink } from '@/types';

/** Where a layer paints: one of the three canvases (rule 59), or DOM over them. */
export type GanttLayerSurface = 'background' | 'bars' | 'interaction' | 'dom';

export interface GanttLayer {
  id: `L${number}`;
  paints: string;
  surface: GanttLayerSurface;
}

/**
 * Paint order, back to front. `GanttEngineImpl` draws them: `_paintBg` L0 to L2,
 * `_paintAllBars` L3 to L10, `_paintInteraction` L11. L12 and L13 are DOM.
 *
 * L3, L6, L8 and L9 share one pass per row, so a row's whole stack is painted
 * before the links (L4, L5), which then run over the bars; the on-bar names of L6
 * come after the links so that no link strikes through a name.
 */
export const GANTT_LAYERS: readonly GanttLayer[] = [
  { id: 'L0', paints: 'Ground', surface: 'background' },
  { id: 'L1', paints: 'Grid', surface: 'background' },
  { id: 'L2', paints: 'Time bands and reference lines', surface: 'background' },
  { id: 'L3', paints: 'Baseline halos', surface: 'bars' },
  { id: 'L4', paints: 'Links, non-critical', surface: 'bars' },
  { id: 'L5', paints: 'Links, critical', surface: 'bars' },
  { id: 'L6', paints: 'Bars', surface: 'bars' },
  { id: 'L7', paints: 'Agent work', surface: 'bars' },
  { id: 'L8', paints: 'State frames', surface: 'bars' },
  { id: 'L9', paints: 'Variance and forecast', surface: 'bars' },
  { id: 'L10', paints: 'Focus and hover', surface: 'bars' },
  { id: 'L11', paints: 'Interaction preview', surface: 'interaction' },
  { id: 'L12', paints: 'Presence', surface: 'dom' },
  { id: 'L13', paints: 'HUD', surface: 'dom' },
];

/** Above this many rows, L4 draws only the selected item's chain. */
export const LINKS_MAX_ROWS = 150;
/** Below this zoom, L4 draws only the selected item's chain. */
export const LINKS_MIN_PX_PER_DAY = 40;
/** Above this many rows, on-bar names and progress labels come off L6. */
export const LABELS_MAX_ROWS = 400;

export interface DensityInput {
  /** Rows in the outline after folding and filtering, on screen or not. */
  rows: number;
  pxPerDay: number;
  /** The reader asked for every link and label at any density. */
  showAll: boolean;
}

export interface DensityRules {
  /** L4 is thinned: critical links and the selected item's chain only. L5 never is. */
  linksReduced: boolean;
  /** On-bar names and progress labels are off. */
  labelsOff: boolean;
}

/**
 * Both thresholds are exclusive: 150 rows at 40 px per day still draws every link,
 * and 400 rows still draws every label. Zoom is rounded first because the engine
 * derives it back from px per ms, and the Day tier's 40 can come out a hair under.
 */
export function resolveDensity({ rows, pxPerDay, showAll }: DensityInput): DensityRules {
  if (showAll) return { linksReduced: false, labelsOff: false };
  const zoom = Math.round(pxPerDay * 1000) / 1000;
  return {
    linksReduced: rows > LINKS_MAX_ROWS || zoom < LINKS_MIN_PX_PER_DAY,
    labelsOff: rows > LABELS_MAX_ROWS,
  };
}

/** A link spanning more than this many chart widths is drawn as a stub at each end. */
export const STUB_MIN_VIEWPORTS = 2;
/** Links beyond this many at one end of a bar are shown as one, with a count. */
export const STUB_BUNDLE_MAX = 6;
/** Half the diagonal of a milestone's diamond, where a link meets it. */
export const MILESTONE_ANCHOR_PX = 9;

/** Exclusive: a link of exactly two chart widths still draws as a line. */
export function isStubSpan(spanPx: number, viewportPx: number): boolean {
  return viewportPx > 0 && Math.abs(spanPx) > STUB_MIN_VIEWPORTS * viewportPx;
}

/** Links replaced by stubs, and the room the stubs take at the end of each bar. */
export interface LinkStubMarks {
  linkIds: ReadonlySet<string>;
  leadByTask: ReadonlyMap<string, number>;
}

/** How many links up and down from a selected item its chain reaches. */
const CHAIN_HOPS_UP = 2;
const CHAIN_HOPS_DOWN = 1;

/**
 * Ids of the links in the selected items' chain: two hops of predecessors, one of
 * successors. Enough to answer "what is holding this, and what does it hold",
 * without redrawing most of a densely linked plan.
 */
export function selectionChainLinkIds(
  links: readonly TaskLink[],
  selected: ReadonlySet<string>,
): ReadonlySet<string> {
  const chain = new Set<string>();
  if (selected.size === 0) return chain;
  const walk = (
    hops: number,
    near: (l: TaskLink) => string,
    far: (l: TaskLink) => string,
  ): void => {
    let frontier: ReadonlySet<string> = selected;
    for (let hop = 0; hop < hops && frontier.size > 0; hop++) {
      const next = new Set<string>();
      for (const link of links) {
        if (!frontier.has(near(link))) continue;
        chain.add(link.id);
        next.add(far(link));
      }
      frontier = next;
    }
  };
  walk(
    CHAIN_HOPS_UP,
    (l) => l.targetId,
    (l) => l.sourceId,
  );
  walk(
    CHAIN_HOPS_DOWN,
    (l) => l.sourceId,
    (l) => l.targetId,
  );
  return chain;
}
