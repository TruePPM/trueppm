import { fmtUtcShort } from '@/lib/formatUtcDate';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useRescheduleTask } from '@/hooks/useTaskMutations';
import { useUpdateProject } from '@/hooks/useProjectMutations';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useDragStore } from '@/stores/dragStore';
import { describeWriteRefusal, type WriteRefusal } from '@/lib/writeRefusal';
import { isDemoReadOnlyRefusal } from '@/lib/demoReadOnly';
import { isDemoReadOnlySync } from '@/hooks/useDemoMode';
import { resizeCountStart, resizedDurationDays } from './resizeDuration';
import type { GanttEngine, GanttScaleData } from './engine';
import { dateToLeft, dragDropStartIso, leftToDate } from './engine';
import { CHART_HEADER_HEIGHT, ROW_HEIGHT } from './scheduleConstants';
import type { Task, ApiSprint, DragCascadeSummary } from '@/types';
import type { CommitAction } from './ScheduleCommitPopover';
import {
  countWorkingDaysInclusive,
  finishFromStartIso,
  firstWorkingDayOnOrAfter,
  lastWorkingDayOnOrBefore,
  resolveWorkingDayPredicate,
  type PreviewCalendar,
  type WorkingDayPredicate,
} from '@/workers/workingCalendar';

/**
 * Orchestrates the pull-to-commit gate on Schedule canvas drag and resize (ADR-0067).
 *
 * Subscribes to `drag-task-end` and `resize-task-end` from the engine. On a
 * non-cancelled release:
 *   1. Compute the proposed change.
 *   2. Bail when there is no net change.
 *   3. Move the bar visually via `engine.updateTask` so the user sees where
 *      the change will land — the React Query cache stays untouched until Confirm.
 *   4. Snapshot the original date/duration so Cancel can revert.
 *   5. Expose state for the host to render `<ScheduleCommitPopover>`.
 *
 * Confirm fires `useRescheduleTask.mutate(...)` which applies its own
 * optimistic cache update (and the bar's visual position already matches).
 * Cancel reverts the engine to the original task state with no PATCH.
 *
 * Click-outside cancels and surfaces a toast via `setScheduleActionToast`.
 *
 * Esc inside the popover is handled by the popover component itself with a
 * window-level capture handler so it takes priority over hover-chain Esc
 * (ADR-0066) and build-mode focus rollback (ADR-0054).
 */

export interface ScheduleCommitState {
  taskId: string;
  task: Task;
  action: CommitAction;
  /** Original state snapshot — used by Cancel to revert the engine bar. */
  originalStart: string;
  originalFinish: string;
  originalDuration: number;
  /**
   * The date Confirm PATCHes as `planned_start` (start-no-earlier-than) on a
   * reschedule: the raw drop, snapped to a working day. It differs from
   * `newStart` when the preview held the drop at its predecessors' floor — the
   * bar and popover show the held start, the write keeps the date the user chose
   * so the task can later pull in toward it (#5194). Equals `newStart` on a resize.
   */
  plannedStart: string;
  /** New computed state — applied to the engine for visual preview. */
  newStart: string;
  newFinish: string;
  newDuration: number;
  /** For a milestone, whether the shown position sits at the end of its day. */
  newAtDayEnd?: boolean;
  /** Viewport coordinates for the popover anchor (center-x, top-y of bar). */
  anchor: { x: number; y: number };
  /** The refusal from a failed PATCH, or null — the popover reads its own Confirm label off it. */
  error: WriteRefusal | null;
  /**
   * The read-only demo refused the commit (ADR-1197 D3). Mutually exclusive with
   * `error` — this is the mode working, not a failure — and terminal: the popover
   * turns into a one-button notice and every dismissal leaves the bar where it is.
   */
  demoRefusal: boolean;
  /** ACTIVE sprint name when the task is committed to one, else null. */
  activeSprintName: string | null;
}

/**
 * Project-start floor prompt state (#868). Set when a reschedule confirm lands
 * before the project start date instead of firing the PATCH; cleared when the
 * user snaps, moves the project start, or cancels.
 */
export interface BeforeStartPromptState {
  taskId: string;
  /** The before-start date the user dragged/typed to (ISO). */
  attemptedStart: string;
  /** Task duration in days — used to recompute finish on snap/move. */
  duration: number;
  /** The literal project start date (ISO) — shown in the prompt header. */
  projectStartDate: string;
  /** The effective floor (first working day, ISO) — the snap target (#884). */
  effectiveFloorDate: string;
  /** Original bar position so Cancel can revert the engine preview. */
  revert: { start: string; finish: string; duration: number; milestoneAtDayEnd?: boolean };
  /**
   * Where the preview held the attempted date, or null. The preview counts the
   * project start among its floors, so this is also where a snap to it lands when
   * the network holds the task later still.
   */
  held: HeldPosition | null;
  /** Inline error from a failed snap/move mutation, or null. */
  error: string | null;
}

/** A start the network allows, later than the one asked for. */
interface HeldPosition {
  start: string;
  /** For a milestone, held at the end of that day rather than its start. */
  atDayEnd: boolean;
}

/** The held position if it is later than `iso` (the start of that day), else null. */
function heldAfter<T extends HeldPosition>(held: T | null, iso: string): T | null {
  if (!held) return null;
  // The end of day D is the start of D+1, which is the instant compared.
  const instantIso = held.atDayEnd
    ? isoFromUtcMs(new Date(held.start + 'T00:00:00Z').getTime() + DAY_MS)
    : held.start;
  return instantIso > iso ? held : null;
}

/**
 * True when a move lands before the floor on a task that ALREADY sits there
 * (#4221). The server refuses a user-authored date before the project start by
 * pulling the project start back to it (#867), so a task found there was placed
 * by the engine (an SF anchor, #4218) or by actuals. Moving it later, but still
 * short of the floor, must neither prompt (both choices defeat the link) nor
 * write (the write would silently move the project start). An EARLIER target is
 * the user's own edit and still prompts.
 */
function isMoveWithinEnginePreStart(
  currentStart: string,
  attemptedStart: string,
  floor: string,
): boolean {
  return currentStart < floor && attemptedStart >= currentStart && attemptedStart < floor;
}

/** What a held write saved. Not why: a predecessor, the data date and recorded actuals all hold a task. */
function savedNoEarlierThan(iso: string): string {
  return `Saved: start no earlier than ${formatDayLabel(iso)}.`;
}

/**
 * The announcement for a saved start. A held bar is not drawn where the user sent
 * it, so the bare outcome alone would give a screen reader user the wrong position.
 */
function startSavedAnnouncement(
  outcome: string,
  savedIso: string,
  held: HeldPosition | null,
): string {
  if (!held) return outcome;
  return `${outcome} ${savedNoEarlierThan(savedIso)} The schedule places this task at ${formatDayLabel(held.start)}.`;
}

/** Toast and announcement for a move {@link isMoveWithinEnginePreStart} declines. */
const ENGINE_PRE_START_MESSAGE =
  'The schedule places this task before the project start — change not saved.';

export interface UseScheduleCommitOptions {
  engine: GanttEngine | null;
  projectId: string | null;
  /** Project start date (ISO `YYYY-MM-DD`) — shown literally in the prompt header. */
  projectStartDate: string | null;
  /**
   * Effective schedule floor (ISO) — first working day on or after the project
   * start (#884). The before-start check and snap target use THIS, not the
   * literal start, so a weekend start floors to the next working day. Falls back
   * to `projectStartDate` when absent.
   */
  effectiveFloorDate?: string | null;
  /**
   * The project's effective working-day bitmask (`effective_calendar.working_days`,
   * ADR-0441 / #1987). Defaults to Mon–Fri when absent (older payloads / the list
   * cache), matching the server's own Mon–Fri fallback. Drives the
   * resize popover's duration label and the no-op-resize guard (#2561) — only
   * when `calendar` is absent.
   */
  workingDaysMask?: number | null;
  /**
   * The project's composed calendar (`ProjectDetail.scheduling_calendar`, #4170).
   * When present, the resize label and no-op guard count working days on it —
   * holidays and layered weekdays included — exactly as the server derives the
   * stored `duration` from `planned_finish` (`project_working_day_duration`).
   */
  calendar?: PreviewCalendar | null;
  visibleTasks: Task[];
  allTasks: Task[];
  sprints: ApiSprint[];
  canvasContainerRef: RefObject<HTMLDivElement | null>;
  ariaAssertiveRef: RefObject<HTMLDivElement | null>;
}

export interface UseScheduleCommitApi {
  state: ScheduleCommitState | null;
  isPending: boolean;
  /**
   * Commit a KEYBOARD reschedule (#3141) — `r`, arrows, Enter.
   *
   * The pointer path answers `drag-task-end` by opening the ADR-0067 popover,
   * and Enter has already served as that confirmation, so the keyboard path
   * must not open a second one. What it must NOT do is what it used to: set the
   * drag store to `'committing'`, announce "Reschedule confirmed." and issue no
   * PATCH at all. Same floor guard and same payload as the popover's confirm —
   * only the confirmation gesture differs.
   *
   * Announces its own outcome, because the caller cannot know one: the mutation
   * is async and the old code's unconditional announcement is the defect.
   */
  commitKeyboardReschedule: (taskId: string, newStartIso: string) => void;
  handleConfirm: () => void;
  handleCancel: () => void;
  handleDismissByOutsideClick: () => void;
  /** Project-start floor prompt (#868), or null when not blocked. */
  beforeStartPrompt: BeforeStartPromptState | null;
  /** True while a snap or move-project-start mutation is in flight. */
  beforeStartPending: boolean;
  /** Re-pin the blocked task to the project start date and persist. */
  handleSnapToProjectStart: () => void;
  /** Move the project start to the attempted date (Admin/Owner), then persist. */
  handleMoveProjectStart: () => void;
  /** Revert the engine preview and dismiss the floor prompt. */
  handleCancelBeforeStart: () => void;
}

/**
 * The refusal as a bare sentence, for this file's three surfaces that hold a
 * string rather than a {@link WriteRefusal} record — the schedule error banner
 * and the before-start prompt.
 *
 * Routed through `describeWriteRefusal` so they inherit `presentable()`. Without
 * it a Django HTML 500 body — which axios hands over as a raw string, and which
 * the shared DRF reader faithfully returns — was written verbatim into
 * `setScheduleError` AND into the `aria-live="assertive"` region, i.e. an entire
 * HTML document read aloud. The local helper this file used to carry was
 * accidentally immune (it only read a body that was an OBJECT); its shared
 * replacement is not, so the guard has to be explicit. Surfaced by
 * `security-review` on #3332.
 */
function refusalMessage(err: unknown, fallback: string): string {
  return describeWriteRefusal(err, fallback)?.message ?? fallback;
}

const DAY_MS = 86_400_000;

function isoFromUtcMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Mon–Fri (1+2+4+8+16) — mirrors the server's default calendar. */
export const MON_FRI_MASK = 31;

/**
 * The finish DATE a resize's right-edge pixel resolves to (issue #4237).
 *
 * The resize handle tracks the bar's EXCLUSIVE right edge — `dateToRight`
 * paints one day past the inclusive finish (the morning after the last
 * working day). Snap that edge to a day boundary (the FSM emits an unsnapped
 * pixel `right`) and step back one day to recover the finish DATE the user
 * is pointing at.
 *
 * Shared with `useDragCpm`'s live resize preview (which calls this on every
 * `resize-task-move` frame) so the preview and this file's own
 * `resize-task-end` commit handler can never resolve the same pixel to two
 * different dates.
 */
export function resizeMoveFinishIso(right: number, scales: GanttScaleData): string {
  const exclusiveEdgeMs = Math.round(leftToDate(right, scales).getTime() / DAY_MS) * DAY_MS;
  return isoFromUtcMs(exclusiveEdgeMs - DAY_MS);
}

/** "Aug 15" — UTC-parsed to match this module's date arithmetic (rule 56). */
function formatDayLabel(iso: string): string {
  return fmtUtcShort(iso);
}

/**
 * Where a reschedule to `newStartIso` lands, on the project's composed calendar
 * (#4170): the start snapped FORWARD off a non-working day — the server snaps a
 * `planned_start` (SNET) to the next working day — and the finish stepped over
 * `newDuration` working days from it, exactly as the CPM pass lays the task out.
 *
 * The bar, the popover and the optimistic cache entry all read this, so a drop
 * on a holiday shows the day the commit lands on rather than the holiday. The
 * PATCH sends the snapped start too: it is the date the server would store in
 * effect, and the popover names it.
 */
function computeRescheduleResize(
  newStartIso: string,
  newDuration: number,
  isWorkingDay: WorkingDayPredicate,
): { newStart: string; newFinish: string; newDuration: number } {
  const newStart = firstWorkingDayOnOrAfter(newStartIso, isWorkingDay);
  const newFinish = finishFromStartIso(newStart, newDuration, isWorkingDay);
  return { newStart, newFinish, newDuration };
}

/**
 * Where the drag preview held THIS drop, or null to show the drop itself (#5194).
 *
 * The cascade summary holds the last worker RESULT to arrive, and DRAG_MOVE
 * replies are async: a quick move-and-release opens the popover before the reply
 * for the final position lands, so the summary can describe an earlier pointer
 * position. It is used only when it names this task and answers this exact drop
 * (`draggedStartFor === dropIso`). A floor can only push a task later, so a held
 * start that is not later than the snapped drop is ignored too. A milestone held
 * at the end of a predecessor's day D sits at the start of D+1, which is the
 * instant compared.
 *
 * @param cascade The drag store's cascade summary.
 * @param taskId The released task.
 * @param dropIso The drop exactly as the preview was asked about it (`dragDropStartIso`).
 * @param snappedDropIso The drop snapped forward to a working day — what Confirm PATCHes.
 */
export function heldDropPosition(
  cascade: DragCascadeSummary | null,
  taskId: string,
  dropIso: string,
  snappedDropIso: string,
): (HeldPosition & { byOtherProject: boolean }) | null {
  if (cascade?.taskId !== taskId) return null;
  const start = cascade.draggedStart;
  if (!start || cascade.draggedStartFor !== dropIso) return null;
  return heldAfter(
    {
      start,
      atDayEnd: cascade.draggedAtDayEnd ?? false,
      byOtherProject: cascade.heldByOtherProject ?? false,
    },
    snappedDropIso,
  );
}

/**
 * The dates to draw while a reschedule is saving: the requested ones, or the held ones
 * when the preview held the task later.
 */
function heldOptimisticDates(
  held: HeldPosition | null,
  requested: { newStart: string; newFinish: string },
  duration: number,
  isWorkingDay: WorkingDayPredicate,
): { start: string; finish: string; milestoneAtDayEnd?: boolean } {
  const shown = held ? computeRescheduleResize(held.start, duration, isWorkingDay) : requested;
  return {
    start: shown.newStart,
    finish: shown.newFinish,
    ...(held?.atDayEnd ? { milestoneAtDayEnd: true } : {}),
  };
}

export function useScheduleCommit({
  engine,
  projectId,
  projectStartDate,
  effectiveFloorDate,
  workingDaysMask,
  calendar,
  visibleTasks,
  allTasks,
  sprints,
  canvasContainerRef,
  ariaAssertiveRef,
}: UseScheduleCommitOptions): UseScheduleCommitApi {
  const [state, setState] = useState<ScheduleCommitState | null>(null);
  const [beforeStartPrompt, setBeforeStartPrompt] = useState<BeforeStartPromptState | null>(null);
  const rescheduleTask = useRescheduleTask();
  const updateProject = useUpdateProject(projectId);
  const setScheduleActionToast = useScheduleStore((s) => s.setScheduleActionToast);
  const setScheduleError = useScheduleStore((s) => s.setScheduleError);

  // Stable refs to avoid stale closures in engine event listeners.
  const visibleTasksRef = useRef(visibleTasks);
  const allTasksRef = useRef(allTasks);
  const sprintsRef = useRef(sprints);
  useEffect(() => {
    visibleTasksRef.current = visibleTasks;
  }, [visibleTasks]);
  useEffect(() => {
    allTasksRef.current = allTasks;
  }, [allTasks]);
  useEffect(() => {
    sprintsRef.current = sprints;
  }, [sprints]);
  // The mask arrives with the project detail fetch, after the engine listeners are
  // subscribed — a plain closure would keep the Mon–Fri fallback forever.
  const workingDaysMaskRef = useRef(workingDaysMask ?? MON_FRI_MASK);
  useEffect(() => {
    workingDaysMaskRef.current = workingDaysMask ?? MON_FRI_MASK;
  }, [workingDaysMask]);
  const calendarRef = useRef(calendar ?? null);
  useEffect(() => {
    calendarRef.current = calendar ?? null;
  }, [calendar]);

  const computeAnchor = useCallback(
    (
      taskId: string,
      newBarLeftCanvas: number,
      newBarRightCanvas: number,
    ): { x: number; y: number } | null => {
      const container = canvasContainerRef.current;
      if (!container || !engine) return null;
      const rect = container.getBoundingClientRect();
      const rowIndex = visibleTasksRef.current.findIndex((t) => t.id === taskId);
      if (rowIndex < 0) return null;
      // Canvas-origin coordinates (rule 57) — subtract container scroll, add
      // container viewport offset to get final screen-fixed coordinates.
      const barCenterCanvasX = (newBarLeftCanvas + newBarRightCanvas) / 2;
      const x = rect.left + (barCenterCanvasX - engine.scrollLeft);
      const rowTopCanvasY = CHART_HEADER_HEIGHT + rowIndex * ROW_HEIGHT;
      const y = rect.top + (rowTopCanvasY - container.scrollTop);
      return { x, y };
    },
    [engine, canvasContainerRef],
  );

  const findActiveSprintName = useCallback((task: Task): string | null => {
    if (!task.sprintId) return null;
    const sprint = sprintsRef.current.find((s) => s.id === task.sprintId);
    return sprint && sprint.state === 'ACTIVE' ? sprint.name : null;
  }, []);

  // Drag-end → open popover (or commit on no-op).
  useEffect(() => {
    if (!engine || !projectId) return;
    return engine.on('drag-task-end', ({ id, left, cancelled }) => {
      if (cancelled) return;
      const scales = engine.scales;
      if (!scales) return;
      const task = allTasksRef.current.find((t) => t.id === id);
      if (!task) return;
      // `dragDropStartIso`, not a bare `leftToDate`: an end-of-day milestone's
      // anchor is the start of the NEXT day, so released in place it would read
      // as a one-day move (#4079).
      const newStartIso = dragDropStartIso(left, task, scales);
      if (newStartIso === task.start) return; // No net move — skip popover.
      const isWorkingDay = resolveWorkingDayPredicate(
        calendarRef.current,
        workingDaysMaskRef.current,
      );
      // `proposed` is the raw drop: the date Confirm PATCHes as `planned_start`.
      const proposed = computeRescheduleResize(newStartIso, task.duration, isWorkingDay);
      // A drop on the non-working days just before the bar snaps back onto its
      // own start — no net move after all.
      if (proposed.newStart === task.start) return;
      // A later move of an engine-placed pre-start task is declined at the drop
      // (#4221): a popover here could only offer a Confirm that always refuses.
      const floor = effectiveFloorDate ?? projectStartDate;
      if (floor && isMoveWithinEnginePreStart(task.start, proposed.newStart, floor)) {
        engine.updateTask(id, {
          start: task.start,
          finish: task.finish,
          duration: task.duration,
          milestoneAtDayEnd: task.milestoneAtDayEnd,
        });
        setScheduleActionToast({ message: ENGINE_PRE_START_MESSAGE });
        if (ariaAssertiveRef.current) {
          ariaAssertiveRef.current.textContent = ENGINE_PRE_START_MESSAGE;
        }
        return;
      }
      // A drop earlier than the network allows is held where the drag preview
      // held it, so the pending bar and the popover show the held start, not the
      // raw drop (#5194). Only the preview's answer for THIS drop counts.
      const held = heldDropPosition(
        useDragStore.getState().cascade,
        id,
        newStartIso,
        proposed.newStart,
      );
      const shown = held
        ? computeRescheduleResize(held.start, task.duration, isWorkingDay)
        : proposed;
      const shownAtDayEnd = held?.atDayEnd ?? false;
      // The hold put the task back where it already is (it sat at its floor and
      // was dropped earlier). No popover: it could only read "X → X", the phantom
      // move #4079 removed. Confirming would PATCH the raw drop and lower the
      // task's start-no-earlier-than date with no visible effect, and a move
      // gesture that moved nothing is the wrong place to ask for an invisible
      // constraint edit — so nothing is written, and the toast says so rather
      // than leaving the release silent.
      //
      // Not when a task in ANOTHER project is what holds it. The server may leave
      // that link out (a project still in draft is not in the program pass) and the
      // client is not told, so refusing here would lose a drop the server accepts.
      // The popover opens instead, says what is held and what will be saved, and the
      // server decides (ADR-0599).
      const staysPut =
        held !== null &&
        shown.newStart === task.start &&
        (!task.isMilestone || shownAtDayEnd === Boolean(task.milestoneAtDayEnd));
      if (staysPut && !held.byOtherProject) {
        setScheduleActionToast({
          message: `This task can't start before ${formatDayLabel(task.start)} — it stays where it is, and the drop wasn't saved.`,
        });
        if (ariaAssertiveRef.current) {
          ariaAssertiveRef.current.textContent = `Reschedule not applied. This task cannot start before ${formatDayLabel(task.start)}.`;
        }
        return;
      }
      // Move the bar visually so the user sees where the change will land. A
      // dropped milestone becomes floor-held by its new SNET — the start of the
      // day, where the pointer let go — as the confirmed write will draw it
      // (#4079), unless the preview held it later, at the end of a predecessor's
      // day, which is where the server places it too.
      engine.updateTask(id, {
        start: shown.newStart,
        finish: shown.newFinish,
        ...(task.isMilestone ? { milestoneAtDayEnd: shownAtDayEnd } : {}),
      });
      const newBarRight = dateToLeft(shown.newFinish, scales);
      const anchor = computeAnchor(
        id,
        held ? dateToLeft(shown.newStart, scales) : left,
        newBarRight,
      );
      if (!anchor) return;
      setState({
        taskId: id,
        task,
        action: {
          kind: 'reschedule',
          oldStartIso: task.start,
          newStartIso: shown.newStart,
          // Whether the hold is total or partial, Confirm saves the raw drop.
          ...(held?.byOtherProject ? { heldSaveIso: proposed.newStart } : {}),
        },
        originalStart: task.start,
        originalFinish: task.finish,
        originalDuration: task.duration,
        plannedStart: proposed.newStart,
        newStart: shown.newStart,
        newFinish: shown.newFinish,
        newDuration: shown.newDuration,
        ...(task.isMilestone ? { newAtDayEnd: shownAtDayEnd } : {}),
        anchor,
        error: null,
        demoRefusal: false,
        activeSprintName: findActiveSprintName(task),
      });
      if (ariaAssertiveRef.current) {
        ariaAssertiveRef.current.textContent = 'Reschedule pending. Confirm or cancel.';
      }
    });
  }, [
    engine,
    projectId,
    projectStartDate,
    effectiveFloorDate,
    computeAnchor,
    findActiveSprintName,
    ariaAssertiveRef,
    setScheduleActionToast,
  ]);

  // Resize-end → open popover (or commit on no-op).
  useEffect(() => {
    if (!engine || !projectId) return;
    return engine.on('resize-task-end', ({ id, right, cancelled }) => {
      if (cancelled) return;
      const scales = engine.scales;
      if (!scales) return;
      const task = allTasksRef.current.find((t) => t.id === id);
      if (!task?.start) return;
      // Resolve the dropped pixel to a finish DATE — shared with the live
      // resize preview via `resizeMoveFinishIso` (#4237) so the two can never
      // disagree about what a given pixel means.
      const newFinish = resizeMoveFinishIso(right, scales);
      // The server counts from `early_start`, the remaining-work start, which is
      // later than the bar's span start on a task with actuals (#4896).
      const countStart = resizeCountStart(task);
      // No-op / invalid guards compare the finish DATE — NOT a calendar-day vs
      // working-day duration, which falsely fired when the bar spanned a weekend
      // or holiday (#951): a no-op grab read the calendar span (e.g. 4) against
      // the stored working-day duration (e.g. 2) and proposed a phantom resize.
      // A finish before the count start is one the server refuses.
      if (newFinish < countStart) return;
      if (newFinish === task.finish) return;
      // The PATCH carries `planned_finish` (the handle date), and the server
      // derives the stored `duration` from it on the project's COMPOSED calendar
      // (`project_working_day_duration`, #4170): the working days from the start
      // for a not-started task, the stored duration moved by the working days
      // the finish moved for an in-progress one (#4896). `resizedDurationDays`
      // is the same rule on the same calendar, so the popover label, the live
      // resize preview (`useDragCpm`) and the committed duration agree —
      // including across a holiday, where a mask-only count would have added a
      // day the server then laid past the handle.
      const isWorkingDay = resolveWorkingDayPredicate(
        calendarRef.current,
        workingDaysMaskRef.current,
      );
      const newDuration = resizedDurationDays(task, newFinish, isWorkingDay);
      // #2561: the finish DATE moved but the WORKING-day span did not, because the
      // user dropped the handle on a non-working day (a weekend or a holiday).
      // `planned_finish` resolves to the same duration server-side, so the PATCH
      // would be a no-op and the CPM refetch would redraw the bar where it
      // started — reading as an unexplained snap-back after the user confirmed a
      // "7d → 7d" popover. Say so instead.
      //
      // A drop ON a non-working day snaps BACK: that day adds nothing to the
      // count, so the finish is the last working day before it — on both the
      // preview and the server. Whether it should instead consume the next
      // working day is the open semantic in #2562; this does not decide it.
      //
      // Compare two counts taken with the SAME predicate, not the stored
      // duration, so a stale or differently-derived stored value cannot make an
      // unchanged span read as a change.
      if (
        countWorkingDaysInclusive(countStart, newFinish, isWorkingDay) ===
        countWorkingDaysInclusive(countStart, task.finish, isWorkingDay)
      ) {
        setScheduleActionToast({
          message: `${formatDayLabel(newFinish)} isn't a working day — this task still finishes ${formatDayLabel(task.finish)}.`,
        });
        if (ariaAssertiveRef.current) {
          ariaAssertiveRef.current.textContent = `Resize not applied. ${formatDayLabel(newFinish)} is not a working day.`;
        }
        return;
      }
      // Draw (and send) the finish where the derived duration actually ends: a
      // handle dropped ON a non-working day snaps back to the working day before
      // it, which is where the server's count and the live preview put it too.
      const landedFinish = lastWorkingDayOnOrBefore(newFinish, countStart, isWorkingDay);
      engine.updateTask(id, {
        finish: landedFinish,
        duration: newDuration,
      });
      const newBarLeft = dateToLeft(task.start, scales);
      const anchor = computeAnchor(id, newBarLeft, right);
      if (!anchor) return;
      setState({
        taskId: id,
        task,
        action: {
          kind: 'resize',
          oldDurationDays: task.duration,
          newDurationDays: newDuration,
        },
        originalStart: task.start,
        originalFinish: task.finish,
        originalDuration: task.duration,
        plannedStart: task.start,
        newStart: task.start,
        newFinish: landedFinish,
        newDuration,
        anchor,
        error: null,
        demoRefusal: false,
        activeSprintName: findActiveSprintName(task),
      });
      if (ariaAssertiveRef.current) {
        ariaAssertiveRef.current.textContent = 'Resize pending. Confirm or cancel.';
      }
    });
  }, [
    engine,
    projectId,
    computeAnchor,
    findActiveSprintName,
    ariaAssertiveRef,
    setScheduleActionToast,
  ]);

  const revertEngine = useCallback(
    (s: ScheduleCommitState) => {
      if (!engine) return;
      engine.updateTask(s.taskId, {
        start: s.originalStart,
        finish: s.originalFinish,
        duration: s.originalDuration,
        milestoneAtDayEnd: s.task.milestoneAtDayEnd,
      });
    },
    [engine],
  );

  const handleCancel = useCallback(() => {
    if (!state) return;
    // ADR-1197 D4: in the terminal demo state every dismissal leaves the bar where the
    // visitor dropped it. A snap-back here reads as a bug and destroys exactly the
    // impression the mode exists to create — and there is nothing to cancel, because
    // the change was never going to be written.
    if (state.demoRefusal) {
      setState(null);
      return;
    }
    revertEngine(state);
    setState(null);
    if (ariaAssertiveRef.current) {
      ariaAssertiveRef.current.textContent =
        state.action.kind === 'reschedule' ? 'Reschedule cancelled.' : 'Resize cancelled.';
    }
  }, [state, revertEngine, ariaAssertiveRef]);

  const handleDismissByOutsideClick = useCallback(() => {
    if (!state) return;
    // Same as handleCancel: no revert, and no "change not saved" toast either — the
    // notice the visitor just dismissed said the opposite of "cancelled".
    if (state.demoRefusal) {
      setState(null);
      return;
    }
    revertEngine(state);
    const message =
      state.action.kind === 'reschedule'
        ? 'Reschedule cancelled — change not saved.'
        : 'Resize cancelled — change not saved.';
    setState(null);
    setScheduleActionToast({ message });
    if (ariaAssertiveRef.current) {
      ariaAssertiveRef.current.textContent =
        state.action.kind === 'reschedule' ? 'Reschedule cancelled.' : 'Resize cancelled.';
    }
  }, [state, revertEngine, setScheduleActionToast, ariaAssertiveRef]);

  /**
   * See `UseScheduleCommitApi.commitKeyboardReschedule` (#3141).
   *
   * Deliberately reuses the popover's floor guard and payload rather than
   * re-deriving them: the two paths reschedule the same task through the same
   * endpoint, and the bug this fixes is precisely what happens when one of them
   * grows its own half-implementation.
   */
  const commitKeyboardReschedule = useCallback(
    (taskId: string, newStartIso: string) => {
      if (!projectId) return;
      const task = allTasksRef.current.find((t) => t.id === taskId);
      if (!task) return;
      if (newStartIso === task.start) return; // No net move — nothing to persist.

      // Persists the same kind of value as the pointer path's Confirm: the
      // requested date (snapped to a working day) as `planned_start`, the
      // start-no-earlier-than date — never the start the preview held it at
      // (#5194). The server still waits for the task's predecessors.
      const isWorkingDay = resolveWorkingDayPredicate(
        calendarRef.current,
        workingDaysMaskRef.current,
      );
      const proposed = computeRescheduleResize(newStartIso, task.duration, isWorkingDay);
      if (proposed.newStart === task.start) return;
      // The row draws where the preview held this date, as a pointer drop does: the
      // server moves nothing for a write it holds, so nothing would correct it (#5530).
      const held = heldDropPosition(
        useDragStore.getState().cascade,
        taskId,
        newStartIso,
        proposed.newStart,
      );

      // Project-start floor (#868) — same rule as the pointer path. A keyboard
      // nudge below the floor opens the snap/move/cancel prompt instead of
      // PATCHing, so the two paths cannot disagree about what is legal.
      const floor = effectiveFloorDate ?? projectStartDate;
      if (floor && isMoveWithinEnginePreStart(task.start, proposed.newStart, floor)) {
        setScheduleActionToast({ message: ENGINE_PRE_START_MESSAGE });
        if (ariaAssertiveRef.current) {
          ariaAssertiveRef.current.textContent = ENGINE_PRE_START_MESSAGE;
        }
        return;
      }
      if (floor && proposed.newStart < floor) {
        setBeforeStartPrompt({
          taskId,
          attemptedStart: proposed.newStart,
          duration: task.duration,
          projectStartDate: projectStartDate ?? floor,
          effectiveFloorDate: floor,
          revert: {
            start: task.start,
            finish: task.finish,
            duration: task.duration,
            milestoneAtDayEnd: task.milestoneAtDayEnd,
          },
          held,
          error: null,
        });
        if (ariaAssertiveRef.current) {
          ariaAssertiveRef.current.textContent =
            'This task would start before the project start date. Choose how to resolve it.';
        }
        return;
      }

      rescheduleTask.mutate(
        {
          id: taskId,
          projectId,
          planned_start: proposed.newStart,
          optimistic: heldOptimisticDates(held, proposed, task.duration, isWorkingDay),
        },
        {
          onSuccess: () => {
            if (held) setScheduleActionToast({ message: savedNoEarlierThan(proposed.newStart) });
            if (ariaAssertiveRef.current) {
              ariaAssertiveRef.current.textContent = startSavedAnnouncement(
                'Reschedule confirmed.',
                proposed.newStart,
                held,
              );
            }
          },
          onError: (err) => {
            // There is no popover to hold the error, so it goes to the schedule
            // error surface and is ANNOUNCED — a keyboard user has no bar to
            // look at, and silence here is how the original defect read.
            const message = refusalMessage(err, "Couldn't save the change.");
            setScheduleError(message);
            if (ariaAssertiveRef.current) {
              ariaAssertiveRef.current.textContent = `Reschedule failed. ${message}`;
            }
          },
        },
      );
    },
    [
      projectId,
      projectStartDate,
      effectiveFloorDate,
      rescheduleTask,
      ariaAssertiveRef,
      setScheduleError,
      setScheduleActionToast,
    ],
  );

  const handleConfirm = useCallback(() => {
    if (!state || !projectId) return;
    // Offline guard (rule 29): skip PATCH, revert preview, surface the toast.
    if (!navigator.onLine) {
      revertEngine(state);
      setState(null);
      setScheduleError("You're offline — change not saved.");
      return;
    }
    const { taskId, plannedStart, newStart, newFinish, newDuration, action } = state;
    // Project-start floor (#868): a reschedule that lands before the project
    // start does not PATCH — it opens the snap/move/cancel prompt instead of
    // silently clamping. The engine bar preview stays at the attempted date.
    // ISO `YYYY-MM-DD` strings compare correctly with `<`.
    // Compare against the effective floor (first working day, #884), not the
    // literal start — a weekend start floors to the next working day, and
    // snapping to the literal weekend date would re-trip the backend guard.
    // The guard reads the date the PATCH carries (`plannedStart`, the raw drop),
    // not the held start the bar shows: it is `planned_start` the server refuses.
    const floor = effectiveFloorDate ?? projectStartDate;
    if (action.kind === 'reschedule' && floor && plannedStart < floor) {
      setBeforeStartPrompt({
        taskId,
        attemptedStart: plannedStart,
        duration: newDuration,
        projectStartDate: projectStartDate ?? floor,
        effectiveFloorDate: floor,
        revert: {
          start: state.originalStart,
          finish: state.originalFinish,
          duration: state.originalDuration,
          milestoneAtDayEnd: state.task.milestoneAtDayEnd,
        },
        held: heldAfter({ start: newStart, atDayEnd: state.newAtDayEnd ?? false }, plannedStart),
        error: null,
      });
      setState(null);
      if (ariaAssertiveRef.current) {
        ariaAssertiveRef.current.textContent =
          'This task would start before the project start date. Choose how to resolve it.';
      }
      return;
    }
    const payload =
      action.kind === 'reschedule'
        ? {
            id: taskId,
            projectId,
            // The raw drop is saved as the start-no-earlier-than date — the same
            // kind of value the keyboard path sends — while the optimistic bar
            // stays at the held start the popover named (#5194).
            planned_start: plannedStart,
            // A held milestone keeps the end-of-day edge too: when the server also
            // holds it, no date moves, so no later event would restore it.
            optimistic: {
              start: newStart,
              finish: newFinish,
              ...(state.newAtDayEnd ? { milestoneAtDayEnd: true } : {}),
            },
            // This popover is already anchored at the moved bar, so it renders the
            // demo's refusal itself (ADR-1197 D3) and the global toast stands down.
            // The keyboard and snap paths deliberately do NOT set this: they have no
            // anchored surface, so the toast IS their affordance.
            //
            demoRefusalHandled: true,
          }
        : {
            demoRefusalHandled: true,
            // #951: send the target finish DATE; the server derives the
            // working-day duration from the project calendar. `newDuration` is
            // the client estimate used only for the optimistic preview — the
            // CPM refetch replaces it with the server-computed value.
            id: taskId,
            projectId,
            planned_finish: newFinish,
            optimistic: { finish: newFinish, duration: newDuration },
          };
    rescheduleTask.mutate(payload, {
      onSuccess: () => {
        setState(null);
        // The bar shows the held date, so a saved hold looks like nothing happened.
        if (action.kind === 'reschedule' && action.heldSaveIso) {
          setScheduleActionToast({ message: savedNoEarlierThan(action.heldSaveIso) });
        }
        if (ariaAssertiveRef.current) {
          ariaAssertiveRef.current.textContent =
            action.kind === 'reschedule' ? 'Reschedule confirmed.' : 'Resize confirmed.';
        }
      },
      onError: (err) => {
        // ADR-1197 D3 — the read-only demo's refusal is a designed terminal state,
        // not a failure: the popover becomes a one-button notice, `error` stays null
        // (a red RefusalAlert is what D3 forbids), and the bar is left alone.
        // Announced through the region ScheduleView already owns rather than a second
        // live region, which would compete with it.
        // Both facts, as everywhere else this discriminator is read: the code alone
        // would let a mislabeled 403 on a real install tell the planner their change
        // was "calculated, not saved" when the server refused it for a real reason.
        if (isDemoReadOnlyRefusal(err) && isDemoReadOnlySync()) {
          setState((prev) => (prev ? { ...prev, error: null, demoRefusal: true } : prev));
          if (ariaAssertiveRef.current) {
            ariaAssertiveRef.current.textContent =
              'Not saved. This is a read-only demo — your change was calculated in your browser only.';
          }
          return;
        }
        // Engine already shows the new position via updateTask; on PATCH
        // failure we keep the popover open so the user can Retry or Cancel.
        // useRescheduleTask.onError rolls back the cache snapshot — the engine
        // bar position therefore needs to be left alone here (it matches the
        // user's intent, which they can retry).
        // Shaped once (#3332): the record carries the server's own sentence AND
        // whether a replay could succeed, so the popover's Confirm button can
        // keep its verb on a refusal that a second identical PATCH would only
        // earn again.
        const refusal = describeWriteRefusal(err, "Couldn't save the change.");
        setState((prev) => (prev ? { ...prev, error: refusal } : prev));
      },
    });
  }, [
    state,
    projectId,
    projectStartDate,
    effectiveFloorDate,
    rescheduleTask,
    revertEngine,
    setScheduleError,
    ariaAssertiveRef,
    setScheduleActionToast,
  ]);

  // --- Project-start floor prompt handlers (#868) ---------------------------

  /**
   * Surface a save failure inline on the before-start prompt, if it is still open.
   *
   * The `prev ? … : prev` guard matters: the user may have dismissed the prompt
   * while the request was in flight, and resurrecting it to show an error for a
   * decision they already walked away from would be wrong.
   *
   * Hoisted to hook scope so the mutation `onError` handlers below — which sit
   * two callbacks deep inside a chained mutation — don't have to nest a state
   * updater as a fifth function level (Sonar S2004).
   */
  const failBeforeStartPrompt = useCallback((message: string) => {
    setBeforeStartPrompt((prev) => (prev ? { ...prev, error: message } : prev));
  }, []);

  const handleSnapToProjectStart = useCallback(() => {
    const p = beforeStartPrompt;
    if (!p || !projectId) return;
    if (!navigator.onLine) {
      if (engine) engine.updateTask(p.taskId, p.revert);
      setBeforeStartPrompt(null);
      setScheduleError("You're offline — change not saved.");
      return;
    }
    // Snap to the effective working-day floor (#884), not the literal start —
    // the literal weekend date would be rejected by the backend floor guard.
    const isWorkingDay = resolveWorkingDayPredicate(
      calendarRef.current,
      workingDaysMaskRef.current,
    );
    const snapped = computeRescheduleResize(p.effectiveFloorDate, p.duration, isWorkingDay);
    const snappedStart = snapped.newStart;
    // Draw the bar at the floor, or where the network holds it when that is later.
    const held = heldAfter(p.held, snappedStart);
    const optimistic = heldOptimisticDates(held, snapped, p.duration, isWorkingDay);
    // An SNET holds a milestone at the start of its day (#4079).
    if (engine) {
      engine.updateTask(p.taskId, {
        ...(p.revert.milestoneAtDayEnd ? { milestoneAtDayEnd: false } : {}),
        ...optimistic,
      });
    }
    setBeforeStartPrompt((prev) => (prev ? { ...prev, error: null } : prev));
    rescheduleTask.mutate(
      {
        id: p.taskId,
        projectId,
        planned_start: snappedStart,
        optimistic,
      },
      {
        onSuccess: () => {
          setBeforeStartPrompt(null);
          if (held) setScheduleActionToast({ message: savedNoEarlierThan(snappedStart) });
          if (ariaAssertiveRef.current) {
            ariaAssertiveRef.current.textContent = startSavedAnnouncement(
              'Snapped to the project start date.',
              snappedStart,
              held,
            );
          }
        },
        onError: (err) => {
          failBeforeStartPrompt(refusalMessage(err, "Couldn't save the change."));
        },
      },
    );
  }, [
    beforeStartPrompt,
    projectId,
    engine,
    rescheduleTask,
    setScheduleError,
    setScheduleActionToast,
    ariaAssertiveRef,
    failBeforeStartPrompt,
  ]);

  const handleMoveProjectStart = useCallback(() => {
    const p = beforeStartPrompt;
    if (!p || !projectId) return;
    if (!navigator.onLine) {
      if (engine) engine.updateTask(p.taskId, p.revert);
      setBeforeStartPrompt(null);
      setScheduleError("You're offline — change not saved.");
      return;
    }
    setBeforeStartPrompt((prev) => (prev ? { ...prev, error: null } : prev));
    // Two steps: move the project start floor earlier, then persist the task.
    // The server enforces Admin+ on start_date; a non-admin surfaces inline.
    updateProject.mutate(
      { start_date: p.attemptedStart },
      {
        onSuccess: () => {
          // The attempted start stays as the user chose it (the project start
          // moves to meet it); only the drawn finish steps over working days.
          const isWorkingDay = resolveWorkingDayPredicate(
            calendarRef.current,
            workingDaysMaskRef.current,
          );
          const finish = finishFromStartIso(p.attemptedStart, p.duration, isWorkingDay);
          // A hold later than the old floor comes from the network, so moving the
          // floor does not lift it. One AT the floor was the project start itself.
          const held = heldAfter(p.held, p.effectiveFloorDate);
          rescheduleTask.mutate(
            {
              id: p.taskId,
              projectId,
              planned_start: p.attemptedStart,
              optimistic: heldOptimisticDates(
                held,
                { newStart: p.attemptedStart, newFinish: finish },
                p.duration,
                isWorkingDay,
              ),
            },
            {
              onSuccess: () => {
                setBeforeStartPrompt(null);
                if (held) {
                  setScheduleActionToast({ message: savedNoEarlierThan(p.attemptedStart) });
                }
                if (ariaAssertiveRef.current) {
                  ariaAssertiveRef.current.textContent = startSavedAnnouncement(
                    'Project start moved; task scheduled.',
                    p.attemptedStart,
                    held,
                  );
                }
              },
              onError: (err) => {
                failBeforeStartPrompt(
                  refusalMessage(err, 'Moved the project start, but saving the task failed.'),
                );
              },
            },
          );
        },
        onError: (err) => {
          failBeforeStartPrompt(
            refusalMessage(
              err,
              "Couldn't move the project start date. You may not have permission.",
            ),
          );
        },
      },
    );
  }, [
    beforeStartPrompt,
    projectId,
    engine,
    updateProject,
    rescheduleTask,
    setScheduleError,
    setScheduleActionToast,
    ariaAssertiveRef,
    failBeforeStartPrompt,
  ]);

  const handleCancelBeforeStart = useCallback(() => {
    const p = beforeStartPrompt;
    if (!p) return;
    if (engine) engine.updateTask(p.taskId, p.revert);
    setBeforeStartPrompt(null);
    setScheduleActionToast({ message: 'Reschedule cancelled — change not saved.' });
    if (ariaAssertiveRef.current) {
      ariaAssertiveRef.current.textContent = 'Reschedule cancelled.';
    }
  }, [beforeStartPrompt, engine, setScheduleActionToast, ariaAssertiveRef]);

  return {
    state,
    isPending: rescheduleTask.isPending,
    commitKeyboardReschedule,
    handleConfirm,
    handleCancel,
    handleDismissByOutsideClick,
    beforeStartPrompt,
    beforeStartPending: rescheduleTask.isPending || updateProject.isPending,
    handleSnapToProjectStart,
    handleMoveProjectStart,
    handleCancelBeforeStart,
  };
}
