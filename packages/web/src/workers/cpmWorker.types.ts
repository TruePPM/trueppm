/**
 * Message types shared between the main thread and the CPM Web Worker.
 *
 * The worker performs an incremental CPM forward pass over the downstream
 * subgraph of a dragged task. All dates are ISO strings to avoid structured-
 * clone issues with Date objects across the worker boundary.
 *
 * Calendar fidelity (issues #1493, #4170): the gesture-start messages carry the
 * project's composed calendar (`ProjectDetail.scheduling_calendar` — weekday
 * mask plus exception ranges), so the worker steps through the same working
 * days and holidays the server schedules with. Absent, it falls back to the
 * server's default Mon–Fri week. This is still a live-preview estimate, not the
 * source of truth: the post-commit server CPM run reconciles the real dates.
 *
 * Progress fidelity (issue #2813): the progress fields below are what let the
 * engine apply ADR-0132's three floors. They are optional so a caller that
 * knows nothing about progress still gets the pre-#2813 (progress-blind)
 * behavior rather than a silently wrong one; `buildSubgraph` always sends them.
 */

import type { PreviewCalendar } from './workingCalendar';

export type { PreviewCalendar };

/** Minimal task shape for the in-browser CPM engine. */
export interface CpmTask {
  id: string;
  /**
   * ISO date string — the task's current (pre-drag) SPAN start: the date the
   * bar paints from, i.e. the web `Task.start` (`max(planned_start,
   * scheduled_start)`, ADR-0752).
   *
   * For a not-started task this is also its `early_start`. For an in-progress
   * one the two DIVERGE — `early_start` names the remaining-work window, which
   * the engine recovers internally from `earlyFinish` + `remainingDuration`
   * rather than being told (the web `Task` carries `early_start` as
   * `remainingStart`, which only the resize's duration count reads, #4896).
   */
  earlyStart: string;
  /**
   * ISO date string — the task's current (pre-drag) early finish. Identical to
   * `scheduled_finish` for every task (ADR-0752): remaining work ends when the
   * task ends, so the finish side has one meaning regardless of progress.
   */
  earlyFinish: string;
  /** ISO date string — the task's late finish (from last server CPM) */
  lateFinish: string;
  /** FULL working-day duration (`Task.duration`), not the remaining portion. */
  durationDays: number;
  isMilestone: boolean;
  /**
   * The server's reading of which edge of its day a milestone sits on (#4079,
   * web `Task.milestoneAtDayEnd`). When present the engine reads the milestone's
   * instant from it; absent, it falls back to "follows work iff it has a
   * predecessor in the subgraph", which is wrong for a milestone an SNET holds.
   */
  milestoneAtDayEnd?: boolean;
  name: string;
  /**
   * ADR-0136: the server takes every completed task out of network logic
   * (`_pinned_placement`, #4343), so no predecessor moves it in the preview
   * either; with recorded actuals it does not move even when dragged. Its
   * finish still constrains successors.
   */
  isComplete?: boolean;
  /**
   * ISO date string — recorded `actual_start`. Floors an in-progress task's
   * early start (`engine/forward.py::_forward_pass`): work already underway is never smoothed
   * back to an earlier network slot. Also anchors a pinned task's span.
   */
  actualStart?: string | null;
  /** ISO date string — recorded `actual_finish`. Anchors a pinned task's finish. */
  actualFinish?: string | null;
  /**
   * Working days of REMAINING work (server-computed `remaining_duration`,
   * ADR-0132 §3). In-progress work is laid forward at THIS, not at
   * `durationDays` — a 10-day task at 80% contributes 2 days to its successors,
   * not 10. Equal to `durationDays` on a not-started task, so using it is a
   * no-op there. Falls back to `durationDays` when absent.
   */
  remainingDuration?: number | null;
  /**
   * ISO date string — the PM-committed `planned_start` (SNET). An additional
   * early-start LOWER bound the server applies to every task
   * (`engine/forward.py::_forward_pass`), snapped to the next working day.
   *
   * Carrying it became load-bearing with issue #3535. While the pass only ever
   * pushed tasks forward, a task's current start already satisfied its own SNET
   * and the constraint was redundant — `cpmEngine.ts`'s header said exactly
   * that, and said it "would matter if this pass ever learned to pull tasks
   * earlier". It has: without this field a pull-in would slide a task straight
   * through a date its PM pinned.
   *
   * Optional for the same reason the progress fields are: a caller that knows
   * nothing about SNET gets the no-constraint behavior rather than a silently
   * wrong one. `buildSubgraph` always sends it.
   */
  plannedStart?: string | null;
  /**
   * ISO date string — the start-no-earlier-than date the server schedules the task
   * with (`effective_start_floor`, #5460): `plannedStart`, else its sprint's start
   * (ADR-0168). Floors the early start only. The bar never paints from it, because
   * the committed bar paints from the stored `planned_start`, which a sprint floor
   * does not set. Absent, `plannedStart` is the floor.
   */
  startFloor?: string | null;
  /**
   * True for a fixed input in ANOTHER project (#5462), of which only the two early
   * dates are known: `earlyStart` is then the server's `early_start` (the remaining
   * work), not the span start.
   */
  external?: boolean;
  /**
   * True for a predecessor from OUTSIDE the dragged cone (#5193): it constrains
   * cone members but is not itself previewed, so its result is not reported.
   */
  fixedInput?: boolean;
}

/** Dependency edge in the subgraph. */
export interface CpmEdge {
  sourceId: string;
  targetId: string;
  /** FS | SS | FF | SF */
  type: 'FS' | 'SS' | 'FF' | 'SF';
  /**
   * Lag in calendar days (positive = delay, negative = lead) — mirrors
   * `Dependency.lag` on the server (issue #1493). Applied as a raw calendar-day
   * offset and then snapped forward/backward to the nearest working day, same
   * as the server engine's `_advance_calendar_days`/`_retreat_calendar_days`.
   */
  lag: number;
}

/**
 * Sent once at drag start (issue #1524). The dragged task's subgraph (the downstream cone plus
 * its out-of-cone predecessors as fixed inputs) is topologically invariant for the whole drag — a drag moves a bar's date, not
 * the dependency network — so the worker keeps it resident and every subsequent
 * DRAG_MOVE reuses it. This avoids rebuilding the O(N+E) subgraph and re-cloning
 * it across the worker boundary on every animation frame (the pre-#1524 cost).
 */
export interface DragStartMessage {
  type: 'DRAG_START';
  draggedTaskId: string;
  /** The downstream cone of draggedTaskId (inclusive) plus its out-of-cone predecessors as fixed inputs. */
  subgraph: {
    tasks: CpmTask[];
    edges: CpmEdge[];
  };
  /**
   * The project's data date (`Project.status_date`), or null to resolve it to
   * today the way the server's `resolve_cpm_status_date()` does. Floors the
   * DRAGGED task only — see the note in `cpmEngine.ts`.
   */
  statusDate?: string | null;
  /**
   * The project's composed calendar (`ProjectDetail.scheduling_calendar`,
   * #4170), resident for the whole gesture like the subgraph. Null/absent
   * steps on the server's default Mon–Fri week.
   */
  calendar?: PreviewCalendar | null;
  /**
   * The project's `start_date`. Gates the completed-no-actuals data-date cap
   * (#4539, #5045) the way the server's `_data_date_floor` does (#5184), and
   * tells a milestone held by the project-start floor, which links from its own
   * instant (#4225), apart from one held by its own `planned_start` or the data
   * date; null/absent skips the cap and reads every such floor as the
   * milestone's own.
   */
  projectStart?: string | null;
}

/**
 * Sent on each drag frame after DRAG_START. Carries only the changed start —
 * the worker recomputes the forward pass over the resident subgraph. If no
 * DRAG_START preceded it (e.g. a race on remount) the worker drops it silently.
 */
export interface DragMoveMessage {
  type: 'DRAG_MOVE';
  /** Monotonically increasing sequence number — stale results are discarded. */
  seq: number;
  /** The new start date the user is dragging to, ISO string. */
  newStartIso: string;
}

/** Sent at drag end (commit or cancel) so the worker releases the subgraph. */
export interface DragEndMessage {
  type: 'DRAG_END';
}

/**
 * Stateless one-shot recompute — carries its own subgraph and computes without
 * touching any resident drag state. Used by the keyboard reschedule path
 * (issue #34), which fires once per keypress (human-paced, not a 60fps drag), so
 * rebuilding and shipping the subgraph per nudge is cheap and keeps that flow
 * independent of the resident-subgraph drag protocol.
 */
export interface RecalcMessage {
  type: 'RECALC';
  /** Monotonically increasing sequence number — stale results are discarded. */
  seq: number;
  draggedTaskId: string;
  /** The new start date, ISO string. */
  newStartIso: string;
  /** The downstream cone of draggedTaskId (inclusive) plus its out-of-cone predecessors as fixed inputs. */
  subgraph: {
    tasks: CpmTask[];
    edges: CpmEdge[];
  };
  /** See {@link DragStartMessage.statusDate}. */
  statusDate?: string | null;
  /** See {@link DragStartMessage.calendar}. */
  calendar?: PreviewCalendar | null;
  /** See {@link DragStartMessage.projectStart}. */
  projectStart?: string | null;
}

/**
 * Sent once at resize start (issue #4237), paralleling `DragStartMessage` for
 * the right-edge resize gesture. The resized task's subgraph (downstream cone plus out-of-cone
 * predecessors as fixed inputs) is
 * topologically invariant for the whole resize — a resize changes a bar's
 * DURATION, not the dependency network — so the worker keeps it resident and
 * every subsequent RESIZE_MOVE reuses it, same as a drag.
 *
 * Carries `statusDate` since #5463: the data date floors every task the
 * resize's pass MOVES (a shortened predecessor with a lead can otherwise pull a
 * successor before it), and the resized task itself when an FF or SF link
 * re-solves its start (#5459).
 */
export interface ResizeStartMessage {
  type: 'RESIZE_START';
  resizedTaskId: string;
  /** The downstream cone of resizedTaskId (inclusive) plus its out-of-cone predecessors as fixed inputs. */
  subgraph: {
    tasks: CpmTask[];
    edges: CpmEdge[];
  };
  /** See {@link DragStartMessage.calendar}. */
  calendar?: PreviewCalendar | null;
  /** See {@link DragStartMessage.statusDate}. */
  statusDate?: string | null;
  /**
   * The project's `start_date` (#4225): a milestone whose `planned_start` or
   * data date sits at or before the project start's first working day is held by
   * the project-start floor, and links from its own instant rather than from the
   * close of the last working day before it. Null/absent reads every such floor
   * as the milestone's own.
   */
  projectStart?: string | null;
}

/**
 * Sent on each resize frame after RESIZE_START. Carries only the changed
 * working-day duration — the resized task's start never moves, so there is
 * no date to send, unlike `DragMoveMessage`.
 */
export interface ResizeMoveMessage {
  type: 'RESIZE_MOVE';
  /** Monotonically increasing sequence number — stale results are discarded. */
  seq: number;
  /** The resized task's new FULL working-day duration. */
  newDurationDays: number;
}

/** Sent at resize end (commit or cancel) so the worker releases the subgraph. */
export interface ResizeEndMessage {
  type: 'RESIZE_END';
}

/** Discriminated union of every message the worker accepts. */
export type WorkerRequest =
  | DragStartMessage
  | DragMoveMessage
  | DragEndMessage
  | RecalcMessage
  | ResizeStartMessage
  | ResizeMoveMessage
  | ResizeEndMessage;

/** Per-task result posted back from the worker. */
export interface PreviewTaskResult {
  taskId: string;
  /**
   * ISO date string — the previewed SPAN start (what the bar paints), matching
   * the `earlyStart` the engine was given rather than the remaining-work window
   * (ADR-0752, issue #2813). For an in-progress task with a recorded
   * `actual_start` this does not move at all: the span began when work began,
   * and only the finish side responds to the drag.
   */
  earlyStart: string;
  earlyFinish: string;
  /** True when new earlyFinish > lateFinish (task flipped onto critical path). */
  isCritical: boolean;
  /** Signed calendar-day delta vs baseline earlyFinish. */
  deltaDays: number;
  /** A live milestone the preview places at the END of its day (#4079). */
  milestoneAtDayEnd?: boolean;
}

/** The most-impacted milestone in the subgraph. */
export interface PreviewMilestone {
  taskId: string;
  name: string;
  baselineFinish: string;
  newFinish: string;
  deltaDays: number;
  /**
   * The milestone sits at the END of its day (#4079). Carried here because the
   * worker caps `results` at the preview limit, so the worst milestone may not be
   * in the list the tooltip could otherwise search (#2189).
   */
  milestoneAtDayEnd: boolean;
}

/** Message posted from worker to main thread after recalculation. */
export interface ResultMessage {
  type: 'RESULT';
  /** Echoed sequence number so stale results can be discarded. */
  seq: number;
  /** The dragged OR resized task id (issue #4237) — whichever gesture is live. */
  draggedTaskId: string;
  results: PreviewTaskResult[];
  worstMilestone: PreviewMilestone | null;
  /** Number of affected tasks beyond the first 10 (for "+N more" label). */
  overflowCount: number;
  /**
   * Downstream tasks (the gesture's own task excluded) whose finish moved, counted
   * BEFORE the 10-result cap — `results` is capped, so counting it would undercount
   * (#4314). Optional so older fixtures that build a RESULT by hand stay valid.
   */
  movedCount?: number;
  /** Latest `earlyFinish` across the whole uncapped subgraph, ISO. */
  maxFinish?: string | null;
  /**
   * The gesture's own task's previewed span start, read off the uncapped results:
   * the preview's held start, floored by its predecessors, the data date, its
   * `actual_start`, the completed-task cap and the project start, so a drop
   * earlier than the network allows reports the held start, not the drop (#5194).
   * For an in-progress task this span start is not where the server lays the
   * task (#4896), so it is a preview value, not the server's answer.
   */
  draggedStart?: string | null;
  /** For a dragged milestone, whether that held instant sits at the end of its day. */
  draggedAtDayEnd?: boolean;
  /**
   * The drop this result answers — the `newStartIso` of the DRAG_MOVE / RECALC it
   * was computed for; null for a resize. RESULTs arrive asynchronously, so the
   * last one to arrive need not be the one for the final drop: a consumer reading
   * `draggedStart` must check that this matches the drop it is acting on (#5194).
   */
  forStartIso?: string | null;
  /**
   * True when `draggedStart` is held by a task in another project: the same pass
   * without those anchors places the task earlier. Computed for a DRAG_MOVE and a RECALC.
   */
  heldByOtherProject?: boolean;
}
