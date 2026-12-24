/**
 * Incremental CPM forward pass for the in-browser drag preview.
 *
 * Processes only the downstream subgraph of the dragged task — the server
 * owns the full-network CPM; this engine produces a fast local preview.
 *
 * Supports all four dependency types: FS, SS, FF, SF.
 *
 * Progress semantics (ADR-0132, issue #2813). The engine applies the same three
 * floors the two server engines do (`engine/forward.py::_forward_pass` /
 * `wasm-scheduler/src/forward.rs`), because a preview that ignores them shows
 * dates the server contradicts on commit — bars visibly snap back once the CPM
 * run lands, which reads as data corruption rather than as reconciliation:
 *
 *  1. **Completed work is out of the network.** No predecessor moves a
 *     complete task (ADR-0136, #4343); its finish still constrains its
 *     successors. One that also carries a recorded actual (`actual_start` or
 *     `actual_finish`) is pinned outright — it never moves, not even when it IS
 *     the drag target. One complete by `percent_complete` alone sits at the
 *     later of the project start and its `planned_start`, so a drop (which
 *     lands as `planned_start`) still moves it — capped at the data date
 *     (#4539, mirrored here by #5045), which needs the caller's `projectStart`.
 *  2. **In-progress work contributes only what is left.** The forward pass lays
 *     `remainingDuration` — not the full duration — ahead of the successors,
 *     and floors the task's early start at its recorded `actual_start`.
 *  3. **The dragged task is floored at the data date.** A drop in the past
 *     resolves to `max(status_date, drop)` the way the server's armed data-date
 *     floor does. `statusDate` is the ALREADY-RESOLVED date — the caller does
 *     the `?? today` half of `resolve_cpm_status_date()` — so this stays a pure
 *     function of its inputs; omit it and no data-date floor is applied.
 *     A data date on or before the project start floors nothing on the server
 *     (`_data_date_floor`); the project start does instead. The preview keeps
 *     the data date under the drop there, as a bound never above the server's,
 *     except on an SF-linked target, which the server floors at neither.
 *
 * Floor 3 also applies to every task the pass MOVES (#5463), and only to those,
 * by the server's rule: a data date on or before the project start floors none.
 * Since #3535 the pass pulls tasks back as well as pushing them out, so a pull-in
 * or a lead can derive a start before the data date, which the server never
 * allows. A task the pass leaves where the last server CPM run put it is not
 * floored: re-deriving the floor for it would attribute a stale schedule's
 * one-time catch-up shift (ADR-0752 §7) to the user's gesture and headline a
 * milestone slip they did not cause. A resize carries the data date too, for the
 * tasks it moves.
 *
 * The engine reasons in two vocabularies, and the distinction is load-bearing:
 * the **early window** (`early_start`/`early_finish`) is what the network
 * schedules with, while the **span** (`scheduled_start`..`early_finish`) is what
 * the bar paints (ADR-0752). They coincide for not-started and completed work
 * and diverge for in-progress work, so `PreviewTaskResult.earlyStart` carries
 * the span — mirroring `_compute_scheduled_start` — while the relaxation runs
 * on the early window.
 *
 * Calendar fidelity (issues #1493, #4170): dates step on the project's
 * COMPOSED calendar — the `working_days` mask and merged `CalendarException`
 * ranges the server schedules with (`compose_project_calendar`), shipped as
 * `ProjectDetail.scheduling_calendar` and turned into a predicate by
 * `workingCalendar.ts`. Omit it and the engine falls back to the server's
 * default Mon–Fri week. One calendar applies to every task in the pass, which
 * is exact for the project Schedule: every task in its subgraph belongs to the
 * project, and both the single-project and the program-scoped (ADR-0120 D3)
 * server passes schedule a task on its own project's calendar, with lag
 * counted on the successor's — the same calendar again. A future caller that
 * previews a subgraph spanning several projects would need a per-task map;
 * none exists today (see ADR-0784's 2026-11 amendment).
 *
 * Relaxation is BIDIRECTIONAL (issue #3535). The pass places every task AT the
 * date its constraint set implies — later than where it sits when the drag
 * pushes work out, earlier when the drag pulls it in. It used to move a
 * successor only later, which made the ordinary "we finished early, pull it in"
 * gesture show nothing at all downstream: a sole-predecessor successor with zero
 * slack stayed frozen at a position the server was about to vacate. Both #3535
 * mechanisms failed in that same direction — the preview never showed MORE
 * movement than the server would produce, only less — so the user committed
 * believing nothing else moved.
 *
 * Pulling earlier is what makes `planned_start` (SNET) load-bearing here, and
 * `CpmTask.plannedStart` now carries it: while the pass only pushed forward, a
 * task's current start already satisfied its own SNET and the constraint was
 * redundant. Two floors are deliberately NOT re-derived for non-dragged tasks —
 * see the note on floor 3 above for the data date, and the gap list below for
 * the project start.
 *
 * Zero-duration milestones are INSTANTS (#4079), exactly as in both server
 * engines: a milestone after work sits on that work's finish day, links out of
 * it measure from the instant (FS/SS, and an FF or SF with a positive lag,
 * #4273, #4333) or the last working day before it (an FF or SF with no lag or a
 * lead, so a finish is monotone in its lag), links into it propose a raw
 * instant with FF read as FS (#4272), and inserting one into an FS link moves
 * nothing. A milestone this
 * pass does not re-place reads its instant from the server's
 * `milestone_at_day_end` (`CpmTask.milestoneAtDayEnd`); only when that is absent
 * does it fall back to reading the end of its day when it has a predecessor and
 * the start of its day when it has none. Each result reports which edge of its
 * day a milestone ended on, so the preview draws it where the commit will.
 *
 * A milestone held at the start of a day by a floor (its `planned_start`, a
 * recorded start, or the data date) LINKS from the earliest midnight that is the
 * same working-time point: the close of the last working day before it, so a
 * calendar-day lag out of a Monday-held milestone counts from Saturday 00:00
 * (#5461, the server's `_earliest_equivalent_midnight` / `_equivalent_link`,
 * #4883, #5094). A milestone this pass re-places derives that link instant by the
 * engine's rule. One it does not re-place (a fixed predecessor from outside the
 * cone) is sent only the day it is shown on, and its own predecessors are not in
 * the subgraph, so the midnight it links from is READ, not derived: first by rule
 * of thumb (its own floors, else the shown midnight), then settled against the
 * dates the server stored for its successors (`settleHeldLinks`). Where those
 * dates cannot tell two midnights of the same non-working run apart, the rule of
 * thumb stands and can be off by up to that run, in either direction. A milestone held
 * by the project start links from its own instant (#4225): a `planned_start` or
 * data date at or before the project start's first working day is that floor,
 * not one of its own, so it does not move the link. Every pass honors that when
 * the caller sends `projectStart` (drag, resize and keyboard alike); without it
 * every such floor is read as the milestone's own. The project-start floor itself
 * still never places anything but the drag target (see the omitted list below).
 *
 * Every floor and input the preview omits on purpose. Each is an early-start
 * LOWER bound or a predecessor, so omitting it can only let the preview show a
 * date EARLIER than the server's; all are reconciled by the server on commit.
 * That direction holds for these omissions only. Two approximate readings can
 * show a date LATER than the server's: the link midnight of a fixed milestone
 * (above), by a day or two, and a predecessor in another project (below), by at
 * most the pull-in it withholds.
 *  - the project-start floor, which the pull-to-commit prompt (#868/#884)
 *    covers at commit time instead. A drag that pulls work before the project
 *    start now carries its successors back with it, so the preview can show a
 *    pre-project-start date the commit prompt then negotiates — the same
 *    disclosure the drag target itself has always had.
 *  - the data date on a task the pass does not move (floor 3 above).
 *
 * The sprint-start floor (ADR-0168) is NOT omitted: the API serves each task's
 * effective start floor and `CpmTask.startFloor` carries it (#5460). It floors the
 * early start, never the painted span.
 *
 * A predecessor in ANOTHER project of a linked program (ADR-0120 D3) is a fixed
 * anchor at its stored dates (`CpmTask.external`, #5462), because the client is
 * sent only its two early dates. When the edited project is itself a draft, the
 * server applies no incoming cross-project link, so the hooks are given no anchors.
 * Three limits can only overstate the hold:
 *  - a path that leaves this project and comes back is not followed, so a task
 *    behind one stays where that anchor's stored dates hold it;
 *  - an SS or SF link out of started work measures from its remaining-work start,
 *    not the recorded start the server uses, which the API does not disclose;
 *  - the anchor still holds when its project is a draft, which the server leaves
 *    out of the program pass.
 * So an external bound is capped at the dates the server stored for the successor:
 * it can keep a task where it is, never push it later. A fourth can understate it
 * by the length of a break: a date recorded on a day off is read as it is, because
 * the other project's calendar, which says that it was one, is not sent.
 */

import type { CpmEdge, CpmTask, PreviewMilestone, PreviewTaskResult } from './cpmWorker.types';
import {
  buildWorkingDayPredicate,
  monFriWorkingDay,
  type PreviewCalendar,
  type WorkingDayPredicate,
} from './workingCalendar';

/**
 * Internal mutable task state during the forward pass.
 * earlyStart/earlyFinish are calendar-day offsets from the epoch
 * (milliseconds) for arithmetic; converted back to ISO strings at the end.
 */
interface TaskState {
  id: string;
  /**
   * The REMAINING-WORK window start (the server's `early_start`). For an
   * in-progress task this is later than {@link spanStartMs}; for everything
   * else the two are the same date.
   */
  earlyStartMs: number;
  earlyFinishMs: number;
  /**
   * The SPAN start — where the bar's left edge paints (ADR-0752's
   * `scheduled_start`, raised by any `planned_start`). This is what the preview
   * reports, never `earlyStartMs`.
   */
  spanStartMs: number;
  /** lateFinish from the last server CPM, in ms — for critical-path detection. */
  lateFinishMs: number;
  /**
   * FULL working-day duration (mirrors `Task.duration` server-side, which is
   * "duration in working days", not calendar days). Recomputing earlyFinish
   * from this on every shift — rather than reusing a fixed calendar-ms span —
   * is what makes the preview calendar-aware (issue #1493): a task's finish
   * date must re-skip weekends whenever its start moves into a new window.
   */
  durationDays: number;
  /**
   * Working-day duration of the work that is LEFT (ADR-0132 §3). Equals
   * {@link durationDays} on a not-started task and on a pinned one (a completed
   * task keeps its full shape, ADR-0136); smaller on in-progress work, which is
   * what the forward pass lays ahead of the successors.
   */
  effectiveDurationDays: number;
  /**
   * True for every completed task: the server pins all of them out of network
   * logic (`_pinned_placement`, #4343), so no predecessor relaxes one. Its
   * dates still feed its successors' constraints.
   */
  isComplete: boolean;
  /**
   * True when recorded actuals set this task's dates. Such a task also never
   * accepts a drag: the server reads its actuals before `planned_start`.
   */
  isPinned: boolean;
  /** Recorded `actual_start` in ms, or null — the in-progress ES floor. */
  actualStartMs: number | null;
  /** Recorded `actual_finish` in ms, or null. Read only by a resize of done work. */
  actualFinishMs: number | null;
  /**
   * The start-no-earlier-than floor in ms, already snapped to a working day, or
   * null: `planned_start`, else the sprint start the server floors a sprint task
   * at (`CpmTask.startFloor`, #5460). An ES lower bound only; the span floor is
   * {@link plannedStartRawMs}, which a sprint floor never sets.
   */
  plannedStartMs: number | null;
  /**
   * `planned_start` as stored, NOT snapped (#5463). The span floor: after a
   * commit the web paints `max(planned_start, scheduled_start)` from the raw
   * date (`deriveBarGeometry`), so an in-progress bar whose SNET sits on a
   * Saturday paints from that Saturday. The early-start floor stays
   * {@link plannedStartMs}, the snapped one, as the server's is.
   */
  plannedStartRawMs: number | null;
  isMilestone: boolean;
  /**
   * For a live zero-duration task, the midnight its instant sits on (#4079) —
   * where it is SHOWN — else null. See the file header.
   */
  instantMs: number | null;
  /** Whether that instant is shown at the start of its own day (else the end of the day before). */
  startDisplay: boolean;
  /**
   * The midnight a floor-held milestone's links measure from, when it is
   * earlier than {@link instantMs} (#5461, the server's `_equivalent_link`);
   * null when the milestone links from where it is shown. Always read as the
   * start of a day.
   */
  linkInstantMs: number | null;
  /** The server's `milestone_at_day_end` for this task, when the caller sent it (#4079). */
  atDayEndHint: boolean | undefined;
  name: string;
  /** Original earlyFinish before this recalc (baseline for deltaDays). */
  baselineFinishMs: number;
  /** A predecessor from outside the dragged cone (#5193): constrains, is not reported. */
  fixedInput: boolean;
  /** A fixed input in another project (#5462), read from its two early dates alone. */
  external: boolean;
  /** Where the last server run put the task: the cap on an external bound (#5462). */
  storedStartMs: number;
  storedInstantMs: number | null;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function toMs(iso: string): number {
  return new Date(iso).getTime();
}

function toIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Calendar-aware date stepping (the project's composed calendar — see header)
// ---------------------------------------------------------------------------

/**
 * The predicate every stepping helper below reads. Set for the duration of one
 * pass by {@link runForwardPassCore} and restored afterwards, rather than
 * threaded through every helper: the pass is synchronous and single-threaded
 * (it runs inside the worker), so nothing can observe it mid-pass, and the
 * helpers keep their one-to-one shape with the server's `_finish_from_start` /
 * `_advance_calendar_days` family.
 */
let activeWorkingDay: WorkingDayPredicate = monFriWorkingDay;

function isWorkingDay(ms: number): boolean {
  return activeWorkingDay(ms);
}

/**
 * The most days one walk to a working day may take (#5464). Ten years covers any
 * real calendar's longest non-working run many times over; past it the walk
 * gives up and returns where it started, rather than spinning forever.
 */
const MAX_DAY_WALK = 3660;

/**
 * Walk from `ms` in steps of `step` until a working day. A non-finite `ms` (a
 * task with no dates: `toMs('')` is NaN) is returned unchanged (#5464): NaN plus
 * a day is still NaN, and the weekday of NaN resolves to Monday, so on a
 * calendar whose Monday is off the walk never ended and the worker hung for the
 * rest of the session. The iteration bound covers a calendar with no working day
 * at all, which would spin the same way.
 */
function walkToWorkingDay(ms: number, step: number): number {
  if (!Number.isFinite(ms)) return ms;
  let cur = ms;
  for (let i = 0; i < MAX_DAY_WALK; i += 1) {
    if (isWorkingDay(cur)) return cur;
    cur += step;
  }
  return ms;
}

/** Return `ms` if it falls on a working day, otherwise the next working day. */
function nextWorkingDay(ms: number): number {
  return walkToWorkingDay(ms, MS_PER_DAY);
}

/** Return `ms` if it falls on a working day, otherwise the previous working day. */
function prevWorkingDay(ms: number): number {
  return walkToWorkingDay(ms, -MS_PER_DAY);
}

/**
 * The earliest midnight that is the same working-time point as the start-of-day
 * floor `floorMs`: the close of the last working day before it, which is the
 * floor itself when the day before it is a working day. Mirrors the server's
 * `_earliest_equivalent_midnight` (#4883, #5461).
 */
function earliestEquivalentMidnight(floorMs: number): number {
  return prevWorkingDay(floorMs - MS_PER_DAY) + MS_PER_DAY;
}

/**
 * Step one day forward or backward from `ms` until landing on a working day.
 * Unlike {@link nextWorkingDay}, this always advances at least one day — the
 * primitive for walking off a known working day to the next one (duration
 * expansion), mirroring the server engine's `_scan_for_working_day`.
 */
function scanForWorkingDay(ms: number, forward: boolean): number {
  const step = forward ? MS_PER_DAY : -MS_PER_DAY;
  return walkToWorkingDay(ms + step, step);
}

/**
 * Last working day of a task given its start and working-day duration.
 * A duration of 0 is a milestone: returns the start day unchanged.
 * Mirrors the server engine's `_finish_from_start`.
 *
 * The walk begins at `nextWorkingDay(startMs)`, not at `startMs` (#3963).
 * `durationDays` counts WORKING days, and `startMs` is not guaranteed to be one:
 * `applyStartFloors` raises the early start to a recorded `actualStartMs`
 * verbatim (ADR-0132 §2 — actuals are truth), and the API stamps one with no
 * user intent at all when a card moves to In Progress, so a contributor working
 * a Saturday produces one. Counting that Saturday as work-day 1 spent a working
 * day of the duration on a day nobody works.
 *
 * This is the drag PREVIEW engine, so the cost of getting it wrong is specific:
 * the preview would place the bar a working day earlier than the CPM run that
 * follows, and the bar would visibly snap back on commit — which this file's
 * header names as reading like data corruption. There are three implementations
 * of this rule (Python `engine/`, Rust `calendar.rs`, and this one); all three
 * take it, or the preview drifts from the server for exactly the input #3963
 * fixed.
 */
function finishFromStart(startMs: number, durationDays: number): number {
  if (durationDays <= 0) return startMs;
  let remaining = durationDays - 1;
  let cur = nextWorkingDay(startMs);
  while (remaining > 0) {
    cur = scanForWorkingDay(cur, true);
    remaining -= 1;
  }
  return cur;
}

/**
 * First working day of a task given its finish and working-day duration.
 * Inverse of {@link finishFromStart} — used to translate an FF/SF
 * finish-side constraint back into an equivalent start-side constraint.
 * Mirrors the server engine's `_start_from_finish`.
 *
 * Snapped symmetrically to `prevWorkingDay(finishMs)` for the same reason
 * (#3963), so the two stay inverses on every input rather than only on
 * working-day ones.
 */
function startFromFinish(finishMs: number, durationDays: number): number {
  if (durationDays <= 0) return finishMs;
  let remaining = durationDays - 1;
  let cur = prevWorkingDay(finishMs);
  while (remaining > 0) {
    cur = scanForWorkingDay(cur, false);
    remaining -= 1;
  }
  return cur;
}

/**
 * Advance `ms` by `lagDays` calendar days, then snap to the next working day.
 * Mirrors the server engine's `_advance_calendar_days`. `lagDays` may be
 * negative (a "lead").
 */
function advanceCalendarDays(ms: number, lagDays: number): number {
  return nextWorkingDay(ms + lagDays * MS_PER_DAY);
}

/**
 * The start an SS or SF link out of `source` measures from. Mirrors the server
 * engines' `_link_start` / `Task::link_start` (ADR-0132 §2a, #4523, #5182):
 *
 *  - a recorded `actual_start`, when the task has one;
 *  - otherwise its early start, the start of its remaining work — also for live
 *    work with progress but no recorded start. Measuring from the derived span
 *    start moved successors earlier as the task grew at a fixed percentage.
 *
 * An in-progress task's early start is floored at the data date, so with no
 * recorded start a status update that only moves the data date moves the
 * successor too. That is the server's own rule (#5182, credit-preserving
 * alternative tracked in #5208), so the preview matches it.
 */
function linkStartMs(source: TaskState): number {
  if (source.isComplete || source.durationDays <= 0) return source.earlyStartMs;
  if (source.actualStartMs !== null) return source.actualStartMs;
  return source.earlyStartMs;
}

/**
 * The raw date a predecessor's constraint is measured from: every bound is
 * `nextWorkingDay(anchor + lag)`. Ordinary work anchors FS on the day after its
 * finish, SS on its start, FF on its finish and SF on the last working day
 * *before* its start (the day before it for a positive lag, #4333) — the start
 * being `linkStartMs` (#4523, #5182); a milestone
 * anchors FS/SS on its instant, and FF/SF on the day its instant closes for a
 * positive lag (#4273) — the last working day before it with no lag or a lead, so a lead
 * counts back from the zero-lag finish and never lands later than it. Mirrors the server
 * engines' `_edge_anchor` / `edge_anchor` (#4079, #4145), including their
 * working-time reading of a non-working actual finish or start (#4631, #4702).
 *
 * SF (#4145) is the finish-anchored instant rule applied to the predecessor's
 * start instant: MS Project and P6 finish an SF successor at the start of its
 * predecessor's start day, so its last working day is the day before — the same
 * place a zero-duration milestone at that midnight puts it. So it takes the same
 * positive-lag branch as FF out of a milestone (#4333): a lag counts from the day
 * the start instant closes, and a Monday start's `SF+2d` finishes Tuesday rather
 * than letting the weekend before it absorb the lag.
 */
function edgeAnchor(edge: CpmEdge, source: TaskState): number {
  const startAnchored = edge.type === 'FS' || edge.type === 'SS';
  if (source.instantMs !== null) {
    // A floor-held milestone links from its earliest equivalent midnight (#5461).
    const instant = source.linkInstantMs ?? source.instantMs;
    if (startAnchored) return instant;
    // FF or SF with a positive lag (#4273, #4333).
    if (edge.lag > 0) return instant - MS_PER_DAY;
    return prevWorkingDay(instant - MS_PER_DAY);
  }
  // A recorded non-working day reads at its working-time position (#4631,
  // #4702): a weekend finish is the close of Friday, a weekend start the opening
  // of Monday. Every other date here already sits on a working day.
  // Another project's dates sit on ITS calendar, which this pass does not have, so
  // they are read as they are (#5462).
  const finish = source.external ? source.earlyFinishMs : prevWorkingDay(source.earlyFinishMs);
  const start = source.external ? source.earlyStartMs : nextWorkingDay(linkStartMs(source));
  switch (edge.type) {
    case 'FS':
      return finish + MS_PER_DAY;
    case 'FF':
      return finish;
    case 'SS':
      return start;
    case 'SF':
      // A positive lag counts from the day the start instant closes (#4333).
      if (edge.lag > 0) return start - MS_PER_DAY;
      return prevWorkingDay(start - MS_PER_DAY);
  }
}

/**
 * Whether an FS/SS instant reads as a day start — mirrors the server's
 * `_start_reading` (#4173). An end-of-day reading names the end of the working
 * day before the instant, which only exists when that day is a working day; an
 * instant just after a weekend is shown at the start of the next working day,
 * so a longer predecessor can never show a milestone a working day earlier.
 */
function startReading(instantMs: number, startDisplay: boolean): boolean {
  return startDisplay || !isWorkingDay(instantMs - MS_PER_DAY);
}

/** The day an instant is shown on — mirrors the server's `_instant_day`. */
function instantDay(instantMs: number, startDisplay: boolean): number {
  return startDisplay ? nextWorkingDay(instantMs) : prevWorkingDay(instantMs - MS_PER_DAY);
}

/**
 * Build an adjacency list (predecessors per task) and in-degree map
 * for topological sort.
 */
function buildGraph(
  tasks: CpmTask[],
  edges: CpmEdge[],
): {
  predecessors: Map<string, CpmEdge[]>;
  inDegree: Map<string, number>;
} {
  const predecessors = new Map<string, CpmEdge[]>();
  const inDegree = new Map<string, number>();

  for (const t of tasks) {
    predecessors.set(t.id, []);
    inDegree.set(t.id, 0);
  }

  for (const edge of edges) {
    predecessors.get(edge.targetId)?.push(edge);
    inDegree.set(edge.targetId, (inDegree.get(edge.targetId) ?? 0) + 1);
  }

  return { predecessors, inDegree };
}

/**
 * Kahn's algorithm — returns tasks in topological order.
 * Cycles in the subgraph should not occur (server validates the schedule),
 * but if one is detected we process what we can and skip the remainder.
 */
function topologicalSort(
  tasks: CpmTask[],
  edges: CpmEdge[],
  inDegree: Map<string, number>,
): string[] {
  const successors = new Map<string, string[]>();
  for (const t of tasks) successors.set(t.id, []);
  for (const e of edges) successors.get(e.sourceId)?.push(e.targetId);

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  const remaining = new Map(inDegree);

  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const succ of successors.get(id) ?? []) {
      const deg = (remaining.get(succ) ?? 1) - 1;
      remaining.set(succ, deg);
      if (deg === 0) queue.push(succ);
    }
  }

  return order;
}

/**
 * Compute the earliest possible earlyStart for a task given one predecessor edge.
 * Returns the minimum earlyStart implied by this edge (take the max across all edges).
 *
 * Lag is applied as calendar days then snapped to a working day, and FF/SF
 * (finish-side) constraints are translated to an equivalent start-side value
 * via the target's own working-day duration — the same shape the server
 * engine's forward pass uses (issue #1493: lag was previously dropped
 * entirely and every step was calendar-blind).
 *
 * That translation walks the target's REMAINING duration (issue #2813), because
 * that is what the finish will be re-derived from; backing off the full duration
 * would hand an in-progress target a start early enough for work it has already
 * done, exactly as `apply_ef_constraints` avoids server-side.
 */
function constraintFromEdge(edge: CpmEdge, source: TaskState, target: TaskState): number {
  // Lag is calendar days, snapped to the next working day after it is added to
  // the anchor (`edgeAnchor`, which is where a milestone source differs, #4079).
  let bound = advanceCalendarDays(edgeAnchor(edge, source), edge.lag);
  const boundsStart = edge.type === 'FS' || edge.type === 'SS';
  if (source.external) {
    // The anchor does not move, so the stored dates already satisfy it (#5462).
    bound = Math.min(bound, boundsStart ? target.storedStartMs : target.baselineFinishMs);
  }
  if (boundsStart) return bound;
  // FF/SF bound the target's FINISH; translate that into the equivalent
  // earlyStart over the target's remaining duration.
  return startFromFinish(bound, target.effectiveDurationDays);
}

/**
 * Shared pipeline behind {@link runCpmForwardPass} and
 * {@link runCpmResizeForwardPass} (issue #4237): build the mutable state map,
 * resolve milestone instants, apply the caller's override to the gesture's
 * target task, run the forward pass, and collect results. The two gestures
 * differ only in WHAT they override on the target — a reschedule overrides
 * its start, a resize overrides its duration — so everything else (topo
 * sort, relaxation, critical-path detection, milestone selection) is one
 * implementation rather than two copies that could silently drift apart.
 */
function runForwardPassCore(
  tasks: CpmTask[],
  edges: CpmEdge[],
  targetTaskId: string,
  applyOverride: Override,
  calendar: PreviewCalendar | null | undefined,
  statusDate: string | null | undefined,
  projectStart: string | null | undefined,
): {
  results: PreviewTaskResult[];
  worstMilestone: PreviewMilestone | null;
} {
  const previous = activeWorkingDay;
  activeWorkingDay = buildWorkingDayPredicate(calendar);
  try {
    const prepared = buildPrepared(tasks, edges, statusDate, projectStart);
    return runPrepared(prepared, targetTaskId, applyOverride, statusDate);
  } finally {
    activeWorkingDay = previous;
  }
}

/**
 * The part of a forward pass that depends only on the resident `(tasks, edges,
 * calendar)` — never on the gesture's per-move input. A drag keeps its subgraph
 * resident because it is topologically invariant for the whole gesture, so
 * everything here is computed once at DRAG_START and reused by every DRAG_MOVE
 * (#2857). `template` is a pristine, milestone-resolved state per task; a run
 * clones it because `relaxForward` mutates the states in place.
 */
/**
 * The gesture target's place in the network, handed to an override: its incoming
 * edges (from fixed anchors, #5193/#5194) and the state map they read from.
 */
interface TargetNetwork {
  preds: CpmEdge[];
  stateMap: Map<string, TaskState>;
  /**
   * The data date snapped to a working day, or null when the caller sent none:
   * the floor under the DRAG TARGET's drop (floor 3 in the file header).
   */
  dataDateMs: number | null;
  /** See {@link PreparedForwardPass.dataFloorMs}: the floor under a start the pass moves. */
  movedFloorMs: number | null;
  /** See {@link PreparedForwardPass.startBaseMs}. */
  startBaseMs: number;
  /** The data date and project start as sent, for {@link completedNoActualsCap}. */
  statusDate: string | null;
  projectStart: string | null;
}

type Override = (target: TaskState | undefined, net: TargetNetwork) => void;

export interface PreparedForwardPass {
  predecessors: Map<string, CpmEdge[]>;
  order: string[];
  template: Map<string, TaskState>;
  /**
   * The project start snapped to a working day (the server's `start_base`), or
   * -Infinity when the caller sent no `projectStart`. A milestone floor at or
   * before it is the project-start floor, which never moves a link (#4225).
   */
  startBaseMs: number;
  /**
   * The data date as the server floors work with it (`_data_date_floor`): snapped
   * to a working day, and null when the caller sent none or when it sits on or
   * before the project start, where it floors nothing (#5184). The floor under
   * every start the pass moves (#5463), and the one a milestone's link reads.
   */
  dataFloorMs: number | null;
  /** The project start as sent, or null. */
  projectStart: string | null;
}

/**
 * The project-start base and the data date as a milestone floor, mirroring the
 * server's `_calendar_floors`: a data date on or before the project start
 * (compared as calendar dates) floors nothing (`_data_date_floor`, #5184). Call
 * inside the calendar scope; both are snapped on it.
 */
function milestoneFloors(
  statusDate: string | null | undefined,
  projectStart: string | null | undefined,
): { startBaseMs: number; dataFloorMs: number | null } {
  const startBaseMs = projectStart ? nextWorkingDay(toMs(projectStart)) : -Infinity;
  const dataFloorMs =
    statusDate && (!projectStart || toMs(statusDate) > toMs(projectStart))
      ? nextWorkingDay(toMs(statusDate))
      : null;
  return { startBaseMs, dataFloorMs };
}

function buildPrepared(
  tasks: CpmTask[],
  edges: CpmEdge[],
  statusDate: string | null | undefined,
  projectStart: string | null | undefined,
): PreparedForwardPass {
  const { startBaseMs, dataFloorMs } = milestoneFloors(statusDate, projectStart);
  const template = new Map<string, TaskState>();
  for (const t of tasks) {
    const state = toTaskState(t);
    // A task with no dates (one the scheduler has not reached yet) has nothing
    // to contribute and nothing the pass can place (#5464). It stays out of the
    // state map, which every reader already treats as "not in the subgraph".
    if (!Number.isFinite(state.spanStartMs) || !Number.isFinite(state.earlyFinishMs)) continue;
    template.set(t.id, state);
  }

  const { predecessors, inDegree } = buildGraph(tasks, edges);

  // --- Read each milestone's instant off the dates it arrived with (#4079) ---
  for (const task of template.values()) {
    if (task.instantMs === null) continue;
    const followsWork = task.atDayEndHint ?? (predecessors.get(task.id) ?? []).length > 0;
    task.startDisplay = !followsWork;
    task.instantMs = followsWork ? task.earlyFinishMs + MS_PER_DAY : task.earlyStartMs;
    task.storedInstantMs = task.instantMs;
    const preds = predecessors.get(task.id) ?? [];
    task.linkInstantMs = floorHeldLink(task, dataFloorMs, linkStartBase(preds, startBaseMs));
  }

  const prepared: PreparedForwardPass = {
    predecessors,
    order: topologicalSort(tasks, edges, inDegree),
    template,
    startBaseMs,
    dataFloorMs,
    projectStart: projectStart ?? null,
  };
  settleHeldLinks(prepared);
  return prepared;
}

/** The most guessed milestone links one gesture checks against the stored schedule. */
const MAX_HELD_LINK_CHECKS = 8;

/**
 * How many tasks a pass with NO gesture would move off the dates the server
 * stored: the stored dates this preview's reading of the network cannot explain.
 */
function unexplainedDates(prepared: PreparedForwardPass): number {
  const stateMap = new Map<string, TaskState>();
  for (const [id, state] of prepared.template) stateMap.set(id, { ...state });
  relaxForward(
    prepared.order,
    stateMap,
    prepared.predecessors,
    null,
    prepared.dataFloorMs,
    prepared.startBaseMs,
  );
  let count = 0;
  for (const [id, state] of stateMap) {
    const stored = prepared.template.get(id);
    if (
      stored &&
      (state.earlyStartMs !== stored.earlyStartMs || state.earlyFinishMs !== stored.earlyFinishMs)
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Settle the midnight each fixed (out-of-cone) milestone links from against the
 * stored schedule.
 *
 * The client is sent the day a milestone is shown on, not the midnight its
 * successors measure from, and the two differ when the milestone opens a working
 * day after a non-working run: the server links it from whichever midnight of
 * that run its own predecessors and floors put it on. Those predecessors are not
 * in the subgraph, so the first reading is a rule of thumb: the close of the last
 * working day before a milestone held on its own floor ({@link floorHeldLink}),
 * the shown midnight for any other. The dates the server stored for the
 * milestone's successors are evidence of the midnight the last run used: a
 * reading that explains strictly more of them replaces the rule of thumb. When
 * the stored dates cannot tell the readings apart the first one stays.
 */
function settleHeldLinks(prepared: PreparedForwardPass): void {
  const open: TaskState[] = [];
  for (const task of prepared.template.values()) {
    if (!task.fixedInput || task.instantMs === null || !task.startDisplay) continue;
    if (earliestEquivalentMidnight(task.instantMs) < task.instantMs) open.push(task);
    if (open.length === MAX_HELD_LINK_CHECKS) break;
  }
  if (open.length === 0) return;
  let unexplained = unexplainedDates(prepared);
  for (const task of open) {
    const shownMs = task.instantMs as number;
    const first = task.linkInstantMs;
    for (let ms = shownMs; ms >= earliestEquivalentMidnight(shownMs); ms -= MS_PER_DAY) {
      if (unexplained === 0) return;
      const reading = ms === shownMs ? null : ms;
      if (reading === first) continue;
      const kept = task.linkInstantMs;
      task.linkInstantMs = reading;
      const count = unexplainedDates(prepared);
      if (count < unexplained) unexplained = count;
      else task.linkInstantMs = kept;
    }
  }
}

/**
 * Build the invariant prologue of a forward pass once. The working-day
 * predicate is scoped to this call (state construction snaps dates through it).
 * Pair with {@link runCpmForwardPassPrepared} / {@link runCpmResizeForwardPassPrepared}.
 */
export function prepareCpmForwardPass(
  tasks: CpmTask[],
  edges: CpmEdge[],
  calendar?: PreviewCalendar | null,
  statusDate?: string | null,
  projectStart?: string | null,
): PreparedForwardPass {
  const previous = activeWorkingDay;
  activeWorkingDay = buildWorkingDayPredicate(calendar);
  try {
    return buildPrepared(tasks, edges, statusDate, projectStart);
  } finally {
    activeWorkingDay = previous;
  }
}

function runPrepared(
  prepared: PreparedForwardPass,
  targetTaskId: string,
  applyOverride: Override,
  statusDate: string | null | undefined,
): {
  results: PreviewTaskResult[];
  worstMilestone: PreviewMilestone | null;
} {
  const stateMap = new Map<string, TaskState>();
  for (const [id, state] of prepared.template) stateMap.set(id, { ...state });
  // Snapped on the active calendar, so this runs inside the calendar scope.
  // Only the drag target's own drop reads this one; every start the pass MOVES
  // is floored by `prepared.dataFloorMs`, which is null for a data date on or
  // before the project start, as the server's is.
  const dataDateMs = statusDate ? nextWorkingDay(toMs(statusDate)) : null;

  // --- Override the gesture's target task ---
  applyOverride(stateMap.get(targetTaskId), {
    preds: prepared.predecessors.get(targetTaskId) ?? [],
    stateMap,
    dataDateMs,
    movedFloorMs: prepared.dataFloorMs,
    startBaseMs: prepared.startBaseMs,
    statusDate: statusDate ?? null,
    projectStart: prepared.projectStart,
  });

  // --- Forward pass ---
  relaxForward(
    prepared.order,
    stateMap,
    prepared.predecessors,
    targetTaskId,
    prepared.dataFloorMs,
    prepared.startBaseMs,
  );

  // --- Collect results ---
  return collectResults(stateMap);
}

function runPreparedWithCalendar(
  prepared: PreparedForwardPass,
  targetTaskId: string,
  applyOverride: Override,
  calendar: PreviewCalendar | null | undefined,
  statusDate: string | null | undefined,
) {
  const previous = activeWorkingDay;
  activeWorkingDay = buildWorkingDayPredicate(calendar);
  try {
    return runPrepared(prepared, targetTaskId, applyOverride, statusDate);
  } finally {
    activeWorkingDay = previous;
  }
}

/** Per-move drag pass over a {@link PreparedForwardPass}: no graph rebuild. */
export function runCpmForwardPassPrepared(
  prepared: PreparedForwardPass,
  draggedTaskId: string,
  newStartIso: string,
  statusDate?: string | null,
  calendar?: PreviewCalendar | null,
  projectStart?: string | null,
) {
  return runPreparedWithCalendar(
    prepared,
    draggedTaskId,
    (dragged, net) => applyDrag(dragged, newStartIso, statusDate, net, projectStart),
    calendar,
    statusDate,
  );
}

/** Per-move resize pass over a {@link PreparedForwardPass}: no graph rebuild. */
export function runCpmResizeForwardPassPrepared(
  prepared: PreparedForwardPass,
  resizedTaskId: string,
  newDurationDays: number,
  calendar?: PreviewCalendar | null,
  statusDate?: string | null,
) {
  return runPreparedWithCalendar(
    prepared,
    resizedTaskId,
    (resized, net) => applyResize(resized, newDurationDays, net),
    calendar,
    statusDate,
  );
}

/**
 * Run the incremental CPM forward pass over the subgraph.
 *
 * The dragged task's earlyStart is overridden with `newStartIso`; all
 * downstream tasks are recalculated in topological order. `projectStart` is
 * the project's `start_date`; it only gates the completed-no-actuals data-date
 * cap (#4539, #5045), and omitting it skips that cap.
 *
 * Returns per-task results and the most-impacted milestone.
 */
export function runCpmForwardPass(
  tasks: CpmTask[],
  edges: CpmEdge[],
  draggedTaskId: string,
  newStartIso: string,
  statusDate?: string | null,
  calendar?: PreviewCalendar | null,
  projectStart?: string | null,
): {
  results: PreviewTaskResult[];
  worstMilestone: PreviewMilestone | null;
} {
  return runForwardPassCore(
    tasks,
    edges,
    draggedTaskId,
    (dragged, net) => applyDrag(dragged, newStartIso, statusDate, net, projectStart),
    calendar,
    statusDate,
    projectStart,
  );
}

/**
 * Run the incremental CPM forward pass for a RESIZE (issue #4237).
 *
 * A resize changes the task's working-day duration. Its start holds unless a
 * Finish-to-Finish or Start-to-Finish link drives it, in which case the start
 * moves and the finish holds, as the server re-solves it (#5459), down to the
 * bounds on the start itself (its other links, its floors, the project start);
 * past those the start holds and the finish moves. The new window
 * ripples through downstream FS/SS/FF/SF constraints exactly as a reschedule's
 * start shift does. `statusDate` floors every task the pass moves (#5463), and
 * `projectStart` tells a milestone held by the project start apart from one held
 * by its own floor (#4225). Extends the live preview to the resize gesture, which previously ran
 * no CPM pass at all (the commit path's duration count is plain
 * arithmetic with no cascade).
 *
 * Returns per-task results and the most-impacted milestone.
 */
export function runCpmResizeForwardPass(
  tasks: CpmTask[],
  edges: CpmEdge[],
  resizedTaskId: string,
  newDurationDays: number,
  calendar?: PreviewCalendar | null,
  statusDate?: string | null,
  projectStart?: string | null,
): {
  results: PreviewTaskResult[];
  worstMilestone: PreviewMilestone | null;
} {
  return runForwardPassCore(
    tasks,
    edges,
    resizedTaskId,
    (resized, net) => applyResize(resized, newDurationDays, net),
    calendar,
    statusDate,
    projectStart,
  );
}

/**
 * Project one wire task into the mutable pass state, recovering the pieces the
 * web `Task` type does not carry directly (issue #2813).
 *
 * The only genuinely derived value is `earlyStartMs`: the client is given the
 * SPAN start and the finish, never the server's `early_start`, so the
 * remaining-work window is reconstructed by walking `effectiveDurationDays`
 * back from the finish. That inversion is exact — `finishFromStart` and
 * `startFromFinish` walk the same working days — and it collapses to the span
 * start whenever the two windows coincide (not started, complete), which is why
 * a progress-free subgraph produces byte-identical output to the pre-#2813
 * engine.
 */
function toTaskState(t: CpmTask): TaskState {
  const spanStartMs = toMs(t.earlyStart);
  const earlyFinishMs = toMs(t.earlyFinish);
  const isComplete = t.isComplete ?? false;
  const actualStartMs = t.actualStart ? toMs(t.actualStart) : null;
  // ADR-0136: a completed task keeps its FULL duration — its remaining work is
  // zero, and laying it out at that would collapse the bar to a single day.
  const effectiveDurationDays =
    isComplete || t.remainingDuration == null ? t.durationDays : t.remainingDuration;
  const startFloor = t.startFloor ?? t.plannedStart;
  const external = t.external ?? false;
  let earlyStartMs = startFromFinish(earlyFinishMs, effectiveDurationDays);
  // Two starts are known rather than derived: another project's (#5462), and the
  // recorded one of completed work, whose span need not match its duration, so an
  // SS or SF link out of it measures from that day (`_pinned_placement`, #5465).
  if (external) earlyStartMs = spanStartMs;
  else if (isComplete && actualStartMs !== null && t.durationDays > 0) earlyStartMs = actualStartMs;

  return {
    id: t.id,
    earlyStartMs,
    earlyFinishMs,
    spanStartMs,
    lateFinishMs: toMs(t.lateFinish),
    // Working-day duration, not the calendar-ms span of the current dates
    // (see TaskState.durationDays doc — this is the calendar-blindness fix).
    durationDays: t.durationDays,
    effectiveDurationDays,
    isComplete,
    // Mirrors `_pinned_placement`: only recorded actuals make the drop inert. A
    // task complete by percent_complete alone is out of the network too, but
    // its `planned_start` still places it, so a drag can move it.
    isPinned: isComplete && (actualStartMs !== null || t.actualFinish != null),
    actualStartMs,
    actualFinishMs: t.actualFinish ? toMs(t.actualFinish) : null,
    // Snapped on the way in, mirroring the server's
    // `_next_working_day(task.planned_start, cal)` — a SNET pinned to a Sunday
    // constrains the following Monday, not the Sunday.
    plannedStartMs: startFloor ? nextWorkingDay(toMs(startFloor)) : null,
    plannedStartRawMs: t.plannedStart ? toMs(t.plannedStart) : null,
    isMilestone: t.isMilestone,
    // Placeholder; `runCpmForwardPass` reads the real instant once it knows
    // which milestones follow work. A completed milestone stays an instant
    // whether or not actuals are recorded (#4343, #4433), as it does
    // server-side — it just never relaxes. Pinned by actuals, it keeps the edge
    // of its day it had live (#4433); the server's `milestoneAtDayEnd` says
    // which, and is read below exactly as for a live milestone.
    instantMs: t.durationDays === 0 ? earlyFinishMs : null,
    startDisplay: false,
    linkInstantMs: null,
    atDayEndHint: t.milestoneAtDayEnd,
    name: t.name,
    baselineFinishMs: earlyFinishMs,
    fixedInput: t.fixedInput ?? false,
    external,
    storedStartMs: earlyStartMs,
    storedInstantMs: null,
  };
}

/**
 * Place the drag target at the user's drop date, subject to the floors the
 * server will apply to the same value on commit (it lands as `planned_start`).
 *
 * A pinned task keeps its early window: the server's forward pass returns its
 * actuals before `planned_start` is ever consulted, so nothing downstream moves.
 * Only its bar's left edge does, because the bar paints from the later of
 * `planned_start` and the recorded start (#5465).
 */
function applyDrag(
  dragged: TaskState | undefined,
  newStartIso: string,
  statusDate: string | null | undefined,
  net: TargetNetwork,
  projectStart?: string | null,
): void {
  if (!dragged) return;
  if (dragged.isPinned) {
    // The drop is still stored as `planned_start`, which the bar paints from
    // (#5458). Past the finish that bar would be inverted (TODO(#5500)), so it
    // stays on the recorded dates, as a milestone, which has no span, always does.
    const recordedMs = dragged.instantMs !== null ? dragged.earlyFinishMs : dragged.earlyStartMs;
    const spanMs = Math.max(nextWorkingDay(toMs(newStartIso)), recordedMs);
    dragged.spanStartMs = spanMs <= dragged.earlyFinishMs ? spanMs : recordedMs;
    return;
  }
  // An end-of-day milestone "dropped" on its own day has not moved: the drag
  // reading (`dragDropStartIso`) reports an in-place release as `start`, and
  // re-placing it at the start of that day would preview a jump the commit
  // never makes (#4079).
  if (
    dragged.instantMs !== null &&
    !dragged.startDisplay &&
    toMs(newStartIso) === dragged.earlyStartMs
  ) {
    return;
  }

  // Snap the drop target to a working day (mirrors the server's SNET handling
  // of planned_start), then raise it to the ES floors: the data date, and —
  // for work already underway — its recorded actual start.
  const plannedStartMs = nextWorkingDay(toMs(newStartIso));
  let earlyStartMs = plannedStartMs;
  // Completed work is historical: the server never floors it at the data date.
  // A data date on or before the project start floors nothing on the server
  // either; the project start does, which this preview leaves to the commit
  // prompt. The data date still stands in for it here, as a bound that is never
  // above the server's, except on an SF-linked target: the server takes the
  // project-start floor off that one too, so nothing holds its drop.
  const dropFloorMs =
    net.movedFloorMs ?? (net.preds.some((e) => e.type === 'SF') ? null : net.dataDateMs);
  if (dropFloorMs !== null && !dragged.isComplete && dropFloorMs > earlyStartMs) {
    earlyStartMs = dropFloorMs;
  }
  if (dragged.actualStartMs !== null && dragged.actualStartMs > earlyStartMs) {
    earlyStartMs = dragged.actualStartMs;
  }

  // The drop is a start-no-earlier-than FLOOR, not a placement (#5194): the
  // server writes it as `planned_start` and still takes `ES = max(network,
  // planned_start)`, so a drop earlier than the task's own predecessors allow
  // leaves the task where the network puts it. The predecessors ride in as
  // fixed anchors (`buildSubgraph`), final before this runs. Completed work is
  // out of the network (ADR-0136, #4343): no predecessor moves it.
  if (!dragged.isComplete && net.preds.some((e) => net.stateMap.has(e.sourceId))) {
    if (dragged.instantMs !== null) {
      // A milestone is placed as an instant by the same rule the pass uses for
      // every other milestone, with the (floored) drop offered as its SNET.
      dragged.plannedStartMs = earlyStartMs;
      placeMilestone(dragged, net.preds, net.stateMap, null, net.startBaseMs);
      return;
    }
    const networkMs = latestConstraint(net.preds, net.stateMap, dragged);
    if (networkMs > earlyStartMs) earlyStartMs = networkMs;
  }

  const cappedStartMs = completedNoActualsCap(dragged, earlyStartMs, statusDate, projectStart);
  if (cappedStartMs !== null) {
    // The early start yields to the cap (a completed task cannot still be
    // waiting to start), but the bar still paints from the drop, which the
    // commit stores as `planned_start` (#5458). A drop AFTER the capped finish
    // would paint an inverted bar; the server stores exactly that today
    // (TODO(#5500)), so the preview keeps the capped start there rather than draw
    // a bar that ends before it begins.
    setEarlyWindow(dragged, cappedStartMs, plannedStartMs);
    if (dragged.spanStartMs > dragged.earlyFinishMs) dragged.spanStartMs = cappedStartMs;
    return;
  }

  // The drop replaces this task's planned_start, so the span floor is the drop
  // itself — not the stale span the task arrived with, and not the start the
  // data date or an actual start floors the early window at (#5458): after the
  // commit the bar paints `max(planned_start, scheduled_start)`, and for started
  // work `scheduled_start` is the recorded start, so a drop before the data date
  // paints AT the drop.
  // The server lays a task out from max(project start, SNET) (`forward.py`), so a
  // completed task dropped before the project start previews at the project
  // start, not at the drop. Scoped to the completed task the cap covers (#5045).
  if (dragged.isComplete && dragged.instantMs === null && projectStart) {
    earlyStartMs = Math.max(earlyStartMs, nextWorkingDay(toMs(projectStart)));
  }
  setEarlyWindow(dragged, earlyStartMs, plannedStartMs);
  if (dragged.instantMs !== null) {
    // A dropped milestone is held by its new SNET: the start of that day. Held
    // by a floor, it links from the close of the last working day before it
    // (#5461), so a lag out of a Monday drop counts from Saturday 00:00.
    dragged.instantMs = earlyStartMs;
    dragged.startDisplay = true;
    // A drop at or before the project start is held by the project-start floor
    // instead, which only bounds where a milestone is shown: it links from the
    // instant itself (#4225, #4635, the server's `_early_start_floors`).
    const earliest = earliestEquivalentMidnight(earlyStartMs);
    dragged.linkInstantMs =
      earlyStartMs > net.startBaseMs && earliest < earlyStartMs ? earliest : null;
  }
}

/**
 * The data date when it caps completed work, or null: the server's
 * `_data_date_floor` arms it only after the project start, compared as calendar
 * dates (#4635, #5184).
 */
function armedDataDate(
  statusDate: string | null | undefined,
  projectStart: string | null | undefined,
): number | null {
  if (!statusDate || !projectStart) return null;
  const statusMs = toMs(statusDate);
  return statusMs > toMs(projectStart) ? statusMs : null;
}

/**
 * The data-date cap on a completed task with no recorded actuals (#4539),
 * mirrored from `_pinned_placement` in `trueppm_scheduler/engine/forward.py`
 * (#5045): when its full-duration span laid out from `startMs` would finish after
 * the data date, it is laid back to finish on the data date (the working day
 * before it when that is not a working day), keeping its full duration. Work
 * that is complete finished by the data date. The gate is the server's
 * `_data_date_floor`: a data date on or before the project start, compared as a
 * calendar date, caps nothing; one after it caps even when it snaps to the
 * project start's first working day (#5184). Returns the capped start, or null
 * when the cap does not apply.
 *
 * Only a task this preview re-places can need it — every other completed task
 * keeps the dates the server already capped. A completed milestone is left out:
 * the server reads its instant through the separate closed-milestone rules
 * (#4433), which this preview does not model, so it previews uncapped until the
 * server reconciles (TODO(#5232)).
 */
function completedNoActualsCap(
  task: TaskState,
  startMs: number,
  statusDate: string | null | undefined,
  projectStart: string | null | undefined,
): number | null {
  if (!task.isComplete || task.isPinned || task.instantMs !== null) return null;
  const statusMs = armedDataDate(statusDate, projectStart);
  if (statusMs === null) return null;
  const startBaseMs = nextWorkingDay(toMs(projectStart as string));
  // The server lays the span out from max(project start, SNET) before capping it.
  const laidOutMs = Math.max(startMs, startBaseMs);
  if (finishFromStart(laidOutMs, task.durationDays) <= statusMs) return null;
  return startFromFinish(prevWorkingDay(statusMs), task.durationDays);
}

/**
 * Change the resized task's WORKING-DAY DURATION in place, holding its start
 * fixed (issue #4237) unless a finish link drives it (#5459, see the body) — a
 * resize drags the right edge only, unlike a drag
 * which moves the whole bar. Recomputes the finish from the new duration via
 * {@link setEarlyWindow}, which is what lets `relaxForward` cascade the shift
 * through downstream FS/SS/FF/SF constraints exactly as a reschedule's start
 * shift does.
 *
 * The duration delta is applied to BOTH the full duration and the effective
 * (remaining-work) duration, so an in-progress task's already-burned portion
 * does not change — only the work still ahead of it grows or shrinks by the
 * same amount the handle moved. This mirrors the fact that resizing extends
 * or shortens the task's remaining work, not its history.
 *
 * Completed work is laid out by its own rule ({@link layOutCompleted}): recorded
 * actuals are never renegotiated, but an end that was not recorded is derived from
 * the duration. A milestone has no duration to resize and the UI exposes no
 * resize handle for one; guarded here anyway so a stray RESIZE_* message can
 * never silently reshape one.
 */
function applyResize(
  resized: TaskState | undefined,
  newDurationDays: number,
  net: TargetNetwork,
): void {
  if (!resized || resized.isMilestone) return;
  const storedStartMs = resized.earlyStartMs;
  if (resized.isComplete) {
    resized.durationDays = newDurationDays;
    resized.effectiveDurationDays = newDurationDays;
    layOutCompleted(resized, storedStartMs, net);
    return;
  }
  // Only a link that bounds the FINISH makes the start depend on the duration.
  const finishPreds = net.preds.filter((e) => e.type === 'FF' || e.type === 'SF');
  const oldFinishDrivenMs = latestConstraint(finishPreds, net.stateMap, resized);
  const deltaDays = newDurationDays - resized.durationDays;
  resized.durationDays = newDurationDays;
  resized.effectiveDurationDays = Math.max(0, resized.effectiveDurationDays + deltaDays);

  // The server takes `ES = max(start-side bounds, start the finish links
  // back-solve)` (#5459). The start-side bounds (FS and SS links, every floor)
  // do not depend on the duration, so the stored start already answers them and
  // the preview does not re-derive it from links it reads less exactly than the
  // server does (a milestone predecessor links from a midnight the client is not
  // sent). Three cases:
  //  - no FF or SF link, or one the preview reads as later than the stored
  //    start (its model does not explain that start): the start holds;
  //  - the finish links sat BELOW the stored start: a start-side bound held it
  //    there, possibly one this preview cannot see (the project start, a path
  //    through another project), and still does. The start can only move later;
  //  - the finish links sat AT the stored start: they drove it. The start
  //    follows them, down to the start-side bounds the preview knows, including
  //    the project start, which the server takes off an SF-linked task only.
  let earlyStartMs = storedStartMs;
  if (Number.isFinite(oldFinishDrivenMs) && oldFinishDrivenMs <= storedStartMs) {
    let heldMs = storedStartMs;
    if (oldFinishDrivenMs === storedStartMs) {
      const startPreds = net.preds.filter((e) => e.type === 'FS' || e.type === 'SS');
      const knownMs = Math.max(
        applyStartFloors(resized, latestConstraint(startPreds, net.stateMap, resized)),
        linkStartBase(net.preds, net.startBaseMs),
      );
      heldMs = Math.min(storedStartMs, knownMs);
    }
    earlyStartMs = Math.max(heldMs, latestConstraint(finishPreds, net.stateMap, resized));
    earlyStartMs = floorMovedAtDataDate(earlyStartMs, storedStartMs, net.movedFloorMs);
  }
  // The resized task's own `planned_start` never changes — unlike a drag,
  // which replaces it with the drop date — so the span floor is the stored one.
  setEarlyWindow(resized, earlyStartMs, resized.plannedStartRawMs ?? -Infinity);
}

/**
 * Place a completed task at its new duration, as the server's `_pinned_placement`
 * does: out of the network (ADR-0136), with recorded actuals fixed and a missing
 * end derived from the full duration (#5465).
 *  - Both ends recorded: nothing moves.
 *  - Only the finish: laid back from it.
 *  - Only the start: laid forward from it, the finish capped at the data date.
 *  - Neither: laid out from the later of the project start and its own floor, then
 *    capped at the data date (#4539), so a capped task grows backwards from there
 *    rather than forwards from its stored start. The stored start stands in when no
 *    project start is sent.
 */
function layOutCompleted(task: TaskState, storedStartMs: number, net: TargetNetwork): void {
  const spanFloorMs = task.plannedStartRawMs ?? -Infinity;
  if (task.actualStartMs !== null || task.actualFinishMs !== null) {
    let startMs = task.actualStartMs;
    let finishMs = task.actualFinishMs;
    startMs ??= startFromFinish(finishMs as number, task.durationDays);
    if (finishMs === null) {
      finishMs = finishFromStart(startMs, task.durationDays);
      const statusMs = armedDataDate(net.statusDate, net.projectStart);
      if (statusMs !== null && finishMs > statusMs && startMs <= statusMs) {
        finishMs = Math.max(prevWorkingDay(statusMs), startMs);
      }
    }
    task.earlyStartMs = startMs;
    task.earlyFinishMs = finishMs;
    task.spanStartMs = Math.max(spanFloorMs, startMs);
    if (task.spanStartMs > finishMs) task.spanStartMs = startMs;
    return;
  }
  const laidOutMs = Number.isFinite(net.startBaseMs)
    ? Math.max(net.startBaseMs, task.plannedStartMs ?? -Infinity)
    : storedStartMs;
  const startMs =
    completedNoActualsCap(task, laidOutMs, net.statusDate, net.projectStart) ?? laidOutMs;
  setEarlyWindow(task, startMs, spanFloorMs);
  // As in `applyDrag`: never paint a bar that ends before it begins (TODO(#5500)).
  if (task.spanStartMs > task.earlyFinishMs) task.spanStartMs = startMs;
}

/**
 * Floor an early start the pass has MOVED at the data date (#5463): the server
 * never starts remaining work before it. A start the pass did not move is left
 * where the last server run put it (see floor 3 in the file header).
 */
function floorMovedAtDataDate(
  startMs: number,
  originalMs: number,
  dataDateMs: number | null,
): number {
  if (dataDateMs === null || startMs === originalMs || startMs >= dataDateMs) return startMs;
  return dataDateMs;
}

/**
 * The project-start base a milestone's link floors are compared against: none for
 * an SF-linked one, which takes no project-start floor and keeps its
 * `planned_start` verbatim (the server's `_sf_linked` / `snet_verbatim`, #4218).
 */
function linkStartBase(preds: CpmEdge[], startBaseMs: number): number {
  return preds.some((e) => e.type === 'SF') ? -Infinity : startBaseMs;
}

/**
 * The latest floor that holds a milestone's LINK, or null: its recorded start,
 * and its `planned_start` and the data date when they sit after the project
 * start's first working day `startBaseMs`. At or before it they are the
 * project-start floor, which only bounds where a milestone is shown (#4225,
 * #4635, the server's `_floor_above_start` / `_equivalent_link`).
 */
function linkFloor(
  task: TaskState,
  dataFloorMs: number | null,
  startBaseMs: number,
): number | null {
  let heldBy: number | null = task.actualStartMs;
  for (const floor of [task.plannedStartMs, dataFloorMs]) {
    if (floor !== null && floor > startBaseMs && (heldBy === null || floor > heldBy)) {
      heldBy = floor;
    }
  }
  return heldBy;
}

/**
 * The midnight a milestone links from when nothing but its own floors (recorded
 * and planned starts, the data date) holds it at its instant (#5461), or null
 * when it links from where it is shown. Used for a milestone this pass does not
 * re-place; {@link placeMilestone} derives the link of one it does. `dataFloorMs`
 * is the data date as the server floors a milestone with it (`milestoneFloors`).
 */
function floorHeldLink(
  task: TaskState,
  dataFloorMs: number | null,
  startBaseMs: number,
): number | null {
  if (!task.startDisplay || task.instantMs === null) return null;
  const heldBy = linkFloor(task, dataFloorMs, startBaseMs);
  if (heldBy === null || heldBy !== task.instantMs || heldBy === startBaseMs) return null;
  const earliest = earliestEquivalentMidnight(heldBy);
  return earliest < heldBy ? earliest : null;
}

/**
 * Move a task's early window to `earlyStartMs` and re-derive everything that
 * follows from it: the finish (from the REMAINING duration) and the span start.
 *
 * `spanFloorMs` is the task's `planned_start`: the bar paints
 * `max(planned_start, scheduled_start)` (ADR-0752). Pass the stored date, raw
 * as the committed bar paints it (#5463), for every task but the drag target,
 * and the drop for the drag target, whose `planned_start` the commit replaces
 * (#5458) — never a floored early start, which would paint started work at the
 * data date.
 *
 * The `scheduled_start` half mirrors `_compute_scheduled_start`: work with a
 * recorded start began when it began, so its span start stays put and only the
 * finish responds; everything else backs the FULL duration off the new finish,
 * which returns the early start unchanged for not-started work.
 */
function setEarlyWindow(task: TaskState, earlyStartMs: number, spanFloorMs: number): void {
  task.earlyStartMs = earlyStartMs;
  task.earlyFinishMs = finishFromStart(earlyStartMs, task.effectiveDurationDays);
  const scheduledStartMs =
    task.actualStartMs ?? startFromFinish(task.earlyFinishMs, task.durationDays);
  task.spanStartMs = Math.max(spanFloorMs, scheduledStartMs);
}

/**
 * Place each task AT the date its constraint set implies, in topological order
 * (so every predecessor is final before its successors are read). Mutates
 * `stateMap` in place.
 *
 * Relaxation runs in BOTH directions (issue #3535). The pass used to write the
 * new window only when it was LATER than the incoming one, which is right for a
 * drag that pushes work out and wrong for the ordinary "we finished early, pull
 * it in" gesture: a sole-predecessor successor with zero slack — the common
 * critical-path case — stayed frozen at a slot the server was about to vacate,
 * and the user committed with no downstream signal at all. Taking the maximum
 * of the constraint set unconditionally is what the server's forward pass does
 * (`engine/forward.py::_forward_pass` computes `ES = max(es_constraints)` with no
 * regard for where the task previously sat), so this is a convergence, not a
 * new rule.
 *
 * The constraint set is the server's minus the floors the file header lists as
 * omitted: the data date on a task the pass does not move (floor 3 — a task it
 * moves IS floored, #5463) and the project start (#868/#884 handles it at
 * commit). Both are ES lower bounds, so omitting them can only ever let the
 * preview show a date EARLIER than the server's. (The file header names the two
 * readings that can err later.)
 *
 * The dragged task is skipped: its start is the user's input, not something the
 * network derives. Completed tasks are skipped too — the server pins every one
 * out of the network (ADR-0136, #4343), so an upstream drag can never move them,
 * even though their unchanged finish still constrains everything below them.
 */
function relaxForward(
  order: string[],
  stateMap: Map<string, TaskState>,
  predecessors: Map<string, CpmEdge[]>,
  draggedTaskId: string | null,
  dataDateMs: number | null,
  startBaseMs: number,
): void {
  for (const taskId of order) {
    if (taskId === draggedTaskId) continue; // Already set by the caller.
    const task = stateMap.get(taskId);
    if (!task) continue;
    if (task.isComplete) continue; // Completed work is pinned — never relaxed.

    const preds = predecessors.get(taskId) ?? [];
    if (preds.length === 0) continue; // No predecessors — keep original dates.

    if (task.instantMs !== null) {
      const before = task.instantMs;
      const readAtStart = task.startDisplay;
      placeMilestone(task, preds, stateMap, null, startBaseMs);
      // A milestone the pass moves is floored at the data date too (#5463). One that
      // lands exactly on it, or stays there but would now read as the end of the day
      // before, is placed again as well: on a tie the floor wins, which shows the
      // milestone at the start of the data date (#5465).
      const moved = task.instantMs !== before || task.startDisplay !== readAtStart;
      if (dataDateMs !== null && moved && task.instantMs <= dataDateMs) {
        placeMilestone(task, preds, stateMap, dataDateMs, startBaseMs);
      }
      continue;
    }

    const derivedEarlyStart = latestConstraint(preds, stateMap, task);
    // A task whose every predecessor edge left the subgraph is not derived by
    // this pass — leave it where the last server CPM put it. Previously the
    // `>` guard below made this unreachable-by-accident; now that the write is
    // unconditional, -Infinity has to be rejected explicitly.
    if (!Number.isFinite(derivedEarlyStart)) continue;

    const maxEarlyStart = floorMovedAtDataDate(
      applyStartFloors(task, derivedEarlyStart),
      task.earlyStartMs,
      dataDateMs,
    );

    // The span floor is the task's own `planned_start`, NOT the span it arrived
    // with. The incoming span already bakes in `max(planned_start,
    // scheduled_start)`, which is a correct floor only while dates move
    // forward; on a pull-in it would pin the bar's left edge to the stale
    // position while the finish moved back, painting an incoherent bar.
    // The RAW date, as the committed bar paints it (#5463).
    setEarlyWindow(task, maxEarlyStart, task.plannedStartRawMs ?? -Infinity);
  }
}

/**
 * Place a live milestone as an instant (#4079), mirroring the server's
 * `_place_milestone` minus the floors this pass does not re-derive (see
 * `relaxForward`): the recorded and planned starts propose the start of their
 * day; FS/SS links propose `anchor + lag`, shown at the end of the previous
 * working day after FS from work, at the start of the day after SS from work,
 * and as the source is shown after another milestone — except that an instant
 * just after a weekend reads as the next working start (`startReading`, #4173);
 * FF links propose what FS would, and SF links the midnight closing their
 * anchor day plus the lag — raw instants, never snapped (#4272, the server's
 * `_milestone_proposal`). The latest instant wins, a start-of-day reading on a
 * tie. A task whose every predecessor left the subgraph keeps its dates.
 */
function placeMilestone(
  task: TaskState,
  preds: CpmEdge[],
  stateMap: Map<string, TaskState>,
  dataDateMs: number | null,
  startBaseMs: number,
): void {
  let bestInstant = -Infinity;
  let bestStart = false;
  let bestDay = task.earlyStartMs;
  const offer = (instantMs: number, startDisplay: boolean, dayMs: number): void => {
    if (instantMs > bestInstant || (instantMs === bestInstant && startDisplay && !bestStart)) {
      bestInstant = instantMs;
      bestStart = startDisplay;
      bestDay = dayMs;
    }
  };
  // Floors first, as the server offers them: on an exact tie the floor keeps its
  // own (verbatim) day. One at or before the project start still places the
  // milestone (standing in for the project-start floor this pass omits) but does
  // not hold its link (`linkFloor`).
  for (const floor of [task.actualStartMs, task.plannedStartMs, dataDateMs]) {
    if (floor !== null) offer(floor, true, floor);
  }
  const base = linkStartBase(preds, startBaseMs);
  const heldBy = linkFloor(task, dataDateMs, base);
  // The latest predecessor proposal, for the floor-held link below (#5461).
  let predBest = -Infinity;
  let linked = false;
  // An anchor in another project does not move, so the stored instant already
  // satisfies it (#5462).
  const capped = (source: TaskState, instantMs: number): number =>
    source.external && task.storedInstantMs !== null
      ? Math.min(instantMs, task.storedInstantMs)
      : instantMs;
  for (const edge of preds) {
    const source = stateMap.get(edge.sourceId);
    if (!source) continue;
    linked = true;
    // Into a milestone FF is FS: its start and finish are one instant (#4272).
    const seen: CpmEdge = edge.type === 'FF' ? { ...edge, type: 'FS' } : edge;
    if (seen.type === 'SF') {
      // The raw midnight closing the anchor day, plus the lag — never snapped.
      const raw = capped(source, edgeAnchor(seen, source) + (1 + seen.lag) * MS_PER_DAY);
      const startDisplay = startReading(raw, false);
      offer(raw, startDisplay, instantDay(raw, startDisplay));
      if (raw > predBest) predBest = raw;
      continue;
    }
    const raw = capped(source, edgeAnchor(seen, source) + seen.lag * MS_PER_DAY);
    // A milestone predecessor's own reading is only the same midnight as `raw`
    // when the edge carries no lag (#4206 class, TS instance). A nonzero lag
    // lands on a different midnight, so a lagged edge must seed fresh, same as
    // when the source isn't itself a milestone.
    const startDisplay = startReading(
      raw,
      source.instantMs !== null && seen.lag === 0
        ? source.linkInstantMs !== null || source.startDisplay
        : seen.type === 'SS',
    );
    offer(raw, startDisplay, instantDay(raw, startDisplay));
    if (raw > predBest) predBest = raw;
  }
  if (!linked) return;
  task.instantMs = bestInstant;
  task.startDisplay = bestStart;
  // A floor holding the milestone above its predecessors makes it link from the
  // latest proposal raised to the floor's earliest equivalent midnight, read as
  // the start of a day (#5461, the server's `_equivalent_link`). Held only by the
  // project start, it links from the latest proposal itself (#4225).
  let linkMs = predBest;
  if (heldBy !== null && predBest < heldBy && heldBy !== base) {
    const earliest = earliestEquivalentMidnight(heldBy);
    linkMs = earliest < heldBy ? Math.max(predBest, earliest) : heldBy;
  }
  task.linkInstantMs = linkMs < bestInstant ? linkMs : null;
  task.earlyStartMs = bestDay;
  task.earlyFinishMs = bestDay;
  task.spanStartMs = bestDay;
}

/** Floor a network-derived early start at the task's recorded and planned starts. */
function applyStartFloors(task: TaskState, earlyStartMs: number): number {
  let floored = earlyStartMs;
  // ADR-0132 §2: work already underway is floored at where it actually
  // started and is never smoothed back to an earlier network slot. This was
  // documented as "redundant while this pass only pushes tasks forward" —
  // it is now the floor that stops a pull-in from rewriting recorded history.
  if (task.actualStartMs !== null && task.actualStartMs > floored) {
    floored = task.actualStartMs;
  }
  // `planned_start` (SNET), the other constraint the old invariant made
  // redundant: the PM pinned a date this task may not start before, and a
  // pull-in is exactly the move that would slide straight through it.
  if (task.plannedStartMs !== null && task.plannedStartMs > floored) {
    floored = task.plannedStartMs;
  }
  return floored;
}

/** The binding predecessor constraint, or -Infinity when none applies. */
function latestConstraint(
  preds: CpmEdge[],
  stateMap: Map<string, TaskState>,
  task: TaskState,
): number {
  let maxEarlyStart = -Infinity;
  for (const edge of preds) {
    const source = stateMap.get(edge.sourceId);
    if (!source) continue;
    const constraint = constraintFromEdge(edge, source, task);
    if (constraint > maxEarlyStart) maxEarlyStart = constraint;
  }
  return maxEarlyStart;
}

/**
 * Turn the relaxed state map into the preview payload, and pick the milestone
 * this drag MOVES FURTHEST — the one headline the drag overlay shows.
 *
 * "Furthest" is by magnitude, not by slip (issue #3535). The scan used to seed
 * its best delta at 0 and only ever accept a larger one, so a milestone the
 * drag pulled EARLIER scored -7 and was discarded — the user pulling work in
 * got no headline at all for the improvement the server was about to make, on
 * the one gesture whose whole purpose is to move a milestone. Both the tooltip
 * (`MilestoneDeltaTooltip`) and the aria-live announcements already rendered a
 * negative delta correctly; nothing ever handed them one.
 *
 * A zero delta still yields no milestone: nothing moved, so there is no
 * headline to show, and that is the pre-existing "returns null when nothing is
 * impacted" contract.
 */
function collectResults(stateMap: Map<string, TaskState>): {
  results: PreviewTaskResult[];
  worstMilestone: PreviewMilestone | null;
} {
  const results: PreviewTaskResult[] = [];
  let worstMilestone: PreviewMilestone | null = null;
  // Compared against |deltaDays|, so a pull-in competes with a slip on equal
  // terms; 0 keeps "nothing moved ⇒ no milestone".
  let worstDelta = 0;

  for (const task of stateMap.values()) {
    if (task.fixedInput) continue;
    const deltaDays = Math.round((task.earlyFinishMs - task.baselineFinishMs) / MS_PER_DAY);
    // Real float check (issue #1493): critical ⇔ total float (lateFinish -
    // earlyFinish) has hit zero or gone negative. `>=` (not `>`) so a task
    // that lands exactly on its late finish — the textbook zero-float
    // definition of "on the critical path" — is flagged, not just an overrun.
    const isCritical = task.earlyFinishMs >= task.lateFinishMs;

    results.push({
      taskId: task.id,
      // The SPAN start, not the remaining-work window (ADR-0752, #2813) — this
      // is the value the preview bar paints from, so it must be the same
      // vocabulary the committed bar will use.
      earlyStart: toIso(task.spanStartMs),
      earlyFinish: toIso(task.earlyFinishMs),
      isCritical,
      deltaDays,
      milestoneAtDayEnd: task.instantMs !== null && !task.startDisplay,
    });

    if (task.isMilestone && Math.abs(deltaDays) > worstDelta) {
      worstDelta = Math.abs(deltaDays);
      worstMilestone = {
        taskId: task.id,
        name: task.name,
        baselineFinish: toIso(task.baselineFinishMs),
        newFinish: toIso(task.earlyFinishMs),
        deltaDays,
        milestoneAtDayEnd: task.instantMs !== null && !task.startDisplay,
      };
    }
  }

  return { results, worstMilestone };
}
