/**
 * Web Worker entry point for incremental CPM forward pass.
 *
 * Protocol (issue #1524): the main thread sends DRAG_START once with the dragged
 * task's downstream subgraph, then a DRAG_MOVE per animation frame carrying only
 * the changed start date, and finally DRAG_END. The subgraph is topologically
 * invariant for the whole drag (a drag moves a bar's date, not the network), so
 * the worker keeps it resident between DRAG_START and DRAG_END and each move
 * reruns the pass over the cached graph instead of re-parsing a fresh payload.
 *
 * RESULT messages carry the same monotonically-increasing `seq` the DRAG_MOVE
 * did — the main thread discards any result whose seq is lower than the last one
 * it sent, so out-of-order frames never regress the preview.
 *
 * Resize (issue #4237) mirrors the drag protocol one-for-one: RESIZE_START /
 * RESIZE_MOVE / RESIZE_END in place of DRAG_START / DRAG_MOVE / DRAG_END. The
 * only difference is what moves — a resize holds the task's start fixed and
 * changes its working-day duration instead of its start date — so the two
 * protocols share one resident subgraph slot (only one gesture is ever live
 * at a time) and one RESULT shape.
 *
 * The worker is instantiated once per ScheduleView mount (via useDragCpm).
 */

import {
  prepareCpmForwardPass,
  runCpmForwardPass,
  runCpmForwardPassPrepared,
  runCpmResizeForwardPassPrepared,
  type PreparedForwardPass,
} from './cpmEngine';
import type {
  CpmEdge,
  CpmTask,
  PreviewCalendar,
  PreviewMilestone,
  PreviewTaskResult,
  ResultMessage,
  WorkerRequest,
} from './cpmWorker.types';

// Resident subgraph for the active drag OR resize (issue #4237 — the two
// gestures share one resident slot because only one can be live at a time:
// a single pointer drives either a bar body or a resize handle, never both).
// Set on DRAG_START/RESIZE_START, reused by every *_MOVE, cleared on
// DRAG_END/RESIZE_END. Null between gestures.
let residentTargetTaskId: string | null = null;
// Which gesture the resident subgraph belongs to — a MOVE message for the
// other gesture is dropped rather than misapplied (e.g. a stray RESIZE_MOVE
// racing in after DRAG_END cleared the slot but before a fresh RESIZE_START
// landed would otherwise read as a resize of the dragged task).
let residentMode: 'drag' | 'resize' | null = null;
// The project's data date for the active gesture (issue #2813). Resident for
// the same reason the subgraph is: it cannot change mid-gesture. A resize carries
// it too since #5463: it floors every task the pass moves.
let residentStatusDate: string | null = null;
// The project's composed calendar for the active gesture (#4170) — resident for
// the same reason: a drag does not change which days are working.
let residentCalendar: PreviewCalendar | null = null;
let residentProjectStart: string | null = null;
// The invariant prologue (state template, predecessor map, topological order),
// built once at *_START so each *_MOVE only relaxes (#2857). RECALC is
// stateless and never touches it.
let residentPrepared: PreparedForwardPass | null = null;
// The same network without the predecessors in other projects, when one of them holds
// the dragged task itself; null otherwise, so an ordinary drag runs one pass a move.
let residentOwnNetwork: PreparedForwardPass | null = null;

/** `subgraph` without other projects' tasks, if one is a predecessor of `taskId`. */
function ownNetwork(
  { tasks, edges }: { tasks: CpmTask[]; edges: CpmEdge[] },
  taskId: string,
): { tasks: CpmTask[]; edges: CpmEdge[] } | null {
  const external = new Set(tasks.filter((t) => t.external).map((t) => t.id));
  if (!edges.some((e) => e.targetId === taskId && external.has(e.sourceId))) return null;
  return {
    tasks: tasks.filter((t) => !external.has(t.id)),
    edges: edges.filter((e) => !external.has(e.sourceId)),
  };
}

/** Whether `held` sits later than `free`; within a day, a milestone's end is later. */
function isLater(held: PreviewTaskResult, free: PreviewTaskResult): boolean {
  if (held.earlyStart !== free.earlyStart) return held.earlyStart > free.earlyStart;
  return Boolean(held.milestoneAtDayEnd) && !free.milestoneAtDayEnd;
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  switch (msg.type) {
    case 'DRAG_START':
      residentTargetTaskId = msg.draggedTaskId;
      residentStatusDate = msg.statusDate ?? null;
      residentCalendar = msg.calendar ?? null;
      residentProjectStart = msg.projectStart ?? null;
      residentPrepared = prepareCpmForwardPass(
        msg.subgraph.tasks,
        msg.subgraph.edges,
        residentCalendar,
        residentStatusDate,
        residentProjectStart,
      );
      {
        const own = ownNetwork(msg.subgraph, msg.draggedTaskId);
        residentOwnNetwork =
          own &&
          prepareCpmForwardPass(
            own.tasks,
            own.edges,
            residentCalendar,
            residentStatusDate,
            residentProjectStart,
          );
      }
      residentMode = 'drag';
      return;

    case 'RESIZE_START':
      residentTargetTaskId = msg.resizedTaskId;
      residentStatusDate = msg.statusDate ?? null;
      residentCalendar = msg.calendar ?? null;
      residentProjectStart = msg.projectStart ?? null;
      residentPrepared = prepareCpmForwardPass(
        msg.subgraph.tasks,
        msg.subgraph.edges,
        residentCalendar,
        residentStatusDate,
        residentProjectStart,
      );
      residentOwnNetwork = null;
      residentMode = 'resize';
      return;

    case 'DRAG_END':
    case 'RESIZE_END':
      residentTargetTaskId = null;
      residentStatusDate = null;
      residentCalendar = null;
      residentProjectStart = null;
      residentPrepared = null;
      residentOwnNetwork = null;
      residentMode = null;
      return;

    case 'DRAG_MOVE': {
      // Drop a move with no resident subgraph, or one belonging to the other
      // gesture (e.g. a DRAG_MOVE that raced ahead of DRAG_START across a
      // remount), rather than recomputing over stale or mismatched state.
      if (!residentPrepared || !residentTargetTaskId || residentMode !== 'drag') {
        return;
      }

      {
        const target = residentTargetTaskId;
        const pass = (network: PreparedForwardPass) =>
          runCpmForwardPassPrepared(
            network,
            target,
            msg.newStartIso,
            residentStatusDate,
            residentCalendar,
            residentProjectStart,
          );
        const { results, worstMilestone } = pass(residentPrepared);
        const placed = (list: PreviewTaskResult[]) => list.find((r) => r.taskId === target);
        const held = placed(results);
        const free = residentOwnNetwork ? placed(pass(residentOwnNetwork).results) : undefined;
        emitResult(
          target,
          results,
          worstMilestone,
          msg.seq,
          msg.newStartIso,
          held !== undefined && free !== undefined && isLater(held, free),
        );
      }
      return;
    }

    case 'RESIZE_MOVE': {
      if (!residentPrepared || !residentTargetTaskId || residentMode !== 'resize') {
        return;
      }

      {
        const { results, worstMilestone } = runCpmResizeForwardPassPrepared(
          residentPrepared,
          residentTargetTaskId,
          msg.newDurationDays,
          residentCalendar,
          residentStatusDate,
        );
        emitResult(residentTargetTaskId, results, worstMilestone, msg.seq);
      }
      return;
    }

    case 'RECALC':
      // Stateless one-shot (keyboard reschedule, issue #34): compute from the
      // message's own subgraph without touching resident drag state.
      postResult(
        msg.subgraph.tasks,
        msg.subgraph.edges,
        msg.draggedTaskId,
        msg.newStartIso,
        msg.seq,
        msg.statusDate ?? null,
        msg.calendar ?? null,
        msg.projectStart ?? null,
      );
      return;
  }
};

/** Cap the preview, shape the RESULT, and post it back — shared by both gestures. */
function emitResult(
  taskId: string,
  results: PreviewTaskResult[],
  worstMilestone: PreviewMilestone | null,
  seq: number,
  forStartIso: string | null = null,
  heldByOtherProject = false,
): void {
  // Cap at 10 visible preview bars; report overflow count for the "+N more" label.
  const PREVIEW_CAP = 10;
  const overflowCount = Math.max(0, results.length - PREVIEW_CAP);
  const cappedResults = results.slice(0, PREVIEW_CAP);
  // Summarize BEFORE the cap: the cascade line the commit popover shows must
  // count every task that moves, not just the ten the overlay paints (#4314).
  let movedCount = 0;
  let maxFinish: string | null = null;
  let draggedStart: string | null = null;
  let draggedAtDayEnd = false;
  for (const r of results) {
    if (r.taskId === taskId) {
      draggedStart = r.earlyStart;
      draggedAtDayEnd = r.milestoneAtDayEnd ?? false;
    }
    if (r.taskId !== taskId && r.deltaDays !== 0) movedCount += 1;
    if (maxFinish === null || r.earlyFinish > maxFinish) maxFinish = r.earlyFinish;
  }

  const response: ResultMessage = {
    type: 'RESULT',
    seq,
    draggedTaskId: taskId,
    results: cappedResults,
    worstMilestone,
    overflowCount,
    movedCount,
    maxFinish,
    draggedStart,
    draggedAtDayEnd,
    forStartIso,
    heldByOtherProject,
  };

  self.postMessage(response);
}

/** Run the drag forward pass and post the RESULT back. */
function postResult(
  tasks: CpmTask[],
  edges: CpmEdge[],
  draggedTaskId: string,
  newStartIso: string,
  seq: number,
  statusDate: string | null,
  calendar: PreviewCalendar | null,
  projectStart: string | null,
): void {
  const pass = (network: { tasks: CpmTask[]; edges: CpmEdge[] }) =>
    runCpmForwardPass(
      network.tasks,
      network.edges,
      draggedTaskId,
      newStartIso,
      statusDate,
      calendar,
      projectStart,
    );
  const { results, worstMilestone } = pass({ tasks, edges });
  const own = ownNetwork({ tasks, edges }, draggedTaskId);
  const held = results.find((r) => r.taskId === draggedTaskId);
  const free = own ? pass(own).results.find((r) => r.taskId === draggedTaskId) : undefined;
  emitResult(
    draggedTaskId,
    results,
    worstMilestone,
    seq,
    newStartIso,
    held !== undefined && free !== undefined && isLater(held, free),
  );
}
