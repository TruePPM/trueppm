import type { Task, TaskLink } from '@/types';
import { dateToLeft, dateToRight, milestoneX, type GanttScaleData } from './engine';
import { canAnchorLink } from './engine/GanttRenderer';
import { isStubSpan, MILESTONE_ANCHOR_PX, STUB_BUNDLE_MAX } from './engine/ganttLayers';
import { fmtUtcShort } from '@/lib/formatUtcDate';

/** Width of one stub, and of a labeled one. Fixed, so the bar's name can start after it. */
export const STUB_PX = 24;
export const STUB_LABELED_PX = 160;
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

/** The stubs at one end of one bar. */
export interface StubGroup {
  key: string;
  near: Task;
  row: number;
  side: 'in' | 'out';
  /** Content-space x of the group's left edge. */
  left: number;
  width: number;
  /** More than {@link STUB_BUNDLE_MAX}: shown as one count until it is opened. */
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

const nameOf = (t: Task): string => (t.wbs ? `${t.wbs} ${t.name}` : t.name);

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
}: {
  tasks: readonly Task[];
  links: readonly TaskLink[];
  scales: GanttScaleData | null;
  viewportPx: number;
  drawn: (link: TaskLink) => boolean;
}): StubPlan {
  const linkIds = new Set<string>();
  const leadByTask = new Map<string, number>();
  const byEnd = new Map<string, StubGroup>();
  if (!scales || viewportPx <= 0) return { linkIds, groups: [], leadByTask };
  const rows = new Map<string, { task: Task; row: number }>();
  tasks.forEach((task, row) => {
    if (canAnchorLink(task)) rows.set(task.id, { task, row });
  });
  const add = (side: 'in' | 'out', near: { task: Task; row: number }, far: Task, id: string) => {
    const key = `${side}:${near.task.id}`;
    let group = byEnd.get(key);
    if (!group) {
      const at = anchors(near.task, scales);
      group = {
        key,
        near: near.task,
        row: near.row,
        side,
        left: side === 'out' ? at.right : at.left,
        width: 0,
        bundled: false,
        stubs: [],
      };
      byEnd.set(key, group);
    }
    const date = side === 'out' ? far.start : far.finish;
    group.stubs.push({
      linkId: id,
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
    const span = anchors(tgt.task, scales).left - anchors(src.task, scales).right;
    if (!isStubSpan(span, viewportPx) || !drawn(link)) continue;
    linkIds.add(link.id);
    add('out', src, tgt.task, link.id);
    add('in', tgt, src.task, link.id);
  }
  const groups = [...byEnd.values()].sort((a, b) => a.row - b.row || (a.side === 'in' ? -1 : 1));
  for (const g of groups) {
    g.stubs.sort((a, b) =>
      g.side === 'out'
        ? a.far.start.localeCompare(b.far.start)
        : a.far.finish.localeCompare(b.far.finish),
    );
    g.bundled = g.stubs.length > STUB_BUNDLE_MAX;
    g.width = g.stubs.length === 1 ? STUB_LABELED_PX : g.bundled ? 48 : g.stubs.length * STUB_PX;
    if (g.side === 'in') g.left = Math.max(0, g.left - g.width - STUB_GAP_PX);
    else {
      g.left += STUB_GAP_PX;
      leadByTask.set(g.near.id, g.width + STUB_GAP_PX);
    }
  }
  return { linkIds, groups, leadByTask };
}
