import type { Task, TaskLink } from '@/types';
import { dateToLeft, dateToRight, milestoneX, type GanttScaleData } from './engine';
import {
  baselineMarkDays,
  canAnchorLink,
  type BaselineDates,
  type BaselineMoves,
} from './engine/GanttRenderer';
import { isStubSpan, MILESTONE_ANCHOR_PX, STUB_BUNDLE_MAX } from './engine/ganttLayers';
import { fmtUtcShort } from '@/lib/formatUtcDate';

/** Width of one stub, and of a labeled one. Fixed, so the bar's name can start after it. */
export const STUB_PX = 24;
/** One stub under a finger (rule 5). Its height is the row's, 44px on a coarse pointer. */
export const STUB_COARSE_PX = 44;
export const STUB_LABELED_PX = 160;
/** A count of stubs; already wide enough for a finger. */
const STUB_BUNDLE_PX = 48;
const STUB_GAP_PX = 4;

/** One end of a link whose other end is too far away to draw a line to. */
export interface LinkStub {
  linkId: string;
  near: Task;
  far: Task;
  /** Where on the far task the link ends, for the chart to scroll to. */
  date: string;
  /** "4 Handover, Oct 4": the far task and the date the link touches. */
  label: string;
}

type BarEdge = 'start' | 'finish';

/**
 * The edge of each bar a link of this type meets, as the line draws it: `collectFSGroup`
 * for FS and `nonFSGeometry` for the rest (`GanttRenderer.ts`).
 */
const LINK_EDGES: Record<TaskLink['type'], { source: BarEdge; target: BarEdge }> = {
  FS: { source: 'finish', target: 'start' },
  SS: { source: 'start', target: 'start' },
  FF: { source: 'finish', target: 'finish' },
  SF: { source: 'start', target: 'finish' },
};

/** The stubs for the links into, or out of, one edge of one bar. */
export interface StubGroup {
  key: string;
  near: Task;
  row: number;
  /** Whether the near task is the link's successor or its predecessor. */
  side: 'in' | 'out';
  /** The edge of the near bar the links meet; the group sits just outside it. */
  edge: BarEdge;
  /** Content-space x of the group's left edge. */
  left: number;
  width: number;
  /** Shown as one count: more than {@link STUB_BUNDLE_MAX}, and not opened. */
  bundled: boolean;
  stubs: LinkStub[];
}

export interface StubPlan {
  linkIds: ReadonlySet<string>;
  groups: StubGroup[];
  /** Room each group takes at the end of its bar, so the bar's own labels start after it. */
  leadByTask: ReadonlyMap<string, number>;
}

function anchors(t: Task, scales: GanttScaleData): { left: number; right: number } {
  if (!t.isMilestone) {
    return { left: dateToLeft(t.start, scales), right: dateToRight(t.finish, scales) };
  }
  const x = milestoneX(t.start, t.milestoneAtDayEnd, scales);
  return { left: x - MILESTONE_ANCHOR_PX, right: x + MILESTONE_ANCHOR_PX };
}

const NONE_OPEN: ReadonlySet<string> = new Set();

const nameOf = (t: Task): string => (t.wbs ? `${t.wbs} ${t.name}` : t.name);

const dateAt = (t: Task, edge: BarEdge): string => (edge === 'start' ? t.start : t.finish);
const xAt = (at: { left: number; right: number }, edge: BarEdge): number =>
  edge === 'start' ? at.left : at.right;

/**
 * Which drawn links span more than two viewports, and where their two stubs go.
 *
 * `drawn` is the density rules' verdict: a link the chart leaves out gets no stub, or the
 * stubs would bring back the crowding the rules took away.
 */
export function planLinkStubs({
  tasks,
  links,
  scales,
  viewportPx,
  drawn,
  stubPx = STUB_PX,
  open = NONE_OPEN,
  baselineDates = null,
  baselineMoves = null,
}: {
  tasks: readonly Task[];
  links: readonly TaskLink[];
  scales: GanttScaleData | null;
  viewportPx: number;
  drawn: (link: TaskLink) => boolean;
  /** Width of one unlabeled stub: {@link STUB_COARSE_PX} on a coarse pointer. */
  stubPx?: number;
  /** Keys of the counts the reader has opened into their stubs. */
  open?: ReadonlySet<string>;
  /** The drawn baseline's dates, or null with no baseline on the chart. */
  baselineDates?: ReadonlyMap<string, BaselineDates> | null;
  /** The moves that decide which of those are marked, as the chart was given them. */
  baselineMoves?: BaselineMoves | null;
}): StubPlan {
  const linkIds = new Set<string>();
  const leadByTask = new Map<string, number>();
  const byEnd = new Map<string, StubGroup>();
  if (!scales || viewportPx <= 0) return { linkIds, groups: [], leadByTask };
  const rows = new Map<string, { task: Task; row: number }>();
  tasks.forEach((task, row) => {
    if (canAnchorLink(task)) rows.set(task.id, { task, row });
  });
  const add = (
    side: 'in' | 'out',
    near: { task: Task; row: number },
    edge: BarEdge,
    far: Task,
    date: string,
    linkId: string,
  ) => {
    const key = `${side}:${edge}:${near.task.id}`;
    let group = byEnd.get(key);
    if (!group) {
      group = {
        key,
        near: near.task,
        row: near.row,
        side,
        edge,
        left: 0,
        width: 0,
        bundled: false,
        stubs: [],
      };
      byEnd.set(key, group);
    }
    group.stubs.push({
      linkId,
      near: near.task,
      far,
      date,
      label: `${nameOf(far)}, ${fmtUtcShort(date)}`,
    });
  };
  for (const link of links) {
    const src = rows.get(link.sourceId);
    const tgt = rows.get(link.targetId);
    if (!src || !tgt) continue;
    const edges = LINK_EDGES[link.type];
    const span =
      xAt(anchors(tgt.task, scales), edges.target) - xAt(anchors(src.task, scales), edges.source);
    if (!isStubSpan(span, viewportPx) || !drawn(link)) continue;
    linkIds.add(link.id);
    add('out', src, edges.source, tgt.task, dateAt(tgt.task, edges.target), link.id);
    add('in', tgt, edges.target, src.task, dateAt(src.task, edges.source), link.id);
  }
  const groups = [...byEnd.values()].sort(
    (a, b) =>
      a.row - b.row ||
      (a.edge === b.edge ? 0 : a.edge === 'start' ? -1 : 1) ||
      (a.side === b.side ? 0 : a.side === 'in' ? -1 : 1),
  );
  const atEdge = new Map<string, StubGroup[]>();
  for (const g of groups) {
    g.stubs.sort((a, b) => a.date.localeCompare(b.date));
    g.bundled = g.stubs.length > STUB_BUNDLE_MAX && !open.has(g.key);
    g.width =
      g.stubs.length === 1 ? STUB_LABELED_PX : g.bundled ? STUB_BUNDLE_PX : g.stubs.length * stubPx;
    const edgeKey = `${g.edge}:${g.near.id}`;
    atEdge.set(edgeKey, [...(atEdge.get(edgeKey) ?? []), g]);
  }
  // Links into and out of a bar can meet the same edge (an FS in and an SS out), so the
  // groups at one edge sit side by side.
  for (const row of atEdge.values()) {
    const { edge, near } = row[0];
    const roomOf = () => row.reduce((sum, g) => sum + g.width + STUB_GAP_PX, 0);
    const x = xAt(anchors(near, scales), edge);
    // A marked milestone has a hollow baseline diamond beside it: go past it, not over it.
    let ghost: { from: number; to: number } | null = null;
    const baseline = near.isMilestone ? baselineDates?.get(near.id) : undefined;
    if (baseline && baselineMarkDays(near, baseline, baselineMoves) !== null) {
      const at = milestoneX(baseline.start, near.milestoneAtDayEnd, scales);
      ghost = { from: at - MILESTONE_ANCHOR_PX, to: at + MILESTONE_ANCHOR_PX };
    }
    const overlaps = (left: number) =>
      ghost !== null && left < ghost.to && left + roomOf() - STUB_GAP_PX > ghost.from;
    // Near the chart's left end a labeled stub gives up its label rather than lie on the
    // bar, or on a diamond the group has to stay left of.
    for (const g of row) {
      if (edge !== 'start' || g.stubs.length !== 1) continue;
      const limit = ghost && overlaps(x - roomOf()) ? Math.min(x, ghost.from) : x;
      const short = roomOf() - limit;
      if (short > 0) g.width = Math.max(stubPx, g.width - short);
    }
    const room = roomOf();
    let left = edge === 'start' ? Math.max(0, x - room) : x + STUB_GAP_PX;
    if (ghost && overlaps(left)) {
      left = edge === 'start' ? Math.max(0, ghost.from - room) : ghost.to + STUB_GAP_PX;
    }
    for (const g of row) {
      g.left = left;
      left += g.width + STUB_GAP_PX;
    }
    if (edge === 'finish') leadByTask.set(near.id, room);
  }
  return { linkIds, groups, leadByTask };
}
