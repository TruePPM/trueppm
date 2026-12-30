/**
 * Transparent DOM overlay providing WCAG 2.1 accessible structure over the
 * canvas.
 *
 * The canvas elements are aria-hidden. This overlay provides the accessible
 * tree: role="listbox" > role="option" per bar, with roving tabindex (#2727,
 * ADR-0776 — was role="grid" > role="row" > role="gridcell", but every row
 * has exactly one interactive cell: there is no horizontal cell-to-cell
 * navigation, so `grid`'s 2D contract never applied.
 *
 * `list`/`listitem` (the issue's literal ask) was tried first and reverted:
 * both axe-core (`aria-allowed-attr` — `listitem` does not permit
 * `aria-selected`) and eslint-plugin-jsx-a11y (`no-noninteractive-tabindex` /
 * `-element-interactions` — `listitem` is a non-interactive role) flag it,
 * because `list`/`listitem` is defined for static content grouping, not a
 * keyboard-navigable, selectable widget. `listbox`/`option` is ARIA's actual
 * role pairing for that — same "one interactive item per row, not a grid"
 * shape the issue was really asking for, plus first-class support for
 * `aria-selected` and roving tabindex. Each option's aria-label is the
 * canonical per-task description (name, duration, dates, critical path); the
 * row wrapper is decorative (role="presentation") and exists only for
 * absolute-position layout.
 *
 * Virtualised to match the canvas render window (same overscan = 5 rows).
 * Tracks scrollTop from the container's scroll event and updates focus ring position.
 *
 * Design rules enforced:
 * - Rule 67: ScheduleAriaOverlay is mandatory; canvas aria-hidden="true"
 * - Rule 68: ARIA listbox uses roving tabindex; keyboard nav in overlay
 * - Rule 69: buildTaskAriaLabel canonical format
 */

import { useChartHeaderHeight } from '@/hooks/useChartHeaderHeight';
import {
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { DeliveryMode, Task, TaskLink } from '@/types';
import { useDragStore } from '@/stores/dragStore';
import type { GanttEngine } from './engine';
import { dateToLeft, dateToRight, milestoneX } from './engine';
import { BAR_HEIGHT } from './engine/GanttHitIndex';
import { useRowMetrics } from '@/hooks/useRowHeight';
import { sprintBandByTaskId, type EmptySprintWindow, type SprintBand } from './sprintBands';
import { rowModeSpeech, type RowMode } from './deliveryModePresentation';
import { isPinnedByActuals } from './pinnedByActuals';
import { rowFilterDescription, type ScheduleFilterClassification } from './scheduleRowFilter';
import type { BuildModeApi } from './buildMode/BuildModeContext';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { formatLagCalendarDays } from './deps/linkTypes';

const OVERSCAN_ROWS = 5;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatAriaDate(isoDate: string): string {
  if (!isoDate) return 'unscheduled';
  return fmtUtcShort(isoDate);
}

const DELIVERY_MODE_LABEL: Record<DeliveryMode, string> = {
  waterfall: 'Waterfall',
  scrum: 'Scrum',
  kanban: 'Kanban',
  milestone: 'Milestone',
};

/** Names the sprint window behind the bar, and says when the bar overruns it (#2738). */
function sprintWindowSuffix(task: Task, band: SprintBand | undefined): string {
  if (!band) return '';
  let sprint = `, in ${band.name} (${formatAriaDate(band.startDate)} – ${formatAriaDate(band.finishDate)})`;
  if (task.finish && task.finish > band.finishDate) {
    sprint += ', finishes after the sprint window';
  }
  return sprint;
}

/**
 * The canvas marks a redacted task with a hatch and a pointer-only card, and a closed
 * lane with nothing. Without this a keyboard user presses Enter on either, nothing
 * opens, and nothing says why.
 */
function externalSuffix(task: Task): string {
  if (task.isExternal) return ', in a project you cannot open';
  return task.isLaneClosed ? ', a project you cannot open' : '';
}

/**
 * Canonical aria-label format (rule 69):
 * "{name}, {durationDays} days, starts {start}, finishes {finish}{cp}{mode}{sprint}{kind}{progress}"
 *
 * `{kind}` (", milestone" / ", summary") and `{progress}` (", 40% complete",
 * omitted at 0 because the canvas draws no fill there) speak what the bar's
 * shape and fill encode (#2210).
 *
 * The delivery-mode suffix (#2727) is the only place this bar's execution
 * mode reaches a screen reader — the visual encoding (gutter/chip/texture,
 * #2727 pt.7) is sighted-only. Omitted when the task carries no mode (the
 * field is optional; a task fetched before the server always resolved a
 * default could still be missing it).
 *
 * `rowMode` is that suffix's rolled-up form (#3040), and passing it changes
 * which fact is spoken: the row's OWN stored `delivery_mode`, or the mode of
 * the subtree beneath it — which is what the outline's chip has always said.
 * A phase whose own field is scrum but whose child keeps a gated override reads
 * MIXED on the outline, and before #3040 announced ", Scrum delivery" here. The
 * mixed state was then carried by a color band and a texture alone, which is a
 * WCAG 1.4.1 gap on the one surface (`aria-hidden` canvas) where this overlay is
 * the only text channel.
 *
 * Omitting `rowMode` keeps the pre-#3040 behavior, and that is not dead code:
 * the read-only program schedule has no rollup to push, and its bars fall back
 * to their own field on the canvas too, so the two stay consistent there as well.
 *
 * `band` closes the same gap for the sprint-window band (#2738). The band is
 * paint on an `aria-hidden` canvas, so without this suffix a screen-reader user
 * has no way to learn that a bar sits inside a sprint window at all. It names
 * the window's DATES, not just the sprint, and calls out a bar that finishes
 * past the window — because membership is not what a sighted user reads off the
 * band. What they read is where the bar sits relative to the window's edges, and
 * a commitment that overruns its sprint is the whole reason to look. Omitted for
 * rows no band covers, which is most rows on a gated plan.
 */
export function buildTaskAriaLabel(task: Task, band?: SprintBand, rowMode?: RowMode): string {
  const cp = task.isCritical ? ', on the critical path' : '';
  let mode = task.deliveryMode ? `, ${DELIVERY_MODE_LABEL[task.deliveryMode]} delivery` : '';
  // A milestone already says so in `kind` below.
  if (rowMode) mode = rowMode.kind === 'milestone' ? '' : `, ${rowModeSpeech(rowMode)}`;
  const sprint = sprintWindowSuffix(task, band);
  const kind = task.isMilestone ? ', milestone' : task.isSummary ? ', summary' : '';
  const percent = Math.round(task.progress);
  const external = externalSuffix(task);
  const progress = percent > 0 ? `, ${percent}% complete` : '';
  const tail = `${sprint}${kind}${progress}${external}`;
  if (!task.start || !task.finish) {
    return `${task.name}, ${task.duration} days, unscheduled${mode}${tail}`;
  }
  return `${task.name}, ${task.duration} days, starts ${formatAriaDate(task.start)}, finishes ${formatAriaDate(task.finish)}${cp}${mode}${tail}`;
}

/**
 * The sentence naming sprint windows that have no committed work (#3060), or
 * `null` when there are none.
 *
 * Appended to the chart's own `aria-describedby`, which a screen reader reads on
 * entering the listbox and which browse mode can reach at any time. That
 * placement is the decision, not an implementation detail — the two rejected
 * alternatives from #3060 were:
 *
 * - **A focusable stop per window.** #3012 ruled this out and it stays ruled
 *   out: N sprint stops would land ahead of every task row in the tab order.
 * - **A region listing the whole cadence.** Every non-empty sprint is already
 *   named on each of its rows by `buildTaskAriaLabel`, so this reads each one
 *   twice. What the rail adds over the bands is exactly the sprints with no
 *   rows; naming only those is the honest scope, and it shrinks to nothing on a
 *   plan where every sprint is committed.
 *
 * "no committed work" is scoped to what is on screen — `emptySprints` is derived
 * from the bands, which come from `visibleTasks` — so a sprint whose only rows a
 * filter has hidden is announced as empty, matching the rail the sighted user is
 * looking at rather than contradicting it.
 */
export function emptySprintCadenceSentence(windows: readonly EmptySprintWindow[]): string | null {
  if (!windows.length) return null;
  const named = windows
    .map((w) => `${w.name} (${formatAriaDate(w.startDate)} – ${formatAriaDate(w.finishDate)})`)
    .join(', ');
  const subject =
    windows.length === 1 ? 'One sprint window has' : `${windows.length} sprint windows have`;
  return `${subject} no committed work on this schedule: ${named}.`;
}

/**
 * Builds a per-task dependency description map for aria-describedby.
 *
 * Returns a Map<taskId, string> where each entry describes the task's
 * predecessor and/or successor links in plain English, e.g.:
 *   "Depends on: Design (FS, +2 calendar days); Planning (SS). Leads to: Build (FS)."
 *
 * Tasks with no links are omitted from the map. Exported for unit testing.
 *
 * `tasks` are the rows on screen; `allTasks` is the full set. Peer names resolve
 * from `allTasks` so a predecessor folded away inside a collapsed phase is still
 * named. It then carries "(in collapsed phase X)", X being the nearest on-screen
 * ancestor, which is the summary row hiding it, but only when `expandedIds`
 * is given and X is not in it: a row dropped by a render filter under an
 * expanded phase is not in a collapsed phase, and saying so would be false. "Unknown task" is left for a link
 * whose peer is in neither set, a genuinely dangling link (#4507).
 */
export function buildDepDescription(
  tasks: Task[],
  links: TaskLink[],
  allTasks: Task[] = tasks,
  expandedIds?: ReadonlySet<string>,
): Map<string, string> {
  if (links.length === 0) return new Map();

  const fullById = new Map<string, Task>();
  for (const t of allTasks) fullById.set(t.id, t);
  const visibleIds = new Set(tasks.map((t) => t.id));

  const hidingPhaseName = (peerId: string): string | null => {
    const seen = new Set<string>([peerId]);
    let cursor = fullById.get(peerId)?.parentId ?? null;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const ancestor = fullById.get(cursor);
      if (!ancestor) return null;
      if (visibleIds.has(cursor)) {
        const folded = ancestor.isSummary && !!expandedIds && !expandedIds.has(cursor);
        return folded ? ancestor.name : null;
      }
      cursor = ancestor.parentId;
    }
    return null;
  };

  // Group links by target (predecessors) and by source (successors).
  const byTarget = new Map<string, TaskLink[]>();
  const bySource = new Map<string, TaskLink[]>();
  for (const link of links) {
    const preds = byTarget.get(link.targetId) ?? [];
    preds.push(link);
    byTarget.set(link.targetId, preds);

    const succs = bySource.get(link.sourceId) ?? [];
    succs.push(link);
    bySource.set(link.sourceId, succs);
  }

  const formatLink = (link: TaskLink, peerId: string): string => {
    const peer = fullById.get(peerId);
    const phase = peer && !visibleIds.has(peerId) ? hidingPhaseName(peerId) : null;
    const name = peer
      ? phase
        ? `${peer.name} (in collapsed phase ${phase})`
        : peer.name
      : 'Unknown task';
    const lag = link.lag !== 0 ? `, ${formatLagCalendarDays(link.lag)}` : '';
    return `${name} (${link.type}${lag})`;
  };

  const desc = new Map<string, string>();
  for (const task of tasks) {
    const preds = byTarget.get(task.id) ?? [];
    const succs = bySource.get(task.id) ?? [];
    const parts: string[] = [];

    if (preds.length > 0) {
      const predStr = preds.map((l) => formatLink(l, l.sourceId)).join('; ');
      parts.push(`Depends on: ${predStr}`);
    }
    if (succs.length > 0) {
      const succStr = succs.map((l) => formatLink(l, l.targetId)).join('; ');
      parts.push(`Leads to: ${succStr}`);
    }
    if (parts.length > 0) desc.set(task.id, parts.join('. ') + '.');
  }
  return desc;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface ScheduleAriaOverlayProps {
  engine: GanttEngine | null;
  tasks: Task[];
  /**
   * Every task, including rows folded into a collapsed phase. Dependency
   * summaries name peers from this set; defaults to `tasks` (#4507). Omit it
   * (with `expandedIds`) only where nothing collapses, e.g. the program
   * schedule, which has no phase folding.
   */
  allTasks?: Task[];
  /** Expanded summary ids; a hidden peer is called "in collapsed phase" only under a summary not in this set. */
  expandedIds?: ReadonlySet<string>;
  /** Dependency edges — drives per-bar aria-describedby dep announcements (#1371). */
  links: TaskLink[];
  /** Sprint-window bands (#2738) — the non-visual carrier for the canvas band. */
  sprintBands?: SprintBand[];
  /**
   * Sprint windows the cadence rail draws but no band covers (#3060) — the one
   * fact the rail adds over the bands, and the one with no row to announce it.
   * See {@link emptySprintCadenceSentence}.
   */
  emptySprints?: EmptySprintWindow[];
  /**
   * Rolled-up delivery mode per task id (#3040) — the same map the outline's
   * chip is built from, and the same one pushed to the renderer. Absent on the
   * read-only program schedule; see {@link buildTaskAriaLabel}.
   */
  rowModes?: ReadonlyMap<string, RowMode>;
  /**
   * The build-mode API, when this surface is authorable (#2784). Absent on the
   * read-only program schedule, which mounts no `BuildModeProvider` — so the
   * Enter-creates-a-row trio simply does not exist there.
   */
  authoring?: BuildModeApi | null;
  /**
   * May this reader author a given row? (web rule 302)
   *
   * Separate from `authoring` and NOT redundant with it: `BuildModeProvider` is
   * mounted for **every desktop user, viewers included**, so a non-null
   * `authoring` is not an entitlement check. The Timeline's context menu learned
   * this the hard way — it offered a viewer Indent / Duplicate / Delete over the
   * bar track while the outline two feet away correctly offered nothing. Same
   * per-row resolver the outline uses, so the two panes cannot disagree about
   * one row.
   *
   * Defaults to "nobody may author", so a host that forgets to pass it gets the
   * safe answer rather than the permissive one.
   */
  canEditRow?: (task: Task) => boolean;
  /**
   * This surface mounts no keyboard reschedule (the program schedule). Enter opens the
   * focused bar whatever modifier is held, the reschedule keys do
   * nothing, and neither the help text nor the row announcement mentions them.
   */
  readOnly?: boolean;
  /** The shared filter's verdict per row, spoken here because the dimming is canvas paint. */
  rowFilter?: ScheduleFilterClassification;
  containerRef: RefObject<HTMLDivElement | null>;
}

/** Default for {@link ScheduleAriaOverlayProps.canEditRow} — deny, not allow. */
const NO_ROW_IS_EDITABLE = (): boolean => false;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * Keyboard-reschedule is discoverable only if announced (#1031, WCAG 4.1.3):
 * a task can be rescheduled with the keyboard unless it is a summary rollup or
 * pinned by recorded actuals. When such a row is focused, the polite live
 * region names it and states the convention so a screen-reader user who doesn't
 * know it can find it.
 *
 * This predicate MUST stay identical to `tryInitiate`'s in useKeyboardReschedule
 * — it is the announcement of that gate, so a divergence either advertises a
 * shortcut that does nothing or hides one that works. Both now read the shared
 * `isPinnedByActuals` helper rather than each spelling the rule out (#2827):
 * completion alone does not pin a task, and a task complete by progress with no
 * actuals is reschedulable and must be announced as such.
 */
export function rescheduleHint(task: Task, authorable = false): string | null {
  if (task.isSummary || isPinnedByActuals(task)) return null;
  // The hint has to state the keys that are actually live on THIS row, and
  // while authoring the Enter family belongs to row creation (#2784). Announcing
  // "Press Enter to open details" there would be false, and announcing
  // "Shift+Enter to reschedule" would advertise a shortcut that no longer
  // initiates — the exact divergence this function's docstring warns about, one
  // mode over.
  const open = authorable ? 'Alt+Enter to open details' : 'Enter to open details';
  const reschedule = authorable ? 'R to reschedule' : 'Shift+Enter to reschedule';
  return `${task.name}. Press ${open}, ${reschedule} via keyboard. Arrow keys to navigate rows.`;
}

/**
 * The roving-tabindex grid's Enter-key handling (ADR-0909 §1, #2784, #2727).
 * `e.preventDefault()` is the caller's job — done unconditionally before this
 * runs, regardless of whether `engine` turns out to be set.
 */
function handleEnterKey(
  e: KeyboardEvent<HTMLDivElement>,
  taskId: string,
  row: Task | undefined,
  engine: GanttEngine | null,
  authoring: BuildModeApi | null,
  canEditRow: (task: Task) => boolean,
  readOnly: boolean,
): void {
  if (!engine) return;
  // Alt+Enter always opens the drawer, in both modes (#2784). This is NOT a
  // new binding invented here: #2979 established Alt+Enter as "show me the
  // details of this thing" on `TaskListRow` — the outline sitting a few
  // inches to the left of this canvas — and `BacklogListRow` carries it too.
  // Before this change Alt+Enter opened the drawer in the outline and did
  // nothing on the bar, on one screen.
  if (e.altKey || readOnly) {
    engine.openTask(taskId);
    return;
  }
  // Gated per ROW on `canEditRow`, not on `authoring != null`: the provider
  // is mounted for viewers too, so the latter is not an entitlement check
  // (see the prop's docstring).
  const rowAuthoring = row && canEditRow(row) ? authoring : null;
  if (rowAuthoring) {
    // The same trio as an outline row, in the same order (#2727, ADR-0776
    // §7 — the parity this closes). The insert focuses the new row's Name
    // cell in the outline, which is where you type, so Enter on a bar hands
    // you straight into naming it.
    if (e.metaKey || e.ctrlKey) rowAuthoring.insertChild(taskId);
    else if (e.shiftKey) rowAuthoring.insertAbove(taskId);
    else rowAuthoring.insertBelow(taskId);
    return;
  }
  // Not authorable — nothing about #2205 changes. Enter opens; Shift selects
  // so the document-level useKeyboardReschedule listener, which fires after
  // this React handler in bubble order, sees the selection and starts the
  // reschedule on this same press (covered by
  // ScheduleAriaOverlay.keyboard.test.tsx; keep that interplay in mind
  // before reordering listeners or making selection async).
  if (e.shiftKey) engine.selectTask(taskId);
  else engine.openTask(taskId);
}

export function ScheduleAriaOverlay({
  engine,
  tasks,
  allTasks,
  expandedIds,
  links,
  sprintBands,
  emptySprints,
  rowModes,
  rowFilter,
  authoring = null,
  canEditRow = NO_ROW_IS_EDITABLE,
  readOnly = false,
  containerRef,
}: ScheduleAriaOverlayProps) {
  // Row geometry follows the pointer class (#2997): 28px on a mouse, 44px on a
  // coarse pointer. Taken from the hook rather than the `ROW_HEIGHT` binding
  // directly, because a read alone would not re-render this overlay when a
  // tablet gains a keyboard — and an overlay row rect that disagrees with the
  // canvas beneath it is a focus ring framing the wrong bar.
  const { rowHeight, barTopOffset } = useRowMetrics();
  // Row-granular scroll position: the ONLY scroll-derived React state. The
  // sub-row pixel offset is applied imperatively to `rowShiftRef` below, so a
  // scroll frame that stays inside one row re-renders nothing (rule 30).
  const [scrollRow, setScrollRow] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const [liveMessage, setLiveMessage] = useState('');
  // Mirror of the engine's selection so each option's aria-selected re-renders
  // when selection changes. Reading engine.selectedTaskIds directly (a mutable
  // Set) never re-renders on canvas-click or the overlay's own Enter/Space, so
  // aria-selected went stale until an unrelated scroll/resize (WCAG 4.1.2, #2185).
  const [selectedTaskIds, setSelectedTaskIds] = useState<ReadonlySet<string>>(
    () => engine?.selectedTaskIds ?? new Set<string>(),
  );
  const gridRef = useRef<HTMLDivElement>(null);
  const rowShiftRef = useRef<HTMLDivElement>(null);
  // Task id whose option should receive DOM focus once it is rendered.
  const pendingFocusRef = useRef<string | null>(null);

  // Track selection from engine events so aria-selected stays in sync with
  // canvas-click and keyboard (Enter/Space) selection (rule 55: always
  // unsubscribe). Re-seed on subscribe in case selection changed between renders.
  useEffect(() => {
    if (!engine) return;
    setSelectedTaskIds(engine.selectedTaskIds);
    const off = engine.on('selection-change', ({ taskIds }) => {
      setSelectedTaskIds(new Set(taskIds));
    });
    return off;
  }, [engine]);

  // Seed and track scroll/viewport from the container. This is the single scroll
  // listener (the engine's 'scroll' event fires from this same container, so a
  // second subscription only doubled the work). The pixel offsets of both axes are
  // written straight to the row-shift element; React state changes only on a row
  // crossing. Horizontal belongs here too (#4758): scrolling sideways re-renders
  // nothing, so a position computed from `engine.scrollLeft` at render stayed where
  // the chart had been, and shell v2 scrolls to its opening window after first paint.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const onScroll = () => {
      const top = container.scrollTop;
      if (rowShiftRef.current) {
        rowShiftRef.current.style.transform = `translate(${-container.scrollLeft}px, ${-top}px)`;
      }
      setScrollRow(Math.floor(top / rowHeight));
    };
    const update = () => {
      onScroll();
      setViewportHeight(container.clientHeight);
    };
    update();

    const ro = new ResizeObserver(update);
    ro.observe(container);
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      ro.disconnect();
      container.removeEventListener('scroll', onScroll);
    };
  }, [containerRef, rowHeight]);

  // Per-task dep description strings for aria-describedby (#1371).
  const depDescriptions = useMemo(
    () => buildDepDescription(tasks, links, allTasks ?? tasks, expandedIds),
    [tasks, links, allTasks, expandedIds],
  );

  // Band per row (#2738) — the band's text equivalent for screen readers, and
  // the hover recovery path for a name the canvas had to truncate (rule 255):
  // a canvas has no `title`, so the overlay's own row node carries it.
  // Only the sprints with no rows — see emptySprintCadenceSentence for why the
  // whole cadence is deliberately NOT listed here.
  const emptyCadenceSentence = useMemo(
    () => emptySprintCadenceSentence(emptySprints ?? []),
    [emptySprints],
  );

  const sprintBandByTask = useMemo(
    () => sprintBandByTaskId(tasks, sprintBands ?? []),
    [tasks, sprintBands],
  );

  // The chart's row origin — the date ruler plus the cadence rail when one is
  // drawn (#3012). Subscribed rather than read, so the overlay's row rects move
  // with the canvas's the first time a project's sprints resolve; a silent
  // disagreement here puts the focus ring on the neighbouring row.
  const chartHeaderHeight = useChartHeaderHeight();

  // Virtualised row range — viewportHeight is reduced by fixed header band
  const overscan = OVERSCAN_ROWS * rowHeight;
  const scrollTop = scrollRow * rowHeight;
  const minY = scrollTop - overscan;
  const maxY = scrollTop + viewportHeight - chartHeaderHeight + overscan;
  const firstRow = Math.max(0, Math.floor(minY / rowHeight));
  const lastRow = Math.min(tasks.length - 1, Math.ceil(maxY / rowHeight));

  // The single roving tab stop: the focused row, or the first task before any
  // focus (#779). Under virtualization that row may not be mounted (a long
  // pointer scroll, or a filtered-out row), which would leave nothing tabbable,
  // so fall back to a row that is in view (#2210).
  const focusedIndex = focusedTaskId ? tasks.findIndex((t) => t.id === focusedTaskId) : 0;
  const tabStopIndex =
    focusedIndex >= firstRow && focusedIndex <= lastRow
      ? focusedIndex
      : // The first visible row, not the first rendered one: overscan rows are offscreen.
        Math.max(firstRow, Math.min(scrollRow, lastRow));

  // After keyboard navigation re-renders the roving tab stop, move DOM focus
  // to it. Without this the next keydown still fires on the *previous* cell
  // (whose task index it carries), so navigation stalled after a single step.
  // No dependency array: after a far jump (Home/End) the target row only
  // mounts once the container's scroll event updates the virtualized window,
  // a later render this effect must also observe.
  useEffect(() => {
    const id = pendingFocusRef.current;
    if (!id) return;
    const cell = gridRef.current?.querySelector<HTMLElement>(
      `[role="option"][data-task-id="${id}"]`,
    );
    if (cell) {
      pendingFocusRef.current = null;
      cell.focus();
    }
  });

  // Roving tabindex keyboard handler (rule 68). Row navigation is vertical
  // only: each row exposes a single option (the bar), so ArrowLeft/Right
  // have no sibling cell to move to and are deliberately left unhandled —
  // they are the nudge keys once a keyboard reschedule is active
  // (useKeyboardReschedule, document-level).
  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>, taskId: string) => {
      // While a keyboard reschedule is active the document-level handler owns
      // the keys (Left/Right nudge, Enter confirm, Escape cancel) — the grid
      // must not move its roving focus or re-select mid-reschedule.
      if (useDragStore.getState().isKeyboardMode) return;

      const moveTo = (target: Task | undefined) => {
        if (!target) return;
        setFocusedTaskId(target.id);
        // Announce the reschedule convention for reschedulable rows; stay
        // silent on summary/complete rows to avoid spamming (#1031).
        const hint = readOnly
          ? null
          : rescheduleHint(target, canEditRow(target) && authoring !== null);
        setLiveMessage(hint ?? '');
        pendingFocusRef.current = target.id;
        // Bring the row into the virtualized window (Home/End can jump far
        // outside it) and the bar into horizontal view.
        const container = containerRef.current;
        if (container) {
          const rowTop = tasks.indexOf(target) * rowHeight;
          const viewH = container.clientHeight - chartHeaderHeight;
          if (rowTop < container.scrollTop) container.scrollTop = rowTop;
          else if (rowTop + rowHeight > container.scrollTop + viewH)
            container.scrollTop = rowTop + rowHeight - viewH;
        }
        if (engine) engine.scrollToDate(target.start);
      };

      const idx = tasks.findIndex((t) => t.id === taskId);
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          moveTo(tasks[idx + 1]);
          break;
        case 'ArrowUp':
          e.preventDefault();
          moveTo(tasks[idx - 1]);
          break;
        // Home/End jump to the first/last task (#1776): single-cell rows, so
        // "row start/end" and "listbox start/end" coincide.
        case 'Home':
          e.preventDefault();
          moveTo(tasks[0]);
          break;
        case 'End':
          e.preventDefault();
          moveTo(tasks.at(-1));
          break;
        case 'Enter':
          e.preventDefault();
          handleEnterKey(e, taskId, tasks[idx], engine, authoring, canEditRow, readOnly);
          break;
        case 'r':
        case 'R':
          // 'r' starts a keyboard reschedule, unconditionally and in both modes.
          // It never needed relocating for #2784: it has been the single-key
          // alias since #2205, so the deferred question — "where do open-drawer
          // and reschedule go once Enter is reassigned?" — only ever had ONE
          // binding to rehome. Selecting hands off to useKeyboardReschedule.
          if (readOnly) break;
          e.preventDefault();
          if (engine) engine.selectTask(taskId);
          break;
        case ' ':
          // Space selects a task without rescheduling.
          e.preventDefault();
          if (engine) engine.selectTask(taskId);
          break;
      }
    },
    [tasks, engine, containerRef, rowHeight, chartHeaderHeight, authoring, canEditRow, readOnly],
  );

  /**
   * Does the Enter family belong to row creation anywhere on this surface?
   *
   * Drives the static help text and the `authoringActive` gate the reschedule
   * listener reads. Surface-wide rather than per-row because the help text is
   * one static string read once, while the *handler* still resolves per row —
   * a mixed project (some rows editable, some not) announces the authoring key
   * map and each row still enforces its own answer.
   */
  const anyRowAuthorable = authoring !== null && tasks.some((t) => canEditRow(t));

  const scales = engine?.scales ?? null;

  return (
    <>
      {/* Polite live region — names the focused row and its reschedule hint.
          Rendered as a SIBLING of the listbox below, not a child (#2618): a
          listbox may only own option/group elements, and a status role here
          tripped `aria-required-children`. `aria-live` announcement does not
          depend on DOM position inside the listbox, so moving it out costs
          nothing functionally. */}
      <span role="status" aria-live="polite" className="sr-only">
        {liveMessage}
      </span>
      {/* Static keyboard help announced when the list is entered (#1031).
          A sibling of the listbox: a listbox may own only options and groups
          (#2210). The id reference works from here.
          Wording must match the real key map (#1776): Left/Right are the nudge
          keys inside a reschedule; Up/Down navigate rows. */}
      <span id="schedule-grid-help" className="sr-only">
        Use arrow up and down to move between tasks, and Home and End to jump to the first and last
        task.{' '}
        {anyRowAuthorable ? (
          <>
            Press Enter to add a task below the focused one, Shift+Enter to add one above, and
            Command or Control plus Enter to add one underneath it. Press Alt+Enter to open the
            focused task&apos;s details.
          </>
        ) : (
          <>Press Enter to open the focused task&apos;s details.</>
        )}{' '}
        {readOnly ? (
          <>Press Space to select a task.</>
        ) : (
          <>
            On a reschedulable task, press {anyRowAuthorable ? 'R' : 'Shift+Enter or R'} to
            reschedule it with the keyboard: left and right arrow keys nudge the start date, Enter
            confirms, Escape cancels. Press Space to select a task without rescheduling.
          </>
        )}
        {emptyCadenceSentence ? ` ${emptyCadenceSentence}` : ''}
      </span>
      <div
        ref={gridRef}
        role="listbox" // dropdown-scroll-ok: sr-only accessibility tree mirroring the Gantt canvas, not a floating menu/listbox
        aria-label="Schedule chart"
        aria-describedby="schedule-grid-help"
        // Reviewed exception to the clipped-content gate (#3166). This overlay is
        // a `pointer-events: none` mirror of the canvas for the accessibility
        // tree, not a visual surface: its option nodes are positioned per row over
        // the FULL task set while the box is the canvas viewport, so it is taller
        // than its container by construction. Nothing here is "unreachable" —
        // reachability is the canvas's own scroll container, and these nodes
        // reposition with it.
        data-clip-ok="sr-only mirror of the canvas; the canvas scroller owns reachability"
        style={{
          position: 'absolute',
          inset: 0,
          pointerEvents: 'none',
          overflow: 'hidden',
        }}
      >
        {/* Rows are laid out in content space; the container's scroll offset is
            applied as a transform on this wrapper by the scroll listener. */}
        <div
          ref={rowShiftRef}
          role="presentation"
          style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
        >
          {tasks.slice(firstRow, lastRow + 1).map((task, sliceIdx) => {
            const rowIndex = firstRow + sliceIdx;
            const rowTop = rowIndex * rowHeight + chartHeaderHeight;
            const isFocused = rowIndex === tabStopIndex;

            // Bar geometry for focus ring positioning (rule 68)
            let barLeft = 0;
            let barWidth = 0;
            if (scales) {
              // A milestone's ring sits on its diamond (#4079): the end of its day
              // when it follows work, see `milestoneX`.
              barLeft = task.isMilestone
                ? milestoneX(task.start, task.milestoneAtDayEnd, scales)
                : dateToLeft(task.start, scales);
              // finish is inclusive — match the canvas bar's true (exclusive) right
              // edge so the focus ring frames the whole bar (#950). Milestones
              // (start == finish, drawn as a diamond) keep their narrow ring.
              const barRight = task.isMilestone ? barLeft : dateToRight(task.finish, scales);
              barWidth = Math.max(2, barRight - barLeft);
              // A task with no scheduled dates yields NaN from the date math; React
              // would write `left: NaN`. Collapse the focus ring to an empty box
              // instead — the row's option stays in the listbox for AT (#4961).
              if (!Number.isFinite(barLeft) || !Number.isFinite(barWidth)) {
                barLeft = 0;
                barWidth = 0;
              }
            }

            const depDesc = depDescriptions.get(task.id);
            const depDescId = depDesc ? `schedule-deps-${task.id}` : undefined;

            return (
              <div
                key={task.id}
                role="presentation"
                style={{
                  position: 'absolute',
                  top: rowTop,
                  left: 0,
                  right: 0,
                  height: rowHeight,
                  pointerEvents: isFocused ? 'auto' : 'none',
                }}
              >
                {/* aria-description is allowed on every role (ARIA 1.3); the rule's data predates it. */}
                {/* eslint-disable-next-line jsx-a11y/role-supports-aria-props */}
                <div
                  role="option"
                  data-task-id={task.id}
                  tabIndex={isFocused ? 0 : -1}
                  aria-label={buildTaskAriaLabel(
                    task,
                    sprintBandByTask.get(task.id),
                    rowModes?.get(task.id),
                  )}
                  title={sprintBandByTask.get(task.id)?.name}
                  aria-describedby={depDescId}
                  aria-description={rowFilter && rowFilterDescription(rowFilter, task.id)}
                  aria-selected={selectedTaskIds.has(task.id)}
                  aria-setsize={tasks.length}
                  aria-posinset={rowIndex + 1}
                  className="focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:ring-offset-neutral-surface rounded-control outline-none"
                  style={{
                    position: 'absolute',
                    left: barLeft,
                    top: barTopOffset,
                    width: barWidth,
                    height: BAR_HEIGHT,
                    pointerEvents: isFocused ? 'auto' : 'none',
                  }}
                  onFocus={() => setFocusedTaskId(task.id)}
                  onKeyDown={(e) => handleKeyDown(e, task.id)}
                >
                  {/* Hidden dep description read by aria-describedby when the bar is
                      focused. Inside the option so the listbox owns only options
                      (#2210); the option's aria-label keeps it out of the name. */}
                  {depDesc && (
                    <span id={depDescId} className="sr-only">
                      {depDesc}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
