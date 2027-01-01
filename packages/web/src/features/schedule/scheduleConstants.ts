/**
 * The Schedule's row model — **one** owner for a value five independent
 * subsystems have to agree on to the pixel (#2997).
 *
 * ## Why this is a live binding and not a constant
 *
 * The row is 28px on a mouse and **44px on a coarse pointer**, so the outline's
 * rows and every control in them clear the 44px touch floor (web rule 5,
 * WCAG 2.5.5). That makes row height a *runtime* value, and a runtime value has
 * to reach consumers that are not React and cannot take a hook:
 *
 * | Consumer | Reads it for |
 * |---|---|
 * | `engine/GanttHitIndex` | bar geometry and pointer hit-testing |
 * | `engine/GanttRenderer` | every painted row band, bar, arrow and sprint band |
 * | `engine/GanttEngineImpl` | canvas virtualization window, row-from-y |
 * | `ScheduleView` | scroll-to-row math, canvas total height, arrow anchors |
 * | `ScheduleAriaOverlay` | its own virtualization window and row rects |
 * | `PreviewOverlay` | drag-preview bar y |
 * | `TaskListPanel` / `TaskListRow` | the DOM row height and the reorder delta |
 *
 * The renderer and the hit index must place row *n* at the same y or bars drift
 * from their rows and taps land on the wrong task — and **nothing looks broken
 * when they disagree**, which is why a second constant is the failure mode this
 * module exists to prevent. Before #2997 `ROW_HEIGHT` was declared **three**
 * times (here, `GanttHitIndex.ts`, `GanttRenderer.ts`) with the same literal;
 * those are now re-exports of this binding, so there is exactly one place a
 * number can change.
 *
 * `export let` + a setter gives every existing `rowIndex * ROW_HEIGHT` call site
 * the current value with no signature change and no per-row function call in the
 * 60fps paint loop — an ES module export is a *live binding*, so importers read
 * through to this variable rather than copying it at import time. Two rules
 * follow from that and both are load-bearing:
 *
 * 1. **Never capture it at module scope.** `const X = ROW_HEIGHT * 2` at the top
 *    of a module freezes the fine-pointer value forever. Read it inside the
 *    function (hoisting into a `const` *within* a hot loop is fine and is what
 *    the renderer does).
 * 2. **A React consumer must subscribe, not just read.** Reading the binding
 *    during render yields the right number but will not re-render when the
 *    pointer class flips (a tablet gaining a keyboard, a hybrid laptop). Call
 *    `useRowHeight()` (`@/hooks/useRowHeight`), which subscribes to the media
 *    query *and* is the thing that writes this binding — so the DOM list and the
 *    canvas can never resolve two different heights within one commit.
 */

/** Row height on a fine pointer (mouse / trackpad). */
export const ROW_HEIGHT_FINE = 28;
/**
 * Row height on a coarse pointer. 44px is web rule 5 / WCAG 2.5.5's touch
 * minimum — the value was never in question,
 * only the plumbing.
 */
export const ROW_HEIGHT_COARSE = 44;

/** Height of a task bar. Constant across pointer classes — only its inset moves. */
export const BAR_HEIGHT = 18;

/**
 * Pure resolution: the only place the heights are chosen between.
 *
 * Two inputs, and the rule between them is **max, not either/or** — the option
 * *raises the floor*. A coarse pointer is still 44px with Comfortable rows off
 * (the touch floor is not a preference), and turning it on at a fine pointer
 * lifts 28 to 44. Expressing it as `Math.max` rather than `coarse || comfortable`
 * is what keeps that property true if a third height is ever introduced: the
 * resolved height can only ever go up, never down, as inputs are added.
 *
 * `comfortable` is optional so the ~dozen existing single-argument call sites
 * stay valid — widening the parameter list rather than every caller.
 */
export function resolveRowHeight(coarse: boolean, comfortable = false): number {
  return Math.max(
    coarse ? ROW_HEIGHT_COARSE : ROW_HEIGHT_FINE,
    comfortable ? ROW_HEIGHT_COARSE : ROW_HEIGHT_FINE,
  );
}

/**
 * Vertical inset of a bar inside its row — derived, never declared.
 *
 * At 28px this is `(28 - 18) / 2 = 5`, exactly the literal it replaces, so fine
 * pointer geometry is unchanged to the pixel. Deriving it is what keeps a 44px
 * row from painting its bar hard against the top edge with 21px of dead space
 * below: the bar stays centered at both heights.
 */
export function resolveBarTopOffset(rowHeight: number): number {
  return (rowHeight - BAR_HEIGHT) / 2;
}

function coarsePointerNow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

/**
 * The two inputs the row height resolves from, latched at module scope.
 *
 * They are latched separately because they arrive from **different places at
 * different times**: the pointer class from a media query that every consumer of
 * `useRowHeight()` re-asserts on every render, and Comfortable rows from one
 * component's persisted preference, hydrated asynchronously from localStorage.
 * Neither writer knows the other's value, so neither may pass it — each sets its
 * own input and the recomputation reads both. Collapsing these into a single
 * `syncRowMetrics(coarse, comfortable)` would make the eight components that
 * only know the pointer class clobber the preference back to `false` on every
 * render.
 */
let coarsePointerInput = coarsePointerNow();
let comfortableRowsInput = false;

/**
 * Current row height. **Live binding — do not copy into a module-scope const.**
 * SSR and jsdom (no `matchMedia`) resolve to the fine-pointer height.
 */
export let ROW_HEIGHT = resolveRowHeight(coarsePointerInput, comfortableRowsInput);

/** Current bar inset. Live binding, derived from `ROW_HEIGHT`. */
export let BAR_TOP_OFFSET = resolveBarTopOffset(ROW_HEIGHT);

/** Re-resolve both live bindings from the currently latched inputs. */
function recomputeRowMetrics(): number {
  ROW_HEIGHT = resolveRowHeight(coarsePointerInput, comfortableRowsInput);
  BAR_TOP_OFFSET = resolveBarTopOffset(ROW_HEIGHT);
  return ROW_HEIGHT;
}

/**
 * Point the row model at a pointer class. Idempotent and pure in its argument,
 * which is what makes it safe to call from `useRowHeight()` during render — two
 * calls with the same `coarse` leave the module in the same state, so a React
 * strict-mode double render, a re-render, and a media-query event are
 * indistinguishable here.
 *
 * Returns the resolved height so the caller cannot read a different number than
 * the one it just installed. Note it returns the height resolved from **both**
 * inputs, not from `coarse` alone — a caller that knows only the pointer class
 * still gets the number the canvas is painting with.
 */
export function syncRowMetrics(coarse: boolean): number {
  coarsePointerInput = coarse;
  return recomputeRowMetrics();
}

/**
 * Subscribers to the Comfortable-rows input, so a React consumer can *subscribe*
 * rather than merely read (module docstring rule 2, web rule 315c).
 *
 * The pointer class already has a subscription mechanism — the media query
 * itself, which `useIsCoarsePointer()` listens to. Comfortable rows has no
 * ambient event to listen to, so the module has to provide one; without it a
 * `TaskListRow` deep in a memoized subtree would keep rendering 28px boxes
 * around 44px canvas bands, which is precisely the invisible disagreement this
 * module exists to prevent.
 */
const comfortableRowsListeners = new Set<() => void>();

/**
 * Install the user's Comfortable-rows preference (#3019).
 *
 * Idempotent, and **silent when unchanged** — the early return is what makes it
 * safe to call from an effect that re-runs on every render of its owner without
 * scheduling a render loop through the subscribers.
 */
export function syncComfortableRows(comfortable: boolean): number {
  if (comfortableRowsInput === comfortable) return ROW_HEIGHT;
  comfortableRowsInput = comfortable;
  const resolved = recomputeRowMetrics();
  for (const listener of [...comfortableRowsListeners]) listener();
  return resolved;
}

/** The latched Comfortable-rows input. `useSyncExternalStore` snapshot. */
export function getComfortableRows(): boolean {
  return comfortableRowsInput;
}

/** Subscribe to Comfortable-rows changes. Returns the unsubscribe function. */
export function subscribeComfortableRows(listener: () => void): () => void {
  comfortableRowsListeners.add(listener);
  return () => {
    comfortableRowsListeners.delete(listener);
  };
}

/**
 * Keep the binding correct for the non-React readers even before React mounts
 * and after it unmounts. `useRowHeight()` writes the same value from the same
 * `resolveRowHeight`, so the two paths cannot disagree — this one only removes
 * the window in which the engine would be reading a stale height while React
 * has not yet committed.
 */
if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  const mq = window.matchMedia('(pointer: coarse)');
  mq.addEventListener?.('change', (e) => syncRowMetrics(e.matches));
}

/**
 * Height of the **date ruler band** — the two label rows (major + minor units)
 * `drawTimelineHeader` paints at y = 0.
 *
 * This is emphatically *not* "the y where row 0 starts". Those were the same
 * number until #3012 and `HEADER_HEIGHT` was used for both at 19+ sites, which
 * is exactly the "one constant, two meanings" shape web rule 315 is about: the
 * moment a second band is inserted between the ruler and the first row, half
 * those sites must move and half must not, and **nothing looks broken when the
 * wrong half moves** — the outline's rows simply sit a rail-height above the
 * canvas's and taps open the neighbouring task.
 *
 * Read {@link CHART_HEADER_HEIGHT} for the row origin. Read this one only when
 * you mean the ruler's own ink.
 *
 * Deliberately **not** pointer-dependent: the ruler is a label band, not a touch
 * target. Growing it would misalign nothing but would cost a coarse pointer 16px
 * of the rows it came to read.
 */
export const HEADER_HEIGHT = 28;

/**
 * Height of the **sprint cadence rail** — the strip of named sprint windows
 * directly under the date ruler (#3012, ADR-0803).
 *
 * 16px, matching the sprint-band name pill it replaces, so a sprint name renders
 * at the same size in the rail as it did in the pill. The rail is present only
 * when there is a drawable sprint window AND the "Sprint windows" display option
 * is on; otherwise the chart's geometry is byte-identical to a waterfall
 * project's, which is the property that lets this ship without a visual diff on
 * every non-agile plan.
 */
export const CADENCE_RAIL_HEIGHT = 16;

/**
 * Whether the cadence rail is currently drawn. Latched at module scope for the
 * same reason `comfortableRowsInput` is: the value arrives from one component's
 * resolved state and has to reach the non-React readers (renderer, hit index,
 * engine virtualization) that cannot take a hook.
 */
let cadenceRailInput = false;

/**
 * **The y at which row 0 starts.** Live binding — do not copy into a
 * module-scope const (web rule 315b).
 *
 * `HEADER_HEIGHT` when the cadence rail is absent, `HEADER_HEIGHT +
 * CADENCE_RAIL_HEIGHT` when it is present. Every consumer that means "the top of
 * the chart's content area" reads this: row bands, grid lines, bar tops, the
 * sprint bands, the hit index, the canvas virtualization window, the ARIA
 * overlay's row rects, the outline header's own height, and the scroll spacer.
 *
 * The three DOM readers are the ones worth naming, because a disagreement there
 * is silent rather than ugly: `TaskListHeader`'s height (or the outline's rows
 * sit the rail's height above the canvas's), `ScheduleMainArea`'s scroll spacer
 * (or the last row becomes unreachable by the rail height), and `PreviewOverlay`
 * / `MonteCarloGanttMarkers`' `top` (or the drag preview and the P50/P80 markers
 * start inside the rail).
 */
// Seeded from `resolveChartHeaderHeight()` below, not from `HEADER_HEIGHT`: a second
// name bound to the same expression is exactly what knip's `duplicates` rule rejects,
// and the resolver is the one definition of the stack order anyway.
export let CHART_HEADER_HEIGHT = 0;

/**
 * Height of the **timescale marker lane** — the strip under the ruler (and the
 * cadence rail, when drawn) that carries the Today, P80 and Target labels
 * (#4068, #4050 §5 A5). The lane is a third input to {@link CHART_HEADER_HEIGHT},
 * the same way the rail is: one owner for "where row 0 starts".
 */
export const MARKER_LANE_HEIGHT = 18;

/** Whether the marker lane is drawn; latched for the non-React readers. */
let markerLaneInput = false;

/**
 * The y at which the marker lane starts: directly under the ruler, and under the
 * cadence rail when that is drawn. Derived from the latched inputs rather than
 * from {@link CHART_HEADER_HEIGHT} so there is one definition of the stack order.
 */
export function markerLaneTop(): number {
  return HEADER_HEIGHT + (cadenceRailInput ? CADENCE_RAIL_HEIGHT : 0);
}

/** Whether the marker lane is currently drawn. */
export function getMarkerLane(): boolean {
  return markerLaneInput;
}

/**
 * Subscribers to the cadence-rail input, so a React consumer can *subscribe*
 * rather than merely read (web rule 315c).
 *
 * Same construction as `comfortableRowsListeners`, and for the same reason:
 * unlike the pointer class there is no ambient browser event to listen to, so
 * the module has to provide the notification itself. Without it `TaskListHeader`
 * would keep rendering a 28px box under a 44px canvas header the first time a
 * project's sprints load.
 */
const cadenceRailListeners = new Set<() => void>();

/**
 * Install whether the cadence rail is drawn (#3012).
 *
 * Idempotent and **silent when unchanged** — the early return is what makes it
 * safe to call from an effect that re-runs on every render of its owner without
 * scheduling a render loop through the subscribers.
 *
 * Returns the resolved chart header height so the caller cannot read a different
 * number than the one it just installed.
 */
export function syncCadenceRail(visible: boolean): number {
  if (cadenceRailInput === visible) return CHART_HEADER_HEIGHT;
  cadenceRailInput = visible;
  CHART_HEADER_HEIGHT = resolveChartHeaderHeight();
  for (const listener of [...cadenceRailListeners]) listener();
  return CHART_HEADER_HEIGHT;
}

function resolveChartHeaderHeight(): number {
  return (
    HEADER_HEIGHT +
    (cadenceRailInput ? CADENCE_RAIL_HEIGHT : 0) +
    (markerLaneInput ? MARKER_LANE_HEIGHT : 0)
  );
}

CHART_HEADER_HEIGHT = resolveChartHeaderHeight();

/**
 * Install whether the marker lane is drawn (#4068). Idempotent and silent when
 * unchanged, like {@link syncCadenceRail}; notifies the same listener set so
 * every subscriber to the header height re-reads it.
 */
export function syncMarkerLane(visible: boolean): number {
  if (markerLaneInput === visible) return CHART_HEADER_HEIGHT;
  markerLaneInput = visible;
  CHART_HEADER_HEIGHT = resolveChartHeaderHeight();
  for (const listener of [...cadenceRailListeners]) listener();
  return CHART_HEADER_HEIGHT;
}

/** `useSyncExternalStore` snapshot for the header height. */
export function getChartHeaderHeight(): number {
  return CHART_HEADER_HEIGHT;
}

/** Subscribe to cadence-rail changes. Returns the unsubscribe function. */
export function subscribeCadenceRail(listener: () => void): () => void {
  cadenceRailListeners.add(listener);
  return () => {
    cadenceRailListeners.delete(listener);
  };
}
/** WBS indent per level in pixels */
export const WBS_INDENT = 16;
/**
 * Width reserved at a row's left edge for the ⋮⋮ reorder grip (#347, #2954).
 *
 * The grip is the row's drag handle, so on a coarse pointer it is a real touch
 * target and takes the full 44px floor in both axes: this is the width, and the
 * height is the row's own (passed in, not `inset-y-0` — see `RowReorderHandle`
 * for why the border box costs a pixel).
 *
 * Nothing subtracts this from a column. The row's columns move over by
 * `resolveGripReserve()` instead, and `TaskListRow`'s `taskNameWidth` budget is
 * unrelated: it subtracts the indent, the cell's own left padding and the fold
 * toggle's `resolveRowToggleAdvance()`.
 */
export const GRIP_WIDTH_FINE = 14;
export const GRIP_WIDTH_COARSE = 44;
export function resolveGripWidth(coarse: boolean): number {
  return coarse ? GRIP_WIDTH_COARSE : GRIP_WIDTH_FINE;
}

/**
 * Horizontal space the row's columns give up so the grip has a **lane of its
 * own**, rather than a hit area laid over somebody else's control.
 *
 * The grip's full width, at **every** pointer class. A 44px target that only
 * reaches the floor by covering its neighbour has not met the floor; it has
 * moved the failure somewhere the tester will not look — and a 14px one that
 * covers its neighbour has not been made harmless by being small.
 *
 * Applied as a leading flex spacer, **not** as row padding: the grip is
 * `position: absolute; left: 0`, and an absolutely positioned child resolves
 * `left: 0` against its containing block's *padding* box — so padding would move
 * the grip along with the columns and reserve nothing.
 *
 * ## Why the fine branch was zero, and why that stopped being true (#3078)
 *
 * It returned `0` for a mouse, on the reasoning that "a 14px grip overlays the
 * row's left edge, a mouse can aim at it, and no column loses width". That was
 * correct **when it was written**: the row's left edge was empty, the ⇤/⇥
 * nudges lived inside the WBS cell behind that cell's own padding, and the only
 * thing under the grip was blank space.
 *
 * #3026 moved the nudges out of the WBS cell into a lane of their own at the
 * row's left edge — which is where the grip had been parked precisely because
 * nothing was there. Neither change is wrong alone; together they put a
 * `z-10 absolute left-0` 14px grip directly on top of a 16px ⇤ outdent button,
 * covering all but 2px of it. It also *takes the clicks* — the grip's
 * `onPointerDown` starts a drag — so the ⇤ was unreachable by pointer on the
 * surface whose entire justification is that restructuring must not be
 * keyboard-only knowledge.
 *
 * That was true **at rest**, not only on hover: `opacity-0` hides a control
 * from the eye and not from `elementFromPoint`, and the nudges are never hidden
 * at all (`opacity-[0.32]`, brightening on `group-hover` / `focus-within`). So
 * the user saw a dim ⇤, clicked it, and got a drag with nothing on screen to
 * explain why. Selection is the state worth testing because it **pins** the
 * grip at full strength — clicking a row to work on it satisfies
 * `group-focus-within` for as long as the row stays selected.
 *
 * The design says each of these controls gets its own lane, and rule 328's
 * corollary says to **pay the honest width for a pair of 44px targets rather
 * than letting one cover the other** — scoped, in its own words, to the
 * coarse-pointer half (`design_handoff_trueppm_v4/README.md` "Reading
 * structure"). Rule 406 extends it: two controls overlap at 14px exactly as
 * they do at 44px, and nothing in the 44 was doing the work. So the reserve now
 * follows `resolveGripWidth` at both pointer classes, and the fine-pointer
 * outline pays 14px for the grip it has always drawn there.
 *
 * The counter-argument that kept it at zero — the Timeline's ~268px outline is
 * narrow and 14px is 5% of it — is real but does not survive being priced
 * against the alternative, which is not "a tidier row" but a control that
 * cannot be clicked. The lever for a narrow outline is which columns are shown
 * (Display ▸ Columns), not overlapping two controls and hoping the pointer
 * lands in the 2px seam.
 *
 * No column pays the 14px in the ordinary case: the lanes are ADDED to the
 * panel's width (`resolveOutlineLeftReserve`) and subtracted from nothing, so
 * the bar track absorbs it. Two places it does bite, both pre-existing
 * conditions this widens rather than creates, and both left alone deliberately:
 *
 * - At the narrow-pane floor the outline's box floor is
 *   `MIN_OUTLINE_WIDTH + resolveOutlineLeftReserve(...)` (#3565), so the lanes are
 *   never paid out of the name column. The bar track yields instead:
 *   `MIN_BAR_TRACK` is a soft target and can fall below 320px at narrow panes.
 * - At 1440px with all ten columns shown, the summed outline no longer fits and
 *   the rightmost column clips. That margin was already exactly zero on main:
 *   `schedule-float-columns.spec.ts` documents "18px to spare", which was
 *   measured when this lane held two controls, and #3257's ◆ spent all of it.
 */
export function resolveGripReserve(coarse: boolean): number {
  return resolveGripWidth(coarse);
}

/**
 * The outline's grip lane, given the pointer class AND whether the outline can
 * be authored at all (#2960).
 *
 * A viewer has no grip (web rule 302 makes the apparatus absent, not disabled),
 * so it must not give up 44px of its name column to a control that is not
 * rendered. That rule was already correct inside `TaskListPanel`, but the lane
 * is *not* subtracted from any column and *is* rendered inside the panel's
 * fixed-width box — so the panel's own `width` has to carry it too, and the
 * overlay offsets that position the legend and the unscheduled gutter have to
 * agree. Three readers, one rule: at the Timeline's ~268px outline a 44px
 * disagreement is a fifth of the name column, where at the Grid's ~600px it was
 * merely untidy.
 */
export function resolveOutlineGripReserve(coarse: boolean, authorable: boolean): number {
  return authorable ? resolveGripReserve(coarse) : 0;
}

/**
 * The structural-nudge pair — ⇤ outdent / ⇥ indent — and the lane it lives in
 * (#3026).
 *
 * ## Why the pair needs a lane of its own
 *
 * The buttons shipped *inside* the WBS cell, and that cell is conditional on
 * `visible.wbs` — a Display ▸ Columns preference. Turning off a column that has
 * nothing to do with restructuring therefore deleted indent and outdent from
 * every row, leaving the right-click menu as the only pointer route and
 * reinstating exactly the discoverability problem the design placed them there
 * to solve. A control's existence must not be a side effect of somebody else's
 * column choice, so the pair gets its own lane on the same model as the ⋮⋮ grip
 * (`resolveGripReserve` above): reserved by the panel, rendered by the header
 * and by every row, subtracted from no column.
 *
 * The lane sits immediately to the LEFT of where the WBS column draws, which
 * keeps two design constraints true at once: the pair is still adjacent to the
 * WBS number when that column is shown (the depth is stated right beside the
 * control that changes it), and it stays at the row's left edge — far from
 * delete, which sits alone at the far right. A structural nudge and a
 * destructive act must not be neighbours, so "free it from the WBS column" is
 * never solved by moving it rightward toward the other controls.
 *
 * ## Why the coarse size is 44 and where the 44 comes from
 *
 * The coarse nudge size is `ROW_HEIGHT_COARSE`, not a second literal `44`. That is
 * web rule 315 taken literally: the row-height owner is the only place the touch
 * floor is written down, and a control sized to it should say so rather than
 * agree with it by luck.
 *
 * Note it keys on the **pointer class**, not on the resolved `ROW_HEIGHT`, which
 * since #3019 can also reach 44 from the Comfortable-rows preference at a fine
 * pointer. That is deliberate parity with `resolveGripWidth` rather than a
 * separate judgement: Comfortable rows currently raises the row without raising
 * the row's controls, and whether it should is one decision across the grip, this
 * pair and the insert `+` — not a divergence introduced here. `resolveNudgeSize`
 * takes the same argument as `resolveGripWidth` so the two cannot drift apart
 * while that stays true. The buttons were `w-4 h-4` and did not
 * grow at all on a coarse pointer — 16px targets inside a 44px row, on the one
 * surface whose stated reason to exist is that restructuring must not be
 * keyboard-only knowledge, for a user (tablet) who has no keyboard.
 *
 * The cluster is three targets — ⇤, ⇥ and the ◆ milestone toggle (#3257) — so
 * the lane is three of them plus the gaps between: 52px on a mouse, 136px on a
 * finger. That width is the honest cost of the floor: #2997 already recorded
 * that a 44px target which only reaches the floor by covering its neighbour has
 * not met the floor, it has moved the failure somewhere the tester will not
 * look. The third button widened the reserve rather than sharing the pair's
 * lane for the same reason: #3077 is an open overlap in the 4px between this
 * lane and the insert `+`, and a control squeezed into that space would have
 * been the same defect with a third participant.
 */
export const NUDGE_SIZE_FINE = 16;

/** Gap between adjacent nudges. `gap-0.5` in the markup this replaces. */
export const NUDGE_GAP = 2;

/**
 * How many controls the row cluster holds: outdent, indent, milestone. The
 * coach bar teaches the cluster as `+ ⇤ ⇥ ◆` and `scheduleTeachingChords`
 * checks that every glyph it names resolves to a rendered control, so a fourth
 * button changes this constant AND the bar's line, or the guard fails.
 */
export const NUDGE_COUNT = 3;

/** Edge length of ONE nudge button. Square, so this is both width and height. */
export function resolveNudgeSize(coarse: boolean): number {
  return coarse ? ROW_HEIGHT_COARSE : NUDGE_SIZE_FINE;
}

/**
 * The outline's fold toggle (#5656). It was a 16px button around an 8px SVG,
 * below the 24px WCAG 2.5.8 floor, and it did not grow on a coarse pointer.
 *
 * The button reaches `resolveRowTogglePull()` px back into the task cell's 8px
 * left padding, so on a mouse the triangle stays centered where it was (indent
 * origin + 8). A row with no children draws a spacer of
 * `resolveRowToggleAdvance()` so names at one depth stay aligned.
 */
export const ROW_TOGGLE_SIZE_FINE = 24;

/** Edge length of the square fold toggle. */
export function resolveRowToggleSize(coarse: boolean): number {
  return coarse ? ROW_HEIGHT_COARSE : ROW_TOGGLE_SIZE_FINE;
}

/** How far the toggle extends left of the indent origin, into the cell padding. */
export function resolveRowTogglePull(coarse: boolean): number {
  return coarse ? 8 : 4;
}

/** Horizontal space the toggle (or a leaf row's spacer) takes in the name cell. */
export function resolveRowToggleAdvance(coarse: boolean): number {
  return resolveRowToggleSize(coarse) - resolveRowTogglePull(coarse);
}

/**
 * Square SVG edge for the triangle. The path fills 7x10 of a 12-unit box, so
 * this draws about 7x10px on a mouse and 8x12px on a finger.
 */
export function resolveRowToggleGlyphSize(coarse: boolean): number {
  return coarse ? 14 : 12;
}

/** Width of the lane holding every nudge plus the gaps between them. */
export function resolveNudgeLaneWidth(coarse: boolean): number {
  return NUDGE_COUNT * resolveNudgeSize(coarse) + (NUDGE_COUNT - 1) * NUDGE_GAP;
}

/**
 * The outline's nudge lane, given the pointer class AND whether the outline can
 * be authored at all.
 *
 * Same gate and same reasoning as `resolveOutlineGripReserve`: a viewer never
 * sees indent/outdent (web rule 302 makes the apparatus absent, not disabled),
 * so a viewer's rows must not give up the lane's width to reserve room for
 * controls that are not rendered.
 */
export function resolveOutlineNudgeReserve(coarse: boolean, authorable: boolean): number {
  return authorable ? resolveNudgeLaneWidth(coarse) : 0;
}

/**
 * Everything the outline reserves at a row's left edge before its first column.
 *
 * The grip lane, the nudge lane, and whatever the insert `+` needs beyond the WBS
 * column (`resolveOutlineInsertReserve`; `wbsWidth` is null when that column is
 * hidden, and is required so no reader can forget it). This is the number the panel's own `width`
 * must carry, the number the pending and draft rows must space by, and the
 * number the drop indicator insets by — anything that positions against "where
 * the columns start" reads this rather than adding the lanes itself, so a reader
 * that learns about one lane and not the others cannot exist.
 */
export function resolveOutlineLeftReserve(
  coarse: boolean,
  authorable: boolean,
  wbsWidth: number | null,
): number {
  return (
    resolveOutlineGripReserve(coarse, authorable) +
    resolveOutlineNudgeReserve(coarse, authorable) +
    resolveOutlineInsertReserve(coarse, authorable, wbsWidth)
  );
}

/**
 * Visible breathing room between the nudge lane and the insert `+` disc.
 *
 * 12, not the 4 it shipped as (#3077). The disc straddles the row boundary, so
 * it sits half over the NEXT row, level with that row's indent/outdent/milestone
 * nudges; a first-level child has no `(level - 1) * 12` depth term to add, so
 * this constant is its entire clearance. 4px measured non-overlapping in a
 * browser and read as touching. 12px keeps >= 8px of daylight (asserted in
 * `e2e/schedule-insert-lane-gap.spec.ts`) and, being only the disc's own offset,
 * costs the row no chrome.
 */
export const INSERT_LANE_GAP = 12;

/**
 * The row-edge insert `+` — the disc you see and the box the browser hits
 * (#3029).
 *
 * ## Two sizes, because the mark and the target are not the same thing
 *
 * The `+` sits **on the row boundary**, half above it and half below, and it is
 * the design's first insert affordance: *"inserts directly below that row, at
 * its depth"*. That position is why the visible disc cannot simply grow to the
 * touch floor — a 44px circle straddling a 44px row line would cover the name
 * cell of the rows on both sides of it. So the disc stays a 16px mark and the
 * target is a `before:` box drawn around it, which the browser hit-tests and
 * nobody sees.
 *
 * ## Why the coarse box is `ROW_HEIGHT_COARSE` and not a literal 44
 *
 * This is web rule 315 applied to the last control on the row that was still
 * writing its own number. The box was `before:-inset-3.5` — a Tailwind literal
 * meaning 14px, chosen because `16 + 2 × 14` happens to be 44. That is the
 * "agree by luck" arrangement rule 315 exists to forbid: it is not derived from
 * the row model, so if the touch floor ever moves the row grows and this target
 * silently does not, with no visual symptom at all. The box is now
 * `ROW_HEIGHT_COARSE` itself, the same route the nudges take (#3026),
 * and the inset is arithmetic on top of it rather than a second declaration.
 *
 * ## Why the box is coarse-only — the decision, so it is not re-litigated
 *
 * On a fine pointer the disc is **hover-revealed**
 * (`opacity-0 group-hover:opacity-100`), so a 44px `z-10` box around it would be
 * an *unseen* target lying over the row's name cell — the cell that takes inline
 * rename and F2. A planner clicking to rename a row would sometimes insert one
 * instead. A large invisible target is worse than a small visible one, so the
 * fine-pointer disc keeps its 16px box and no `before:` box is drawn there at
 * all. That holds with **Comfortable rows** on as well (#3019 raises the row to
 * 44 at a fine pointer): the preference raises reading density, and it does not
 * make the disc visible, so the hazard is unchanged. Options considered and not
 * taken: growing the visible disc without the hit box (cosmetic only), and
 * making the disc permanently visible under Comfortable rows so both could grow
 * (costs a `+` on every row, which the design deliberately kept to hover on a
 * mouse). Revisit only if the disc stops being hover-revealed.
 *
 * ## The clearance consequence
 *
 * The box is what has to clear the nudge lane, and offsetting the *disc* by a
 * visual gap alone is not enough — it leaves the invisible box overlapping the
 * indent button by `INSERT_TAP_INSET_COARSE - INSERT_LANE_GAP` (10px, over the
 * button's bottom-right corner). That is two 44px targets on the same pixels:
 * precisely the collision the lane was added to prevent, arriving from the other
 * direction and with no visual symptom whatsoever.
 *
 * Verified by hit-testing rather than by arithmetic: `document.elementFromPoint`
 * inside the overlap returns the `+`, not the nudge. jsdom computes no
 * pseudo-element geometry, so a unit test can only assert the *clearance*
 * property — one that restates this formula agrees with the bug. The browser
 * assertion is in `e2e/schedule-coarse-row-height.spec.ts`.
 */
export const INSERT_DISC_SIZE = 16;

/**
 * How far the tap box reaches PAST the disc's border box on each side, on a
 * coarse pointer. Derived: `(44 - 16) / 2 = 14`.
 *
 * This is the number `resolveInsertLaneGap` clears the nudge lane by, and it is
 * measured from the disc's **border** box because that is the edge the lane sees.
 *
 * ## Why the box is sized, not inset — the two pixels nothing could see
 *
 * The shipped class was `before:-inset-3.5`, and `16 + 2 × 14 = 44` is the
 * arithmetic that made it look right. It was wrong in the browser: an absolutely
 * positioned pseudo-element resolves `inset` against its containing block, which
 * is the button's **padding** box, and the disc carries a 1px `border` inside its
 * 16px border box under Preflight's `border-box` sizing. So the padding box is
 * 14px, the pseudo measured `14 + 28 = 42`, and the row-edge `+` sat two pixels
 * under the touch floor for its whole life while every unit test agreed it was
 * fine — jsdom renders no pseudo-element geometry, so nothing in the vitest tree
 * *can* see this, and a browser assertion is the only instrument that reads it.
 *
 * The fix is rule 315's own corollary, stated there for `inset-y-0`: **size a
 * target from an explicit height, not from insets.** The box is now
 * `ROW_HEIGHT_COARSE` square and centered on the disc, so it is immune to
 * the border, to any future padding, and to the disc's size — where the inset
 * form silently subtracted whichever of those changed.
 */
export const INSERT_TAP_INSET_COARSE = (ROW_HEIGHT_COARSE - INSERT_DISC_SIZE) / 2;

/** Edge length of the `+`'s hit box. Square, so this is both width and height. */
export function resolveInsertTapSize(coarse: boolean): number {
  return coarse ? ROW_HEIGHT_COARSE : INSERT_DISC_SIZE;
}

/**
 * Gap from the nudge lane's right edge to the insert `+` disc.
 *
 * On a coarse pointer the tap box's left overhang is the gap: the box starts where
 * the nudge lane ends, and the disc still shows 14px of daylight. Adding the
 * visible gutter on top would cost 12px of the lane below for nothing. On a fine
 * pointer no `before:` box is drawn, so the gutter alone is the gap.
 */
export function resolveInsertLaneGap(coarse: boolean): number {
  return coarse ? INSERT_TAP_INSET_COARSE : INSERT_LANE_GAP;
}

/** Left padding of the task cell before any indent. */
export const TASK_CELL_PAD_LEFT = 8;

/** How far the `+` steps right per outline level, while its lane has room. */
export const INSERT_DEPTH_STEP = 12;

/**
 * Width from the nudge lane's right edge that the `+`'s hit box needs at level 1,
 * measured to the left edge of a level-1 fold toggle: the leftmost toggle there is.
 */
function insertLaneWidth(coarse: boolean): number {
  const hitRight = coarse
    ? resolveInsertLaneGap(true) + INSERT_DISC_SIZE + INSERT_TAP_INSET_COARSE
    : resolveInsertLaneGap(false) + INSERT_DISC_SIZE;
  return hitRight - (TASK_CELL_PAD_LEFT - resolveRowTogglePull(coarse));
}

/** The WBS column's width, or null while it is hidden: the insert lane's input. */
export function shownWbsWidth(
  visible: { readonly wbs: boolean },
  widths: { readonly wbs: number },
): number | null {
  return visible.wbs ? widths.wbs : null;
}

/**
 * Width the row reserves for the insert `+`, so its hit box never lies on a fold
 * toggle (#5660).
 *
 * The `+` straddles the row boundary, so it can meet its own row's toggle and the
 * next row's, and the next row can be a level-1 phase under a level-5 row. Only a
 * horizontal lane that ends before the leftmost toggle separates them; a z-order
 * change moves the overlap to the other control. The WBS column holds nothing to
 * press, so it is that lane while it is shown and this returns what it lacks
 * (nothing, at its default width). With the column hidden the row pays for the lane.
 *
 * @param wbsWidth The WBS column's width, or null when it is hidden.
 */
export function resolveOutlineInsertReserve(
  coarse: boolean,
  authorable: boolean,
  wbsWidth: number | null,
): number {
  return authorable ? Math.max(0, insertLaneWidth(coarse) - (wbsWidth ?? 0)) : 0;
}

/**
 * Left offset of the `+` disc from the nudge lane's right edge.
 *
 * It steps with the row's depth, because the new row lands at that depth, and stops
 * where another step would put its hit box on a level-1 toggle.
 */
export function resolveInsertOffset(
  coarse: boolean,
  level: number,
  wbsWidth: number | null,
): number {
  const room = Math.max(0, (wbsWidth ?? 0) - insertLaneWidth(coarse));
  return resolveInsertLaneGap(coarse) + Math.min((level - 1) * INSERT_DEPTH_STEP, room);
}

/**
 * Edge length of ONE `d` / `h` segment in the Duration cell's unit picker
 * (#3212).
 *
 * ## Why a control in the drawer reads the Schedule's row model
 *
 * The picker shipped as `h-7 w-8` — 28x32px, with no coarse branch at all, so it
 * was 28px tall on a tablet exactly as on a mouse. That is two separate rule
 * breaches wearing one class string. The obvious one is web rule 5 / WCAG 2.5.5:
 * 28px is under the 44px touch floor, and this is the *only* pointer route to
 * switching a task between days and hours. The one that made it survive is rule
 * 315(a): `h-7` is a **second declaration** of a number the row-height owner
 * already holds. `ROW_HEIGHT_FINE` is 28 and `ROW_HEIGHT_COARSE` is 44 — the
 * picker was agreeing with the fine value by luck and could not follow the
 * coarse one, because a Tailwind class is a static string and cannot vary at
 * runtime.
 *
 * So the sizes read `ROW_HEIGHT_COARSE` directly rather than declaring fresh
 * literals or second names for it (the nudges #3026, the insert tap box #3029): the
 * touch floor is written down once, here, and every control that meets it says
 * where it got the number.
 *
 * ## Square, where the shipped control was 28x32
 *
 * A radio in this group holds one glyph. The 32px width was a `w-8` chosen for
 * looks, unrelated to anything, and keeping it would have meant a second
 * resolver for an axis with no rule behind it — the shape rule 315 is about. One
 * edge length in both axes also means the coarse value satisfies the floor on
 * *both* axes by construction rather than by two independent checks, and it
 * narrows the fine-pointer group from 66px to 58px, which is slack the Duration
 * cell can use (see below).
 *
 * ## The fit constraint, which is real and thin
 *
 * The picker lives in the drawer's vitals strip, a `grid-cols-4` in a 540px
 * panel. The Duration cell's track is ~126px and its content box ~97px after the
 * cell's own `px-3.5` and the grid's `border-r`. At 44px the group is
 * `2 × 44 + 2 × 1px border = 90px`, so it fits with ~7px to spare — measured in
 * `e2e/duration-drawer-edit.spec.ts`, not asserted from this arithmetic. #3211 is
 * the issue that exists because this cell's width was reasoned about rather than
 * measured, so the margin being thin is exactly why the browser assertion is
 * mandatory rather than nice to have.
 *
 * That measurement found a second layout the arithmetic never mentioned. Below
 * `md` the drawer is the 85vh bottom sheet, the strip is 356px, and four tracks
 * left the cell a 60px content box — which the *old* 66px picker already
 * overflowed by 6px and the new one would have overflowed by 30, putting a
 * touch-target fix on the tablet and a layout regression on the phone. The strip
 * is two-up below `md` as part of this change (`TaskScheduleStrip`), giving the
 * sheet a 149px content box. Nothing at or above `md` moved.
 *
 * Keyed on the **pointer class**, not on the resolved `ROW_HEIGHT` — deliberate
 * parity with `resolveNudgeSize` and `resolveGripWidth`. Comfortable rows (#3019)
 * raises the row without raising the row's controls, and whether it should is one
 * decision across the grip, the nudges, the insert `+` and this picker rather
 * than a divergence introduced here.
 */
/** Edge length of ONE unit segment. Square, so this is both width and height. */
export function resolveUnitSegmentSize(coarse: boolean): number {
  return coarse ? ROW_HEIGHT_COARSE : ROW_HEIGHT_FINE;
}
