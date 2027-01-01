import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  drawDependencyArrows,
  prepareDependencyLayout,
  paintDependencyLayout,
  drawSummaryBar,
  drawActualDateBar,
  drawScheduleVarianceBadge,
  drawTimelineHeader,
  drawRowBands,
  resetTextMeasureCache,
  resetLabelPlacement,
  drawGridLines,
  isNonWorkingDay,
  drawTodayLine,
  drawMilestone,
  drawDragShadow,
  drawResizeIndicator,
  MILESTONE_SIZE,
  GHOST_BAR_HEIGHT,
  BAR_HEIGHT,
  BAR_TOP_OFFSET,
  ROW_HEIGHT,
  MERGE_HALO_RADIUS,
  MERGE_DOT_RADIUS,
  COLOR,
  drawSprintBands,
  drawCadenceRail,
  sprintBandFadeAlpha,
  SPRINT_BAND_FADE_MS,
  canvasFont,
  chipFont,
  headerFont,
  refreshFontScale,
  getFontScale,
  setRendererRowModes,
  SUMMARY_BAR_HEIGHT,
  getLastObstacleBoxCount,
  getLastPendingPathCount,
  getLastPendingJunctionCount,
  getLastFSGroupsEvaluated,
  makeDepPaintContext,
} from './GanttRenderer';
import {
  buildScaleData,
  buildScaleDataFromPxPerDay,
  dateToLeft,
  dateToRight,
} from './GanttScaleData';
import { CADENCE_RAIL_HEIGHT, HEADER_HEIGHT } from '../scheduleConstants';
import type { Task } from '@/types';
import type { CadenceSegment, SprintBand } from '../sprintBands';

// Text widths are memoized per (font, text) across calls (#1539); tests that
// stub measureText differently must not inherit a prior test's cached widths.
beforeEach(() => {
  resetTextMeasureCache();
  resetLabelPlacement();
});

function makeCtxSpy() {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const record = (name: string) =>
    vi.fn((...args: unknown[]) => {
      calls.push({ name, args });
    });
  let _strokeStyle = '';
  let _fillStyle = '';
  let _font = '';
  // The `font` in effect at each fillText: lets a draw-level test prove WHICH font
  // a call site selected, not just what the font helper returns.
  const textFonts: Array<{ text: unknown; font: string }> = [];
  const ctx = {
    save: record('save'),
    restore: record('restore'),
    translate: record('translate'),
    rotate: record('rotate'),
    beginPath: record('beginPath'),
    moveTo: record('moveTo'),
    lineTo: record('lineTo'),
    rect: record('rect'),
    roundRect: record('roundRect'),
    arc: record('arc'),
    fill: record('fill'),
    stroke: record('stroke'),
    fillRect: record('fillRect'),
    fillText: vi.fn((...args: unknown[]) => {
      calls.push({ name: 'fillText', args });
      textFonts.push({ text: args[0], font: _font });
    }),
    strokeText: record('strokeText'),
    measureText: vi.fn(() => ({ width: 20 })),
    setLineDash: record('setLineDash'),
    set fillStyle(v: string) {
      _fillStyle = v;
      calls.push({ name: 'fillStyle', args: [v] });
    },
    get fillStyle() {
      return _fillStyle;
    },
    set strokeStyle(v: string) {
      _strokeStyle = v;
      calls.push({ name: 'strokeStyle', args: [v] });
    },
    get strokeStyle() {
      return _strokeStyle;
    },
    set lineWidth(v: number) {
      calls.push({ name: 'lineWidth', args: [v] });
    },
    set globalAlpha(v: number) {
      calls.push({ name: 'globalAlpha', args: [v] });
    },
    set lineCap(_v: string) {},
    set textBaseline(_v: string) {},
    set font(v: string) {
      _font = v;
    },
    get font() {
      return _font;
    },
    clip: record('clip'),
  } as unknown as CanvasRenderingContext2D;
  return { ctx, calls, textFonts };
}

const SUMMARY_TASK: Task = {
  id: 's1',
  name: 'Rollup',
  start: '2026-04-06',
  // PM-committed; without plannedStart the drawSummaryBar gate (#332)
  // suppresses the bar entirely.
  plannedStart: '2026-04-06',
  finish: '2026-04-10',
  duration: 5,
  progress: 0,
  isSummary: true,
  isMilestone: false,
  isCritical: false,
  parentId: null,
  wbs: '1',
} as unknown as Task;

describe('drawSummaryBar — diamond end-caps (#71)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');

  it('renders diamond end-caps at both the start and finish x-coordinates', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, SUMMARY_TASK, 0, scales, 0, false);

    const translates = calls.filter((c) => c.name === 'translate');
    const rotates = calls.filter((c) => c.name === 'rotate');

    // Two diamond caps → two translate+rotate pairs
    expect(translates.length).toBe(2);
    expect(rotates.length).toBe(2);
    for (const r of rotates) expect(r.args[0]).toBeCloseTo(Math.PI / 4);

    const expectedLeft = dateToLeft(SUMMARY_TASK.start, scales);
    // finish is inclusive — the right endcap sits at the exclusive bar edge (#950).
    const expectedRight = dateToRight(SUMMARY_TASK.finish, scales);
    const xs = translates.map((t) => t.args[0] as number).sort((a, b) => a - b);
    expect(xs[0]).toBeCloseTo(expectedLeft);
    expect(xs[1]).toBeCloseTo(expectedRight);
  });

  it('diamond cap is a MILESTONE_SIZE square drawn from (-half, -half)', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, SUMMARY_TASK, 0, scales, 0, false);

    // Look for rect calls matching milestone geometry (not the roundRect body)
    const rects = calls.filter((c) => c.name === 'rect');
    expect(rects.length).toBe(2);
    for (const r of rects) {
      expect(r.args[0]).toBe(-MILESTONE_SIZE / 2);
      expect(r.args[1]).toBe(-MILESTONE_SIZE / 2);
      expect(r.args[2]).toBe(MILESTONE_SIZE);
      expect(r.args[3]).toBe(MILESTONE_SIZE);
    }
  });

  it('no bracket-tail fillRects remain (regression guard)', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, SUMMARY_TASK, 0, scales, 0, false);
    expect(calls.filter((c) => c.name === 'fillRect').length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// drawActualDateBar
// ---------------------------------------------------------------------------

const SCALES = buildScaleData('week', '2026-04-01', '2026-05-01');

function makeActualTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    name: 'Task',
    start: '2026-04-06',
    finish: '2026-04-10',
    duration: 5,
    progress: 50,
    isSummary: false,
    isMilestone: false,
    isCritical: false,
    parentId: null,
    wbs: '1',
    isComplete: false,
    status: 'IN_PROGRESS',
    assignees: [],
    actualStart: '2026-04-06',
    actualFinish: '2026-04-11',
    scheduleVarianceDays: 1,
    ...overrides,
  } as Task;
}

describe('drawActualDateBar (#80)', () => {
  it('draws a dashed stroke for a task with actual dates', () => {
    const task = makeActualTask();
    const { ctx, calls } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);

    expect(calls.filter((c) => c.name === 'stroke').length).toBeGreaterThan(0);
    // setLineDash called with a non-empty pattern (dashed line)
    const dashCalls = calls.filter((c) => c.name === 'setLineDash');
    expect(dashCalls.length).toBeGreaterThanOrEqual(2); // set + reset
    expect(dashCalls[0].args[0]).not.toEqual([]); // first call sets a pattern
  });

  it('positions the bar below the planned bar (barTop + BAR_HEIGHT + 1)', () => {
    const task = makeActualTask();
    const { calls } = makeCtxSpy();
    const { ctx } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);

    const expectedTop =
      0 * ROW_HEIGHT + HEADER_HEIGHT + BAR_TOP_OFFSET + BAR_HEIGHT + 1 + GHOST_BAR_HEIGHT / 2;
    // moveTo should be called with y = expectedTop
    const moveToCall = calls.find((c) => c.name === 'moveTo');
    // We can't observe y from the outer ctx since we used a different ctx above.
    // Instead, call again with the recording ctx.
    const { ctx: ctx2, calls: calls2 } = makeCtxSpy();
    drawActualDateBar(ctx2, task, 0, SCALES, 0);
    const moveTo = calls2.find((c) => c.name === 'moveTo');
    expect(moveTo).toBeDefined();
    expect(moveTo!.args[1]).toBeCloseTo(expectedTop);
    void moveToCall; // suppress unused var warning
  });

  it('uses barCritical color for late tasks (variance > 0)', () => {
    const task = makeActualTask({ scheduleVarianceDays: 3 });
    const { ctx, calls } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);
    const colorCalls = calls.filter((c) => c.name === 'strokeStyle');
    expect(colorCalls.some((c) => c.args[0] === COLOR.barCritical)).toBe(true);
  });

  it('uses barComplete color for early tasks (variance < 0)', () => {
    const task = makeActualTask({ scheduleVarianceDays: -2 });
    const { ctx, calls } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);
    const colorCalls = calls.filter((c) => c.name === 'strokeStyle');
    expect(colorCalls.some((c) => c.args[0] === COLOR.barComplete)).toBe(true);
  });

  it('uses ghostBorder color for in-progress tasks (variance null)', () => {
    const task = makeActualTask({ scheduleVarianceDays: null, actualFinish: undefined });
    const { ctx, calls } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);
    const colorCalls = calls.filter((c) => c.name === 'strokeStyle');
    expect(colorCalls.some((c) => c.args[0] === COLOR.ghostBorder)).toBe(true);
  });

  it('does nothing when no actualStart or actualFinish', () => {
    const task = makeActualTask({ actualStart: undefined, actualFinish: undefined });
    const { ctx, calls } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);
    expect(calls.filter((c) => c.name === 'stroke').length).toBe(0);
  });
});

describe('drawScheduleVarianceBadge (#80)', () => {
  const VIEWPORT_W = 2000;

  it('renders a text badge for a late task', () => {
    const task = makeActualTask({ scheduleVarianceDays: 3 });
    const { ctx, calls } = makeCtxSpy();
    drawScheduleVarianceBadge(ctx, task, 0, SCALES, 0, VIEWPORT_W);
    const textCalls = calls.filter((c) => c.name === 'fillText');
    expect(textCalls.length).toBeGreaterThan(0);
    expect(String(textCalls[0].args[0])).toBe('+3d');
  });

  it('renders a text badge for an early task', () => {
    const task = makeActualTask({ scheduleVarianceDays: -2 });
    const { ctx, calls } = makeCtxSpy();
    drawScheduleVarianceBadge(ctx, task, 0, SCALES, 0, VIEWPORT_W);
    const textCalls = calls.filter((c) => c.name === 'fillText');
    expect(String(textCalls[0].args[0])).toBe('-2d');
  });

  it('does nothing when variance is 0', () => {
    const task = makeActualTask({ scheduleVarianceDays: 0 });
    const { ctx, calls } = makeCtxSpy();
    drawScheduleVarianceBadge(ctx, task, 0, SCALES, 0, VIEWPORT_W);
    expect(calls.filter((c) => c.name === 'fillText').length).toBe(0);
  });

  it('does nothing when variance is null', () => {
    const task = makeActualTask({ scheduleVarianceDays: null });
    const { ctx, calls } = makeCtxSpy();
    drawScheduleVarianceBadge(ctx, task, 0, SCALES, 0, VIEWPORT_W);
    expect(calls.filter((c) => c.name === 'fillText').length).toBe(0);
  });

  it('does nothing when bar is off-screen to the right', () => {
    const task = makeActualTask({ scheduleVarianceDays: 3 });
    const { ctx, calls } = makeCtxSpy();
    // Pass viewport width of 1 — bar right edge will be > 1
    drawScheduleVarianceBadge(ctx, task, 0, SCALES, 0, 1);
    expect(calls.filter((c) => c.name === 'fillText').length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// drawTimelineHeader — sticky label (#96)
// ---------------------------------------------------------------------------

describe('drawTimelineHeader — sticky label (#96)', () => {
  // Project: Apr 1–May 1. Scale at 'month' zoom adds trailing buffer well past May.
  // Minor unit = month, major unit = year.
  const scales = buildScaleData('month', '2026-04-01', '2026-05-01');
  const CANVAS_W = 800;

  it('renders a fillText call when scrollLeft=0 (no scroll)', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, scales, 0, CANVAS_W);
    expect(calls.filter((c) => c.name === 'fillText').length).toBeGreaterThan(0);
  });

  it('still renders fillText when scrolled past the first unit boundary (sticky label)', () => {
    // Scroll far right so the current major unit (year) started before the viewport.
    // Before the fix, the label x was negative → invisible.
    const scrollLeft = scales.totalWidth - CANVAS_W;
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, scales, scrollLeft, CANVAS_W);
    const textCalls = calls.filter((c) => c.name === 'fillText');
    expect(textCalls.length).toBeGreaterThan(0);
  });

  it('pins label x to ≥ 4 when cell starts off-screen left', () => {
    // Scroll to the very end so every major and minor unit has started before viewport.
    const scrollLeft = scales.totalWidth - CANVAS_W;
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, scales, scrollLeft, CANVAS_W);
    const textCalls = calls.filter((c) => c.name === 'fillText');
    // Every visible label must have x ≥ 4 (pinned) — never negative.
    for (const call of textCalls) {
      expect(call.args[1] as number).toBeGreaterThanOrEqual(4);
    }
  });
});

// ---------------------------------------------------------------------------
// drawTimelineHeader — fiscal quarter tiers (#755)
// ---------------------------------------------------------------------------

describe('drawTimelineHeader — fiscal quarters (#755)', () => {
  // Quarter zoom across an April-fiscal-year boundary: Mar 2026 → Feb 2027.
  const scales = buildScaleData('quarter', '2026-03-01', '2027-02-01');
  const CANVAS_W = 1600;
  const labelsFrom = (calls: Array<{ name: string; args: unknown[] }>) =>
    calls.filter((c) => c.name === 'fillText').map((c) => c.args[0] as string);

  it('renders calendar quarter labels by default', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, scales, 0, CANVAS_W);
    const labels = labelsFrom(calls);
    // Quarter zoom is 0.8 px/day, so a 91-day quarter cell is ~73px — below the
    // 80px rung that earns the year, above the 28px rung that earns the bare
    // quarter. That step-down is the point of #4050 A5, not an accident of this
    // fixture: the label that USED to be drawn here ("Q1 2026") is ~44px of ink
    // in a cell whose usable width is 67px after padding, and it sat over a year
    // cell repeating "2026" underneath it.
    expect(labels.some((l) => /^Q\d$/.test(l))).toBe(true);
    expect(labels.some((l) => l.includes('FY'))).toBe(false);
    // The minor row is months now, not the year — and at 0.8 px/day a month
    // cell is ~24px, which earns the single-letter rung and not "Mar".
    expect(labels).toContain('M');
    expect(labels.some((l) => /^(19|20)\d\d$/.test(l))).toBe(false);
  });

  it('renders fiscal quarter labels in fiscal mode (April start)', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, scales, 0, CANVAS_W, { startMonth: 4, mode: 'fiscal' });
    const labels = labelsFrom(calls);
    // Apr–Jun 2026 = Q1 of FY27 under an April start. At this cell width only
    // the bare quarter fits.
    expect(labels).toContain('Q1');
    // The year is never repeated on a row of its own any more (#4050 A5) — it
    // rides inside the quarter cell when the cell is wide enough for it.
    expect(labels.some((l) => /^FY\d\d$/.test(l))).toBe(false);
    // No calendar "Q1 2026" form in fiscal mode.
    expect(labels.some((l) => /^Q\d 20\d\d$/.test(l))).toBe(false);
  });

  it('carries the fiscal year inside the quarter cell once the cell is wide enough', () => {
    // 4 px/day → a 91-day quarter is ~364px, comfortably past the 80px rung.
    const wide = buildScaleDataFromPxPerDay(4, '2026-03-01', '2027-02-01');
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, wide, 0, CANVAS_W, { startMonth: 4, mode: 'fiscal' });
    const labels = labelsFrom(calls);
    expect(labels).toContain('FY27 · Q1');
    // … and the tier below it is months, stated once.
    expect(labels).toContain('Apr');
    expect(labels.some((l) => /^FY\d\d$/.test(l))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// drawTaskBar — wave 3 bar render (#212)
// ---------------------------------------------------------------------------

import { drawTaskBar, barChipFont, barInitialsFont, cadenceRailFont } from './GanttRenderer';

function makeBarTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'b1',
    name: 'Design sprint',
    start: '2026-04-06',
    // Default to a committed task so the drawTaskBar gate (#332) does not
    // suppress the bar. Tests that exercise the unscheduled path override
    // plannedStart: null explicitly.
    plannedStart: '2026-04-06',
    finish: '2026-04-20',
    duration: 14,
    progress: 85,
    isSummary: false,
    isMilestone: false,
    isCritical: false,
    isComplete: false,
    parentId: null,
    wbs: '1.1',
    status: 'IN_PROGRESS',
    assignees: [],
    ...overrides,
  } as unknown as Task;
}

describe('drawTaskBar — % chip and outside name (#212)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;

  it('renders a roundRect chip when bar width >= 32px', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, makeBarTask(), 0, scales, 0, false, VIEWPORT_W);
    // Chip is drawn with roundRect (3 arg: x, y, w, h, radius)
    // The bar itself is also a roundRect — we just check at least two roundRects exist
    const roundRects = calls.filter((c) => c.name === 'roundRect');
    expect(roundRects.length).toBeGreaterThanOrEqual(2);
  });

  it('paints a 2-day-wide bar for a 2-day task (inclusive finish, #950)', () => {
    // Regression for #950: a 2-day task (start Jun 7, inclusive finish Jun 8)
    // must span TWO day-columns. The bar body is the first roundRect call;
    // its width arg (args[2]) must equal two full days of pixels, not one.
    const dayScales = buildScaleData('day', '2026-06-01', '2026-06-30');
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({
      start: '2026-06-07',
      plannedStart: '2026-06-07',
      finish: '2026-06-08',
      duration: 2,
    });
    drawTaskBar(ctx, task, 0, dayScales, 0, false, VIEWPORT_W);
    const barBody = calls.find((c) => c.name === 'roundRect');
    expect(barBody).toBeDefined();
    const oneDayPx = 86_400_000 * dayScales.pxPerMs;
    expect(barBody!.args[2] as number).toBeCloseTo(2 * oneDayPx, 1);
  });

  it('does not clip the task name inside bar bounds (name is outside)', () => {
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({ name: 'My Task' });
    drawTaskBar(ctx, task, 0, scales, 0, false, VIEWPORT_W);
    // There should be a fillText call for the name.
    // Previously the name was clipped; the new call happens after ctx.restore().
    // We verify the name appears in fillText args.
    const textCalls = calls.filter((c) => c.name === 'fillText');
    const nameCall = textCalls.find((c) => c.args[0] === 'My Task');
    expect(nameCall).toBeDefined();
  });

  it('omits chip when bar is narrower than 32px (far-right zoom)', () => {
    // Place bar on a single day with day-zoom scale — bar will be very narrow
    const dayScales = buildScaleData('day', '2026-04-06', '2026-04-07');
    const { ctx, calls } = makeCtxSpy();
    // Override measureText to return 0 width so bar collapses to minimum 2px
    (ctx.measureText as ReturnType<typeof vi.fn>).mockReturnValue({ width: 5 });
    const narrowTask = makeBarTask({ start: '2026-04-06', finish: '2026-04-06', duration: 1 });
    drawTaskBar(ctx, narrowTask, 0, dayScales, 0, false, VIEWPORT_W);
    // With a 1-day bar at day zoom, pxPerMs is low enough that barWidth < 32px.
    // We just ensure it doesn't throw — chip suppression is by conditional, not error.
    expect(calls.filter((c) => c.name === 'roundRect').length).toBeGreaterThanOrEqual(1);
  });

  it('uses the surface (dark) chip fill on critical bars — criticality no longer flips the chip', () => {
    // #1699/ADR-0277: critical bars keep a STATE fill (blue/green) with a red
    // border, so the chip pairs with the surface treatment like every other bar;
    // the old white-on-red chip pill for a red critical fill is gone.
    const { ctx, calls } = makeCtxSpy();
    const criticalTask = makeBarTask({ isCritical: true, isComplete: false, progress: 50 });
    drawTaskBar(ctx, criticalTask, 0, scales, 0, false, VIEWPORT_W);
    const surfacePill = calls.find(
      (c) => c.name === 'fillStyle' && c.args[0] === 'rgba(0,0,0,0.18)',
    );
    const whitePill = calls.find(
      (c) => c.name === 'fillStyle' && c.args[0] === 'rgba(255,255,255,0.22)',
    );
    expect(surfacePill).toBeDefined();
    expect(whitePill).toBeUndefined();
  });

  it('uses translucent dark chip fill on non-critical bars', () => {
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({ isCritical: false, progress: 50 });
    drawTaskBar(ctx, task, 0, scales, 0, false, VIEWPORT_W);
    const chipFill = calls.find((c) => c.name === 'fillStyle' && c.args[0] === 'rgba(0,0,0,0.18)');
    expect(chipFill).toBeDefined();
  });

  it('does not render chip for 0% NOT_STARTED task', () => {
    const { ctx, calls } = makeCtxSpy();
    const newTask = makeBarTask({ progress: 0, status: 'NOT_STARTED' as Task['status'] });
    drawTaskBar(ctx, newTask, 0, scales, 0, false, VIEWPORT_W);
    // No translucent fill calls (chip suppressed)
    const chipFill = calls.find(
      (c) =>
        c.name === 'fillStyle' &&
        (c.args[0] === 'rgba(255,255,255,0.22)' || c.args[0] === 'rgba(0,0,0,0.18)'),
    );
    expect(chipFill).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// drawTaskBar — critical path as a red border frame (#1699, ADR-0277)
// ---------------------------------------------------------------------------

describe('drawTaskBar — critical path as a red border frame (#1699)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;

  const styles = (calls: Array<{ name: string; args: unknown[] }>, kind: string): unknown[] =>
    calls.filter((c) => c.name === kind).map((c) => c.args[0]);

  it('paints an in-progress critical task with the state (blue) fill, never a red fill', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ isCritical: true, isComplete: false, progress: 40 });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.barNormal);
    expect(styles(calls, 'fillStyle')).not.toContain(COLOR.barCritical);
  });

  it('draws a red critical frame (border stroke) for a critical task', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ isCritical: true, isComplete: false, progress: 40 });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'strokeStyle')).toContain(COLOR.barCritical);
  });

  it('keeps a COMPLETED critical task visible: green fill + red frame (the #1699 fix)', () => {
    // The original bug: barFillColor checked isComplete before isCritical, so a done
    // critical bar rendered solid green and the critical path vanished. Now the green
    // is the fill and the red is the border — both present, criticality survives.
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ isCritical: true, isComplete: true, progress: 100 });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.barComplete);
    expect(styles(calls, 'strokeStyle')).toContain(COLOR.barCritical);
  });

  it('draws no red frame for a non-critical task', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ isCritical: false, progress: 40 });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'strokeStyle')).not.toContain(COLOR.barCritical);
  });

  it('strokes the critical frame with a dash pattern the selection ring never uses (WCAG 1.4.1, #4397)', () => {
    // Frame presence alone separates a critical bar from an unframed one, but a
    // SELECTED non-critical bar also wears a frame — the two differ only by hue.
    // Walk the call stream and record the dash pattern live at each stroke().
    const strokeDash = (selected: boolean, isCritical: boolean) => {
      const { ctx, calls } = makeCtxSpy();
      drawTaskBar(
        ctx,
        makeBarTask({ isCritical, progress: 40 }),
        0,
        scales,
        0,
        selected,
        VIEWPORT_W,
      );
      let dash: unknown = [];
      let color: unknown;
      const out: Record<string, unknown> = {};
      for (const c of calls) {
        if (c.name === 'setLineDash') dash = c.args[0];
        if (c.name === 'strokeStyle') color = c.args[0];
        if (c.name === 'stroke' && typeof color === 'string') out[color] = dash;
      }
      return out;
    };
    const critical = strokeDash(false, true);
    expect(critical[COLOR.barCritical]).toEqual([6, 3]);
    const ringOnly = strokeDash(true, false);
    expect(ringOnly[COLOR.selectionRing]).toEqual([]);
    expect(critical[COLOR.barCritical]).not.toEqual(ringOnly[COLOR.selectionRing]);
    // Critical AND selected: both cues remain distinguishable.
    const both = strokeDash(true, true);
    expect(both[COLOR.barCritical]).toEqual([6, 3]);
    expect(both[COLOR.selectionRing]).toEqual([]);
  });

  it('shell v2 at rest: solid critical frame, dashed amber near-critical frame (#4796)', () => {
    // Grayscale-distinguishable: the two differ by line pattern, not only hue.
    const strokeDash = (over: Partial<Parameters<typeof makeBarTask>[0]>) => {
      const { ctx, calls } = makeCtxSpy();
      drawTaskBar(ctx, makeBarTask({ progress: 40, ...over }), 0, scales, 0, false, VIEWPORT_W);
      let dash: unknown = [];
      let color: unknown;
      const out: Record<string, unknown> = {};
      for (const c of calls) {
        if (c.name === 'setLineDash') dash = c.args[0];
        if (c.name === 'strokeStyle') color = c.args[0];
        if (c.name === 'stroke' && typeof color === 'string') out[color] = dash;
      }
      return out;
    };
    const base = {
      taskNamePlacement: 'next' as const,
      showProgressPills: true,
      showSprintBands: true,
    };
    try {
      setRendererChartOptions({ ...base, criticalAtRest: { nearCriticalDays: 5 } });
      const critical = strokeDash({ isCritical: true, totalFloat: 0 });
      expect(critical[COLOR.barCritical]).toEqual([]);
      const near = strokeDash({ isCritical: false, totalFloat: 2 });
      expect(near[COLOR.barNearCritical]).toEqual([6, 3]);
      expect(near[COLOR.barCritical]).toBeUndefined();
      const slack = strokeDash({ isCritical: false, totalFloat: 9 });
      expect(slack[COLOR.barNearCritical]).toBeUndefined();
      // Float 0 on a non-critical row is the server's "critical" band, never
      // near-critical: the drawer's predicate, shared (#4796 G4).
      expect(
        strokeDash({ isCritical: false, totalFloat: 0 })[COLOR.barNearCritical],
      ).toBeUndefined();
      // Threshold not loaded yet: no frame from a guessed default.
      setRendererChartOptions({ ...base, criticalAtRest: { nearCriticalDays: null } });
      expect(
        strokeDash({ isCritical: false, totalFloat: 2 })[COLOR.barNearCritical],
      ).toBeUndefined();
      expect(strokeDash({ isCritical: true, totalFloat: 0 })[COLOR.barCritical]).toEqual([]);
      setRendererChartOptions({ ...base, criticalAtRest: { nearCriticalDays: 5 } });
      // v1 (option absent) keeps #4397's dashed critical frame and no amber frame.
      // The solid critical frame no longer differs from the ring by pattern, so the
      // ring goes dotted: selected-vs-critical still differs by a non-hue property.
      const { ctx, calls } = makeCtxSpy();
      drawTaskBar(
        ctx,
        makeBarTask({ isCritical: false, progress: 40 }),
        0,
        scales,
        0,
        true,
        VIEWPORT_W,
      );
      let dash: unknown = [];
      let ringDash: unknown;
      let color: unknown;
      for (const c of calls) {
        if (c.name === 'setLineDash') dash = c.args[0];
        if (c.name === 'strokeStyle') color = c.args[0];
        if (c.name === 'stroke' && color === COLOR.selectionRing) ringDash = dash;
      }
      expect(ringDash).toEqual([2, 2]);
      setRendererChartOptions(base);
      expect(strokeDash({ isCritical: true, totalFloat: 0 })[COLOR.barCritical]).toEqual([6, 3]);
      expect(
        strokeDash({ isCritical: false, totalFloat: 2 })[COLOR.barNearCritical],
      ).toBeUndefined();
    } finally {
      setRendererChartOptions(base);
    }
  });

  it('shell v2 at rest: a near-critical bar carries the ◆ glyph, a critical or slack bar does not (#5106)', () => {
    const glyphDrawn = (over: Partial<Parameters<typeof makeBarTask>[0]>) => {
      const { ctx, calls } = makeCtxSpy();
      drawTaskBar(ctx, makeBarTask({ progress: 40, ...over }), 0, scales, 0, false, VIEWPORT_W);
      return calls.some((c) => c.name === 'fillText' && c.args[0] === '\u25C6');
    };
    const base = {
      taskNamePlacement: 'next' as const,
      showProgressPills: true,
      showSprintBands: true,
    };
    try {
      setRendererChartOptions({ ...base, criticalAtRest: { nearCriticalDays: 5 } });
      expect(glyphDrawn({ isCritical: false, totalFloat: 2 })).toBe(true);
      expect(glyphDrawn({ isCritical: true, totalFloat: 0 })).toBe(false);
      expect(glyphDrawn({ isCritical: false, totalFloat: 9 })).toBe(false);
      // v1 draws no glyph.
      setRendererChartOptions(base);
      expect(glyphDrawn({ isCritical: false, totalFloat: 2 })).toBe(false);
    } finally {
      setRendererChartOptions(base);
    }
  });

  it('nests the selection ring inside the critical frame so both channels stay visible', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ isCritical: true, progress: 40 });
    drawTaskBar(ctx, t, 0, scales, 0, true /* selected */, VIEWPORT_W);
    const strokes = styles(calls, 'strokeStyle');
    expect(strokes).toContain(COLOR.barCritical); // red frame
    expect(strokes).toContain(COLOR.selectionRing); // navy ring nested inside
  });
});

// ---------------------------------------------------------------------------
// drawTaskBar — delivery-mode gutter/texture/chip, never color alone (#2727 pt.7)
// ---------------------------------------------------------------------------

describe('drawTaskBar — delivery-mode encoding (#2727 pt.7, WCAG 1.4.1)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;

  const styles = (calls: Array<{ name: string; args: unknown[] }>, kind: string): unknown[] =>
    calls.filter((c) => c.name === kind).map((c) => c.args[0]);

  it('draws no gutter fill and no texture strokes for waterfall (the baseline mode)', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ deliveryMode: 'waterfall' });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).not.toContain(COLOR.deliveryScrum);
    expect(styles(calls, 'fillStyle')).not.toContain(COLOR.deliveryKanban);
    expect(styles(calls, 'strokeStyle')).not.toContain(COLOR.deliveryTexture);
  });

  it('draws no gutter/texture when the task carries no delivery mode at all', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ deliveryMode: undefined });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).not.toContain(COLOR.deliveryScrum);
    expect(styles(calls, 'fillStyle')).not.toContain(COLOR.deliveryKanban);
  });

  it('draws the scrum gutter fill and a diagonal-stripe texture', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ deliveryMode: 'scrum' });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.deliveryScrum);
    // Diagonal stripes are moveTo/lineTo/stroke pairs, not arcs or fillRect dots.
    expect(styles(calls, 'strokeStyle')).toContain(COLOR.deliveryTexture);
    expect(calls.some((c) => c.name === 'moveTo')).toBe(true);
    expect(calls.some((c) => c.name === 'arc')).toBe(false);
  });

  it('draws the kanban gutter fill and a dot-grid texture', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ deliveryMode: 'kanban' });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.deliveryKanban);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.deliveryTexture);
    expect(calls.some((c) => c.name === 'arc')).toBe(true);
  });

  it('draws a cross-hatch texture for the rare "milestone" delivery mode on an actual bar', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ deliveryMode: 'milestone' });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    // Reuses the milestone hue for the gutter rather than a 3rd new color.
    expect(styles(calls, 'fillStyle')).toContain(COLOR.milestone);
    const moveToCount = calls.filter((c) => c.name === 'moveTo').length;
    // Cross-hatch draws two passes of diagonal lines — strictly more moveTo
    // calls than the single-pass scrum stripe over the same bar width.
    const { ctx: scrumCtx, calls: scrumCalls } = makeCtxSpy();
    drawTaskBar(scrumCtx, makeBarTask({ deliveryMode: 'scrum' }), 0, scales, 0, false, VIEWPORT_W);
    const scrumMoveToCount = scrumCalls.filter((c) => c.name === 'moveTo').length;
    expect(moveToCount).toBeGreaterThan(scrumMoveToCount);
  });

  it('skips the gutter/texture on an external-redacted bar (its hatch already means "not yours")', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({ deliveryMode: 'scrum', isExternal: true });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).not.toContain(COLOR.deliveryScrum);
  });

  it('prefixes the % chip with the mode letter for scrum/kanban', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({
      deliveryMode: 'scrum',
      progress: 40,
      status: 'IN_PROGRESS' as Task['status'],
    });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    const textCalls = calls.filter((c) => c.name === 'fillText').map((c) => c.args[0]);
    expect(textCalls).toContain('S 40%');
  });

  it('shows a mode-only chip for a 0% NOT_STARTED task instead of suppressing it entirely', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({
      deliveryMode: 'kanban',
      progress: 0,
      status: 'NOT_STARTED' as Task['status'],
    });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    const textCalls = calls.filter((c) => c.name === 'fillText').map((c) => c.args[0]);
    expect(textCalls).toContain('K');
  });

  it('still suppresses the chip entirely for a 0% NOT_STARTED waterfall task', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({
      deliveryMode: 'waterfall',
      progress: 0,
      status: 'NOT_STARTED' as Task['status'],
    });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    const chipFill = calls.find(
      (c) =>
        c.name === 'fillStyle' &&
        (c.args[0] === 'rgba(255,255,255,0.22)' || c.args[0] === 'rgba(0,0,0,0.18)'),
    );
    expect(chipFill).toBeUndefined();
  });

  it('draws no chip letter for a task with no delivery mode', () => {
    const { ctx, calls } = makeCtxSpy();
    const t = makeBarTask({
      deliveryMode: undefined,
      progress: 40,
      status: 'IN_PROGRESS' as Task['status'],
    });
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    const textCalls = calls.filter((c) => c.name === 'fillText').map((c) => c.args[0]);
    expect(textCalls).toContain('40%');
    expect(textCalls).not.toContain('S 40%');
  });
});

// ---------------------------------------------------------------------------
// drawTaskBar — uncommitted-task suppression (#332)
// ---------------------------------------------------------------------------

describe('drawTaskBar — uncommitted-task suppression (#332)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;

  it('skips drawing entirely when plannedStart is null and the task is not in a sprint', () => {
    // CPM auto-fills early_start/finish on every dated task, so task.start is
    // non-null even for backlog ideas. Without this gate every backlog card
    // silently rendered as a Gantt bar (issue #332).
    const { ctx, calls } = makeCtxSpy();
    const uncommitted = makeBarTask({ plannedStart: null, sprintId: null });
    drawTaskBar(ctx, uncommitted, 0, scales, 0, false, VIEWPORT_W);
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
    expect(calls.filter((c) => c.name === 'fillText')).toHaveLength(0);
  });

  it('renders normally once the PM commits a plannedStart', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, makeBarTask({ plannedStart: '2026-04-06' }), 0, scales, 0, false, VIEWPORT_W);
    expect(calls.filter((c) => c.name === 'roundRect').length).toBeGreaterThanOrEqual(1);
  });

  it('renders when committed via sprint membership even with plannedStart null', () => {
    const { ctx, calls } = makeCtxSpy();
    const sprintTask = makeBarTask({ plannedStart: null, sprintId: 'sprint-uuid' });
    drawTaskBar(ctx, sprintTask, 0, scales, 0, false, VIEWPORT_W);
    expect(calls.filter((c) => c.name === 'roundRect').length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// drawTaskBar / drawTaskBarLabel — split for z-order layering
// ---------------------------------------------------------------------------

import { drawTaskBarLabel } from './GanttRenderer';

describe('drawTaskBar — skipLabel parameter (z-order regression)', () => {
  // Dependency arrows exit/enter at row-center y, exactly where the label
  // sits. If the engine paints labels first and arrows last (the natural
  // last-pass position), every arrow looks like a strikethrough through
  // the label text. The fix splits label rendering into drawTaskBarLabel
  // so the engine can layer bars → arrows → labels.
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;

  it('does NOT draw the task name when skipLabel is true', () => {
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({ name: 'My Task' });
    drawTaskBar(ctx, task, 0, scales, 0, false, VIEWPORT_W, /* skipLabel */ true);
    const nameCalls = calls.filter((c) => c.name === 'fillText' && c.args[0] === 'My Task');
    expect(nameCalls).toHaveLength(0);
  });

  it('still draws the task name when skipLabel is false (default)', () => {
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({ name: 'My Task' });
    drawTaskBar(ctx, task, 0, scales, 0, false, VIEWPORT_W);
    const nameCalls = calls.filter((c) => c.name === 'fillText' && c.args[0] === 'My Task');
    expect(nameCalls.length).toBeGreaterThan(0);
  });

  it('memoizes text widths per (font, text) until reset (#1539)', () => {
    const { ctx } = makeCtxSpy();
    const task = makeBarTask({ name: 'My Task' });
    const measure = (ctx as unknown as { measureText: ReturnType<typeof vi.fn> }).measureText;
    drawTaskBarLabel(ctx, task, 0, scales, 0, VIEWPORT_W);
    const first = measure.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    drawTaskBarLabel(ctx, task, 0, scales, 0, VIEWPORT_W);
    expect(measure.mock.calls.length).toBe(first);
    resetTextMeasureCache();
    drawTaskBarLabel(ctx, task, 0, scales, 0, VIEWPORT_W);
    expect(measure.mock.calls.length).toBe(first * 2);
  });

  it('drawTaskBarLabel draws only the task name (no bar fill, no chip, no initials)', () => {
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({ name: 'My Task' });
    drawTaskBarLabel(ctx, task, 0, scales, 0, VIEWPORT_W);
    // Exactly one fillText for the name; nothing else.
    const nameCalls = calls.filter((c) => c.name === 'fillText' && c.args[0] === 'My Task');
    expect(nameCalls).toHaveLength(1);
    // No bar — no roundRect call.
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
  });

  it('drawTaskBarLabel respects the same #332 uncommitted gate as drawTaskBar', () => {
    const { ctx, calls } = makeCtxSpy();
    const uncommitted = makeBarTask({ plannedStart: null, sprintId: null, name: 'Idea' });
    drawTaskBarLabel(ctx, uncommitted, 0, scales, 0, VIEWPORT_W);
    expect(calls.filter((c) => c.name === 'fillText')).toHaveLength(0);
  });

  it('paint sequence drawTaskBar(skipLabel=true) → label puts the name AFTER the chip', () => {
    // Direct regression for the strikethrough artifact: the engine paints
    // the bar first, then arrows, then labels. We can't exercise the engine
    // here, but we can lock in the contract that drawTaskBarLabel is
    // independently invokable and runs after drawTaskBar(skipLabel=true).
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({ name: 'My Task', progress: 50 });
    drawTaskBar(ctx, task, 0, scales, 0, false, VIEWPORT_W, /* skipLabel */ true);
    // Label not yet drawn after just drawTaskBar.
    expect(calls.filter((c) => c.name === 'fillText' && c.args[0] === 'My Task')).toHaveLength(0);
    drawTaskBarLabel(ctx, task, 0, scales, 0, VIEWPORT_W);
    // Now the label call exists, and it is the LAST fillText invocation —
    // any arrow drawn between the two calls would be covered.
    const allFillText = calls.filter((c) => c.name === 'fillText');
    expect(allFillText[allFillText.length - 1]?.args[0]).toBe('My Task');
  });
});

// ---------------------------------------------------------------------------
// drawSummaryBar — phase rollup must render regardless of phase plannedStart
// ---------------------------------------------------------------------------

describe('drawSummaryBar — rollup renders without phase plannedStart (#305 follow-up)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');

  it('renders the rollup bar when CPM has produced summary dates even if plannedStart is null', () => {
    // The original #332 fix gated drawSummaryBar on plannedStart, the same
    // heuristic used for leaf tasks. That hid every phase rollup whose
    // phase row didn't have its own planned_start — but PMs never set
    // planned_start on phases. Summaries are containers; their dates are
    // CPM rollups from children. The corrected gate is just
    // `!task.start || !task.finish` (covers the "no children scheduled
    // yet" case naturally).
    const { ctx, calls } = makeCtxSpy();
    const phase = {
      ...SUMMARY_TASK,
      plannedStart: null,
      sprintId: null,
    } as unknown as Task;
    drawSummaryBar(ctx, phase, 0, scales, 0, false);
    // Both diamond endpoint translates and the body roundRect should be drawn.
    expect(calls.filter((c) => c.name === 'translate')).toHaveLength(2);
    expect(calls.filter((c) => c.name === 'roundRect').length).toBeGreaterThanOrEqual(1);
  });

  it('still skips the rollup when CPM has not produced any dates yet', () => {
    const { ctx, calls } = makeCtxSpy();
    const empty = {
      ...SUMMARY_TASK,
      start: '',
      finish: '',
      plannedStart: null,
      sprintId: null,
    } as unknown as Task;
    drawSummaryBar(ctx, empty, 0, scales, 0, false);
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
    expect(calls.filter((c) => c.name === 'translate')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// drawDependencyArrows — phase summaries are anchorable even without
// plannedStart (#305 follow-up to #332)
// ---------------------------------------------------------------------------

describe('drawDependencyArrows — summary tasks are anchorable without plannedStart (#305 follow-up)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');

  // drawDependencyArrows reads ctx.canvas.width / .height; augment the shared
  // spy with canvas methods not in makeCtxSpy().
  function makeArrowCtxSpy() {
    const { ctx, calls } = makeCtxSpy();
    const augmented = ctx as unknown as Record<string, unknown>;
    augmented.canvas = { width: 800, height: 600 };
    augmented.bezierCurveTo = vi.fn((...args: unknown[]) => {
      calls.push({ name: 'bezierCurveTo', args });
    });
    augmented.closePath = vi.fn(() => calls.push({ name: 'closePath', args: [] }));
    augmented.arc = vi.fn((...args: unknown[]) => {
      calls.push({ name: 'arc', args });
    });
    return { ctx, calls };
  }

  function leafTask(id: string, plannedStart: string | null): Task {
    return {
      id,
      wbs: id,
      name: `Leaf ${id}`,
      start: '2026-04-08',
      finish: '2026-04-12',
      plannedStart,
      duration: 5,
      progress: 0,
      isSummary: false,
      isMilestone: false,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
  }

  function phase(id: string, plannedStart: string | null): Task {
    return {
      id,
      wbs: id,
      name: `Phase ${id}`,
      start: '2026-04-06',
      finish: '2026-04-15',
      plannedStart,
      duration: 10,
      progress: 0,
      isSummary: true,
      isMilestone: false,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
  }

  it('renders an arrow when the source is an uncommitted phase summary (#305)', () => {
    // PMs link phase-to-phase as the primary dependency relationship in
    // waterfall plans. Suppressing rollup-rooted arrows hides the structure
    // the user is actually working in (reverted after P1-3 misjudgment).
    // The summary still acts as an obstacle in the routing layer.
    const { ctx, calls } = makeArrowCtxSpy();
    const tasks: Task[] = [phase('phase-1', null), leafTask('leaf-1', '2026-04-12')];
    const links = [
      {
        id: 'l1',
        sourceId: 'phase-1',
        targetId: 'leaf-1',
        type: 'FS' as const,
        lag: 0,
        isCritical: false,
      },
    ];
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);
    expect(calls.filter((c) => c.name === 'lineTo').length).toBeGreaterThan(0);
  });

  it('still skips arrows anchored to uncommitted leaf tasks (the original #332 case)', () => {
    const { ctx, calls } = makeArrowCtxSpy();
    const tasks: Task[] = [
      leafTask('leaf-source', '2026-04-08'),
      leafTask('leaf-uncommitted', null),
    ];
    const links = [
      {
        id: 'l1',
        sourceId: 'leaf-source',
        targetId: 'leaf-uncommitted',
        type: 'FS' as const,
        lag: 0,
        isCritical: false,
      },
    ];
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);
    expect(calls.filter((c) => c.name === 'lineTo')).toHaveLength(0);
  });

  it('shell v2 at rest: a link between two critical tasks strokes critical-red; v1 never does (#5106)', () => {
    const critical = (id: string, start: string, finish: string): Task =>
      ({ ...leafTask(id, start), start, finish, isCritical: true }) as Task;
    const tasks: Task[] = [
      critical('a', '2026-04-08', '2026-04-10'),
      critical('b', '2026-04-13', '2026-04-17'),
    ];
    const links = [
      { id: 'l1', sourceId: 'a', targetId: 'b', type: 'FS' as const, lag: 0, isCritical: true },
    ];
    const base = {
      taskNamePlacement: 'next' as const,
      showProgressPills: true,
      showSprintBands: true,
    };
    const strokes = () => {
      const { ctx, calls } = makeArrowCtxSpy();
      drawDependencyArrows(ctx, tasks, links, scales, 0, 0);
      return calls.filter((c) => c.name === 'strokeStyle').map((c) => c.args[0]);
    };
    try {
      setRendererChartOptions({ ...base, criticalAtRest: { nearCriticalDays: 5 } });
      expect(strokes()).toContain(COLOR.barCritical);
      setRendererChartOptions(base);
      expect(strokes()).not.toContain(COLOR.barCritical);
    } finally {
      setRendererChartOptions(base);
    }
  });

  function schedLeaf(id: string, start: string, finish: string): Task {
    return {
      id,
      wbs: id,
      name: `Leaf ${id}`,
      start,
      finish,
      plannedStart: start,
      duration: 5,
      progress: 0,
      isSummary: false,
      isMilestone: false,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
  }

  it('Scenario 1: forward FS with clear gap uses orthogonal L-shape (lineTo, no bezierCurveTo)', () => {
    // Source finishes Apr 10, target starts Apr 14 → simple L shape.
    // 3 path lineTos (exit, V drop, run-in) + 2 arrowhead-triangle lineTos = 5.
    const { ctx, calls } = makeArrowCtxSpy();
    const tasks: Task[] = [
      schedLeaf('src', '2026-04-06', '2026-04-10'), // row 0
      schedLeaf('tgt', '2026-04-14', '2026-04-21'), // row 1
    ];
    const links = [
      {
        id: 'l1',
        sourceId: 'src',
        targetId: 'tgt',
        type: 'FS' as const,
        lag: 0,
        isCritical: false,
      },
    ];
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);
    expect(calls.filter((c) => c.name === 'bezierCurveTo')).toHaveLength(0);
    expect(calls.filter((c) => c.name === 'lineTo').length).toBe(5);
  });

  it('Scenario 1: multi-row forward FS also uses orthogonal L-shape regardless of row distance', () => {
    // Simple L is independent of intervening rows when none are obstacles.
    const { ctx, calls } = makeArrowCtxSpy();
    const tasks: Task[] = [
      schedLeaf('src', '2026-04-06', '2026-04-10'), // row 0
      schedLeaf('mid', '2026-04-06', '2026-04-10'), // row 1 (not in link)
      schedLeaf('tgt', '2026-04-14', '2026-04-21'), // row 2
    ];
    const links = [
      {
        id: 'l1',
        sourceId: 'src',
        targetId: 'tgt',
        type: 'FS' as const,
        lag: 0,
        isCritical: false,
      },
    ];
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);
    expect(calls.filter((c) => c.name === 'bezierCurveTo')).toHaveLength(0);
    expect(calls.filter((c) => c.name === 'lineTo').length).toBe(5);
  });

  // A zero-duration milestone diamond sitting on the V-drop column must be
  // treated as an obstacle: the SIMPLE-L drop column is right-swept past the
  // diamond's right edge + ROUTING_PADDING so the V skirts it instead of
  // piercing it (#1184).
  //
  // Geometry note: the drop column is the MIDPOINT between source-right and
  // the arrowhead base, NOT the target column. The original skipped spec put
  // the milestone on the target column (Apr 14) where it falls past the drop
  // range entirely — so it could never collide under midpoint routing. We use
  // a wide source→target gap and place the milestone on the actual midpoint
  // (week scale = 12 px/day): src right-edge ≈ x120, arrowhead base ≈ x266,
  // midpoint ≈ x193; a milestone at Apr 17 (center x192, body [183, 201])
  // straddles that column while clearing the exit stub at x125.
  it('milestones are obstacles — right-sweep diverts the V drop around a diamond in the drop column', () => {
    const milestoneTask: Task = {
      id: 'm1',
      wbs: 'm1',
      name: 'Mid milestone',
      start: '2026-04-17',
      finish: '2026-04-17',
      plannedStart: '2026-04-17',
      duration: 0,
      progress: 0,
      isSummary: false,
      isMilestone: true,
      isCritical: false,
      parentId: null,
    } as unknown as Task;

    const tasks: Task[] = [
      schedLeaf('src', '2026-04-06', '2026-04-10'), // row 0
      milestoneTask, // row 1 — obstacle on the drop column
      schedLeaf('tgt', '2026-04-24', '2026-04-30'), // row 2 — target (wide gap)
    ];
    const links = [
      {
        id: 'l1',
        sourceId: 'src',
        targetId: 'tgt',
        type: 'FS' as const,
        lag: 0,
        isCritical: false,
      },
    ];

    // Compare paths with vs without the obstacle milestone.
    const withMs = makeArrowCtxSpy();
    drawDependencyArrows(withMs.ctx, tasks, links, scales, 0, 0);
    const withoutMs = makeArrowCtxSpy();
    drawDependencyArrows(
      withoutMs.ctx,
      [tasks[0], tasks[2]], // remove the milestone
      links,
      scales,
      0,
      0,
    );

    const linePts = (calls: Array<{ name: string; args: unknown[] }>) =>
      calls
        .filter((c) => c.name === 'moveTo' || c.name === 'lineTo')
        .map((c) => ({ x: c.args[0] as number, y: c.args[1] as number }));

    const ptsWith = linePts(withMs.calls);
    const ptsWithout = linePts(withoutMs.calls);

    // The drop column (X of the V segment) is the X of the third stroked point.
    // (moveTo + lineTo exit + lineTo sweepH — sweepH X is the drop column.)
    const dropX_with = ptsWith[2].x;
    const dropX_without = ptsWithout[2].x;

    // Without the milestone the drop column sits at the midpoint; with it, the
    // right-sweep must push the column RIGHT, past the diamond body, so the
    // descending V never crosses the milestone.
    expect(dropX_with).toBeGreaterThan(dropX_without);

    // The swept column must clear the diamond's right edge. Milestone center is
    // dateToLeft(Apr 17); body extends ±milestoneHalfDiag (9 px). The drop V
    // must land at or beyond center + 9.
    const msCenterX = dateToLeft('2026-04-17', scales);
    expect(dropX_with).toBeGreaterThanOrEqual(msCenterX + 9);
  });

  it('milestone off the drop column does not perturb the route (divert is targeted)', () => {
    // Same wide-gap geometry, but the milestone sits on the TARGET column
    // (Apr 24) — past the drop range, in the arrowhead approach zone. It must
    // NOT shift the drop column: the right-sweep only fires for obstacles that
    // actually straddle the chosen V column.
    const milestoneTask: Task = {
      id: 'm1',
      wbs: 'm1',
      name: 'Approach-zone milestone',
      start: '2026-04-24',
      finish: '2026-04-24',
      plannedStart: '2026-04-24',
      duration: 0,
      progress: 0,
      isSummary: false,
      isMilestone: true,
      isCritical: false,
      parentId: null,
    } as unknown as Task;

    const tasks: Task[] = [
      schedLeaf('src', '2026-04-06', '2026-04-10'), // row 0
      milestoneTask, // row 1 — off the drop column
      schedLeaf('tgt', '2026-04-24', '2026-04-30'), // row 2 — target
    ];
    const links = [
      {
        id: 'l1',
        sourceId: 'src',
        targetId: 'tgt',
        type: 'FS' as const,
        lag: 0,
        isCritical: false,
      },
    ];

    const withMs = makeArrowCtxSpy();
    drawDependencyArrows(withMs.ctx, tasks, links, scales, 0, 0);
    const withoutMs = makeArrowCtxSpy();
    drawDependencyArrows(withoutMs.ctx, [tasks[0], tasks[2]], links, scales, 0, 0);

    const linePts = (calls: Array<{ name: string; args: unknown[] }>) =>
      calls
        .filter((c) => c.name === 'moveTo' || c.name === 'lineTo')
        .map((c) => ({ x: c.args[0] as number, y: c.args[1] as number }));

    expect(linePts(withMs.calls)[2].x).toBe(linePts(withoutMs.calls)[2].x);
  });

  // -------------------------------------------------------------------------
  // Merge junctions for multi-predecessor milestones (rule 75)
  // -------------------------------------------------------------------------

  it('renders a merge junction when 2+ FS arrows terminate at the same milestone', () => {
    // Two predecessor leaves both target a single milestone — spec rule 5
    // (multi-predecessor milestone) requires a junction dot + single trunk
    // arrow rather than two separate arrowheads landing on the diamond.
    const milestone: Task = {
      id: 'gate',
      wbs: 'gate',
      name: 'Gate',
      start: '2026-04-20',
      finish: '2026-04-20',
      plannedStart: '2026-04-20',
      duration: 0,
      progress: 0,
      isSummary: false,
      isMilestone: true,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
    const tasks: Task[] = [
      schedLeaf('a', '2026-04-06', '2026-04-10'),
      schedLeaf('b', '2026-04-06', '2026-04-12'),
      milestone,
    ];
    const links = [
      { id: 'la', sourceId: 'a', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: false },
      { id: 'lb', sourceId: 'b', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);

    // Junction = halo (surface fill) + dot (stroke color), drawn AFTER all
    // predecessor lines and the trunk → two ctx.arc calls at the same center.
    const arcs = calls.filter((c) => c.name === 'arc');
    expect(arcs.length).toBeGreaterThanOrEqual(2);
    // The last two arcs should be the junction (halo, then dot — same X, Y).
    const junctionHalo = arcs[arcs.length - 2];
    const junctionDot = arcs[arcs.length - 1];
    expect(junctionDot.args[0]).toBe(junctionHalo.args[0]); // same X
    expect(junctionDot.args[1]).toBe(junctionHalo.args[1]); // same Y
    expect(junctionHalo.args[2]).toBe(MERGE_HALO_RADIUS);
    expect(junctionDot.args[2]).toBe(MERGE_DOT_RADIUS);

    // Exactly ONE arrowhead — the trunk. With two predecessors there would be
    // 2 arrowheads if merging failed. Each arrowhead is fill+closePath+lineTos.
    // We count closePath calls — only the arrowhead triangle uses closePath.
    expect(calls.filter((c) => c.name === 'closePath')).toHaveLength(1);
  });

  it('merge junction X sits at the actual line-convergence point (rightmost predecessor exit X)', () => {
    // Junction is positioned at min(maxPredecessorExitX, tipX - 14) — i.e. at
    // the X where the LAST predecessor's V drops onto the trunk Y. That's
    // where the lines actually meet visually. The fixed `target.barLeft - 14`
    // offset is only used as an upper bound to preserve the ≥ APPROACH_STUB
    // straight trunk shaft before the arrowhead.
    const milestone: Task = {
      id: 'gate',
      wbs: 'gate',
      name: 'Gate',
      start: '2026-04-20',
      finish: '2026-04-20',
      plannedStart: '2026-04-20',
      duration: 0,
      progress: 0,
      isSummary: false,
      isMilestone: true,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
    const tasks: Task[] = [
      schedLeaf('a', '2026-04-06', '2026-04-10'),
      schedLeaf('b', '2026-04-06', '2026-04-12'),
      milestone,
    ];
    const links = [
      { id: 'la', sourceId: 'a', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: false },
      { id: 'lb', sourceId: 'b', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);

    // Rightmost predecessor 'b' has inclusive finish Apr 12 → its bar's right
    // edge is the EXCLUSIVE end of that day = dateToRight(Apr 12) (#950), so the
    // exit stub leaves from there: maxExitX = dateToRight(Apr 12) + EXIT_STUB (5).
    const maxExitX = dateToRight('2026-04-12', scales) + 5;
    const arcs = calls.filter((c) => c.name === 'arc');
    expect(arcs[arcs.length - 1].args[0]).toBeCloseTo(maxExitX);
  });

  it('merge junction trunk uses arrowNormal charcoal regardless of critical predecessors', () => {
    // Issue #466 gap P0-1: arrows are always charcoal — critical state lives
    // in the BAR fill (rule 73), not the connector. A red trunk crossing a
    // red bar visually disappears; charcoal stays distinct on every surface.
    const milestone: Task = {
      id: 'gate',
      wbs: 'gate',
      name: 'Gate',
      start: '2026-04-20',
      finish: '2026-04-20',
      plannedStart: '2026-04-20',
      duration: 0,
      progress: 0,
      isSummary: false,
      isMilestone: true,
      isCritical: true,
      parentId: null,
    } as unknown as Task;
    const crit = { ...schedLeaf('a', '2026-04-06', '2026-04-10'), isCritical: true };
    const tasks: Task[] = [crit, schedLeaf('b', '2026-04-06', '2026-04-12'), milestone];
    const links = [
      { id: 'la', sourceId: 'a', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: true },
      { id: 'lb', sourceId: 'b', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);

    const strokeStyles = calls.filter((c) => c.name === 'strokeStyle').map((c) => c.args[0]);
    expect(strokeStyles).toContain(COLOR.arrowNormal);
    // Critical-bar red MUST NOT appear as an arrow stroke. With the unified
    // charcoal scheme arrowNormal and arrowCritical resolve to the same value,
    // so this assertion is implicitly about distinctness from the BAR red.
    expect(strokeStyles).not.toContain('#B91C1C');
  });

  it('does NOT merge when a milestone has a single FS predecessor', () => {
    const milestone: Task = {
      id: 'gate',
      wbs: 'gate',
      name: 'Gate',
      start: '2026-04-20',
      finish: '2026-04-20',
      plannedStart: '2026-04-20',
      duration: 0,
      progress: 0,
      isSummary: false,
      isMilestone: true,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
    const tasks: Task[] = [schedLeaf('a', '2026-04-06', '2026-04-10'), milestone];
    const links = [
      { id: 'la', sourceId: 'a', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);
    // Single-predecessor path has NO junction halo/dot — zero arc calls.
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // Milestone vertex flank (rule 75 — incoming on LEFT flank)
  // -------------------------------------------------------------------------

  it('FS arrow into a milestone arrives at its left vertex (cx - halfDiag)', () => {
    const milestone: Task = {
      id: 'gate',
      wbs: 'gate',
      name: 'Gate',
      start: '2026-04-20',
      finish: '2026-04-20',
      plannedStart: '2026-04-20',
      duration: 0,
      progress: 0,
      isSummary: false,
      isMilestone: true,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
    const tasks: Task[] = [schedLeaf('a', '2026-04-06', '2026-04-10'), milestone];
    const links = [
      { id: 'la', sourceId: 'a', targetId: 'gate', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);

    // The arrowhead tip X is the leftmost vertex of the diamond.
    const milestoneHalfDiag = Math.ceil((MILESTONE_SIZE / 2) * Math.SQRT2);
    const leftVertexX = dateToLeft(milestone.start, scales) - milestoneHalfDiag;
    // Arrowhead is drawn after the polyline: the FIRST moveTo of the second
    // beginPath sets the tip. Find the last moveTo to get the arrowhead apex.
    const moveTos = calls.filter((c) => c.name === 'moveTo');
    expect(moveTos[moveTos.length - 1].args[0]).toBeCloseTo(leftVertexX);
  });

  // -------------------------------------------------------------------------
  // Selection emphasis (rule 75)
  // -------------------------------------------------------------------------

  it('arrows for selected tasks use the selection ring color', () => {
    const tasks: Task[] = [
      schedLeaf('a', '2026-04-06', '2026-04-10'),
      schedLeaf('b', '2026-04-14', '2026-04-20'),
    ];
    const links = [
      { id: 'l1', sourceId: 'a', targetId: 'b', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0, new Set(['a']));
    const strokeStyles = calls.filter((c) => c.name === 'strokeStyle').map((c) => c.args[0]);
    expect(strokeStyles).toContain(COLOR.selectionRing);
  });

  it('non-selected arrows do NOT use the selection ring color', () => {
    const tasks: Task[] = [
      schedLeaf('a', '2026-04-06', '2026-04-10'),
      schedLeaf('b', '2026-04-14', '2026-04-20'),
    ];
    const links = [
      { id: 'l1', sourceId: 'a', targetId: 'b', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0); // empty selection
    const strokeStyles = calls.filter((c) => c.name === 'strokeStyle').map((c) => c.args[0]);
    expect(strokeStyles).not.toContain(COLOR.selectionRing);
  });

  // -------------------------------------------------------------------------
  // Source-dot regression — must NOT render the Visio-style attachment dot.
  // The spec removes it; the only arc calls now come from merge junctions.
  // -------------------------------------------------------------------------

  it('does NOT draw a source connection dot for a plain FS arrow', () => {
    const tasks: Task[] = [
      schedLeaf('a', '2026-04-06', '2026-04-10'),
      schedLeaf('b', '2026-04-14', '2026-04-20'),
    ];
    const links = [
      { id: 'l1', sourceId: 'a', targetId: 'b', type: 'FS' as const, lag: 0, isCritical: false },
    ];
    const { ctx, calls } = makeArrowCtxSpy();
    drawDependencyArrows(ctx, tasks, links, scales, 0, 0);
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// drawTaskBar — in-bar label contrast across palettes (#1032)
// In dark mode the bar fills are the light 400 stops (sage-400, blue-400),
// where white in-bar text fails WCAG 1.4.3; the dark palette flips the chip /
// initial text to near-black ink. Light mode keeps white on its darker fills.
// ---------------------------------------------------------------------------

import { setRendererColorMode, COLOR_DARK, COLOR_FORCED, pickPalette } from './GanttRenderer';

describe('drawTaskBar — in-bar label contrast (#1032)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;
  const labelledTask = () =>
    makeBarTask({
      progress: 50,
      assignees: [{ name: 'Jane Doe' }] as unknown as Task['assignees'],
    });

  // Restore the default light palette so palette state never leaks into the
  // surrounding suite (the active palette is module-global).
  afterEach(() => setRendererColorMode(false));

  it('uses white in-bar text on the darker light-mode fills', () => {
    setRendererColorMode(false);
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, labelledTask(), 0, scales, 0, false, VIEWPORT_W);
    const fills = calls.filter((c) => c.name === 'fillStyle').map((c) => c.args[0]);
    expect(fills).toContain('#FFFFFF');
    expect(fills).not.toContain('#1A1917');
  });

  it('uses near-black ink in-bar text on the light 400-stop dark-mode fills', () => {
    setRendererColorMode(true);
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, labelledTask(), 0, scales, 0, false, VIEWPORT_W);
    const fills = calls.filter((c) => c.name === 'fillStyle').map((c) => c.args[0]);
    expect(COLOR_DARK.chipTextOnSurface).toBe('#1A1917');
    expect(fills).toContain(COLOR_DARK.chipTextOnSurface);
    expect(fills).not.toContain('#FFFFFF');
  });

  // The chip pill must flip with the chip text: a fixed rgba(0,0,0,…) pill would
  // darken the area behind the ink text on the light dark-mode bars, reducing
  // contrast (issue 1638). In dark mode the non-critical pill is light, never black.
  it('uses a light chip pill on the dark surface, never a black rgba', () => {
    setRendererColorMode(true);
    const { ctx, calls } = makeCtxSpy();
    // A non-critical bar exercises the chipPillOnSurface branch.
    drawTaskBar(
      ctx,
      makeBarTask({ isCritical: false, progress: 50 }),
      0,
      scales,
      0,
      false,
      VIEWPORT_W,
    );
    const fills = calls.filter((c) => c.name === 'fillStyle').map((c) => c.args[0]);
    expect(COLOR_DARK.chipPillOnSurface).toBe('rgba(255,255,255,0.18)');
    expect(fills).toContain(COLOR_DARK.chipPillOnSurface);
    expect(fills).not.toContain('rgba(0,0,0,0.18)');
  });
});

// ---------------------------------------------------------------------------
// prepare/paint split + scroll re-projection (#1000)
//
// The dependency-arrow layer is split into a scroll-independent prepare step
// (cached on the engine) and a paint step that re-projects by the current
// scroll. These tests pin the two load-bearing guarantees:
//   1. paint at scroll 0 is identical to the all-in-one drawDependencyArrows;
//   2. re-painting ONE cached layout at a different scroll shifts every drawn
//      coordinate by exactly the scroll delta — i.e. geometry is stored at
//      canvas origin and the offset is applied only in paint, so scrolling never
//      needs a rebuild.
// ---------------------------------------------------------------------------
describe('dependency arrows — cached layout + scroll re-projection (#1000)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

  function makeArrowCtxSpy() {
    const { ctx, calls } = makeCtxSpy();
    const augmented = ctx as unknown as Record<string, unknown>;
    augmented.canvas = { width: 800, height: 600 };
    augmented.bezierCurveTo = vi.fn((...args: unknown[]) =>
      calls.push({ name: 'bezierCurveTo', args }),
    );
    augmented.quadraticCurveTo = vi.fn((...args: unknown[]) =>
      calls.push({ name: 'quadraticCurveTo', args }),
    );
    augmented.closePath = vi.fn(() => calls.push({ name: 'closePath', args: [] }));
    augmented.arc = vi.fn((...args: unknown[]) => calls.push({ name: 'arc', args }));
    return { ctx, calls };
  }

  function leaf(id: string, start: string, finish: string): Task {
    return {
      id,
      wbs: id,
      name: `Task ${id}`,
      start,
      finish,
      plannedStart: start,
      duration: 5,
      progress: 0,
      isSummary: false,
      isMilestone: false,
      isCritical: false,
      parentId: null,
    } as unknown as Task;
  }

  const tasks: Task[] = [
    leaf('a', '2026-04-08', '2026-04-12'),
    leaf('b', '2026-04-20', '2026-04-24'),
    leaf('c', '2026-05-04', '2026-05-08'),
  ];
  const links = [
    { id: 'l1', sourceId: 'a', targetId: 'b', type: 'FS' as const, lag: 0, isCritical: false },
    { id: 'l2', sourceId: 'b', targetId: 'c', type: 'FS' as const, lag: 0, isCritical: false },
  ];

  /** All (x, y) vertices the renderer moved/lined the pen to, in call order. */
  function pointsFrom(calls: Array<{ name: string; args: unknown[] }>): Array<[number, number]> {
    const pts: Array<[number, number]> = [];
    for (const c of calls) {
      if ((c.name === 'moveTo' || c.name === 'lineTo') && c.args.length >= 2) {
        pts.push([c.args[0] as number, c.args[1] as number]);
      }
    }
    return pts;
  }

  it('paint(layout) at scroll 0 matches the drawDependencyArrows wrapper', () => {
    const direct = makeArrowCtxSpy();
    drawDependencyArrows(direct.ctx, tasks, links, scales, 0, 0);

    const split = makeArrowCtxSpy();
    paintDependencyLayout(split.ctx, prepareDependencyLayout(tasks, links, scales), 0, 0);

    expect(pointsFrom(split.calls)).toEqual(pointsFrom(direct.calls));
  });

  it('re-projects a cached layout by scrollLeft: every x shifts by exactly -scrollLeft, y unchanged', () => {
    const layout = prepareDependencyLayout(tasks, links, scales);
    const S = 60;

    const base = makeArrowCtxSpy();
    paintDependencyLayout(base.ctx, layout, 0, 0);
    const scrolled = makeArrowCtxSpy();
    paintDependencyLayout(scrolled.ctx, layout, S, 0); // SAME cached layout, no rebuild

    const p0 = pointsFrom(base.calls);
    const pS = pointsFrom(scrolled.calls);
    expect(pS).toHaveLength(p0.length);
    expect(p0.length).toBeGreaterThan(0);
    for (let i = 0; i < p0.length; i++) {
      expect(pS[i][0]).toBeCloseTo(p0[i][0] - S, 5);
      expect(pS[i][1]).toBeCloseTo(p0[i][1], 5);
    }
  });

  it('re-projects a cached layout by scrollTop: every y shifts by exactly -scrollTop, x unchanged', () => {
    const layout = prepareDependencyLayout(tasks, links, scales);
    const S = 18;

    const base = makeArrowCtxSpy();
    paintDependencyLayout(base.ctx, layout, 0, 0);
    const scrolled = makeArrowCtxSpy();
    paintDependencyLayout(scrolled.ctx, layout, 0, S);

    const p0 = pointsFrom(base.calls);
    const pS = pointsFrom(scrolled.calls);
    expect(pS).toHaveLength(p0.length);
    expect(p0.length).toBeGreaterThan(0);
    for (let i = 0; i < p0.length; i++) {
      expect(pS[i][0]).toBeCloseTo(p0[i][0], 5);
      expect(pS[i][1]).toBeCloseTo(p0[i][1] - S, 5);
    }
  });

  it('prepares once and re-paints across a scroll burst without rebuilding', () => {
    // The engine caches this layout and only re-runs prepare on data/zoom change.
    // Simulate the per-frame scroll path: one prepared layout, many paints.
    const layout = prepareDependencyLayout(tasks, links, scales);
    for (const [sl, st] of [
      [0, 0],
      [25, 10],
      [80, 30],
      [140, 0],
      [5, 18],
    ]) {
      const { ctx, calls } = makeArrowCtxSpy();
      expect(() => paintDependencyLayout(ctx, layout, sl, st)).not.toThrow();
      expect(pointsFrom(calls).length).toBeGreaterThan(0);
    }
  });

  it('returns an empty, no-op layout when there are no links', () => {
    const layout = prepareDependencyLayout(tasks, [], scales);
    expect(layout.empty).toBe(true);
    const { ctx, calls } = makeArrowCtxSpy();
    paintDependencyLayout(ctx, layout, 0, 0);
    expect(pointsFrom(calls)).toHaveLength(0);
  });

  // #2095 — driving vs non-driving link weight hierarchy. A merge into `c`:
  // a→c drives (isDriving), b→c has slack (non-driving). The non-driving feeder
  // must render thinner (1.5) and at reduced contrast (0.55 alpha) while the
  // driving feeder stays full weight (2 / alpha 1).
  const mergeLinks = (aDriving: boolean, bDriving: boolean) => [
    {
      id: 'ac',
      sourceId: 'a',
      targetId: 'c',
      type: 'FS' as const,
      lag: 0,
      isCritical: false,
      isDriving: aDriving,
    },
    {
      id: 'bc',
      sourceId: 'b',
      targetId: 'c',
      type: 'FS' as const,
      lag: 0,
      isCritical: false,
      isDriving: bDriving,
    },
  ];
  const widths = (calls: Array<{ name: string; args: unknown[] }>) =>
    calls.filter((c) => c.name === 'lineWidth').map((c) => c.args[0] as number);
  const alphas = (calls: Array<{ name: string; args: unknown[] }>) =>
    calls.filter((c) => c.name === 'globalAlpha').map((c) => c.args[0] as number);

  it('draws non-driving links thinner and at reduced alpha when a driving link exists', () => {
    const layout = prepareDependencyLayout(tasks, mergeLinks(true, false), scales);
    expect(layout.anyDriving).toBe(true);
    const { ctx, calls } = makeArrowCtxSpy();
    paintDependencyLayout(ctx, layout, 0, 0);
    // The driving feeder + merge trunk stroke at full weight; the non-driving
    // feeder strokes at 1.5 with 0.55 alpha.
    expect(widths(calls)).toContain(2);
    expect(widths(calls)).toContain(1.5);
    expect(alphas(calls)).toContain(0.55);
  });

  it('suppresses the hierarchy when no link is driving (uniform full weight)', () => {
    const layout = prepareDependencyLayout(tasks, mergeLinks(false, false), scales);
    expect(layout.anyDriving).toBe(false);
    const { ctx, calls } = makeArrowCtxSpy();
    paintDependencyLayout(ctx, layout, 0, 0);
    // No thinning: every stroked width is the full 2 (or the 2.5 selection ring,
    // absent here); 1.5 never appears and no arrow drops to 0.55 alpha.
    expect(widths(calls)).not.toContain(1.5);
    expect(alphas(calls)).not.toContain(0.55);
  });
});

// ---------------------------------------------------------------------------
// Draw primitives — backfill coverage (#848): row bands, grid, today line,
// milestone diamond, drag shadow, resize indicator.
// ---------------------------------------------------------------------------

describe('draw primitives (#848 coverage)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');

  // drawGridLines / drawTodayLine read ctx.canvas.width for viewport clipping;
  // the bare spy has no canvas, so give it a generous one.
  function makeBgCtx(width = 1_000_000) {
    const { ctx, calls } = makeCtxSpy();
    (ctx as unknown as { canvas: { width: number; height: number } }).canvas = {
      width,
      height: 4000,
    };
    return { ctx, calls };
  }

  describe('drawRowBands', () => {
    it('shades only odd rows with a fillRect', () => {
      const { ctx, calls } = makeCtxSpy();
      drawRowBands(ctx, 0, 3, 0, 0, 1000);
      const rects = calls.filter((c) => c.name === 'fillRect');
      // rows 1 and 3 are odd → two alternating bands
      expect(rects.length).toBe(2);
      expect(rects[0].args[1]).toBeCloseTo(1 * ROW_HEIGHT + HEADER_HEIGHT);
    });

    it('does not overdraw past the viewport width when scrolled (#1539)', () => {
      const { ctx, calls } = makeCtxSpy();
      drawRowBands(ctx, 0, 3, 640, 0, 1000);
      for (const r of calls.filter((c) => c.name === 'fillRect')) {
        expect(r.args[2]).toBe(1000);
      }
    });

    it('draws nothing when the range contains no odd rows', () => {
      const { ctx, calls } = makeCtxSpy();
      drawRowBands(ctx, 0, 0, 0, 0, 1000);
      expect(calls.filter((c) => c.name === 'fillRect').length).toBe(0);
    });
  });

  describe('drawGridLines', () => {
    it('strokes vertical day lines and horizontal row separators', () => {
      const { ctx, calls } = makeBgCtx();
      drawGridLines(ctx, scales, 0, 0, 600, 0, 3);
      // Two stroke passes: the vertical grid and the horizontal separators.
      expect(calls.filter((c) => c.name === 'stroke').length).toBeGreaterThanOrEqual(2);
      expect(calls.filter((c) => c.name === 'lineTo').length).toBeGreaterThan(0);
    });
  });

  describe('drawTodayLine', () => {
    it('strokes a single vertical line when today is within the visible range', () => {
      // A wide range so "today" (whenever the suite runs) is always in view.
      const wide = buildScaleData('month', '2024-01-01', '2030-01-01');
      const { ctx, calls } = makeBgCtx();
      drawTodayLine(ctx, wide, 0, 600);
      expect(calls.filter((c) => c.name === 'stroke').length).toBe(1);
      const moveTo = calls.find((c) => c.name === 'moveTo');
      expect(moveTo).toBeDefined();
      expect(moveTo!.args[1]).toBe(HEADER_HEIGHT);
    });
  });

  describe('drawMilestone', () => {
    function milestone(overrides: Partial<Task> = {}): Task {
      return {
        id: 'm1',
        name: 'Go Live',
        start: '2026-04-08',
        plannedStart: '2026-04-08',
        finish: '2026-04-08',
        duration: 0,
        progress: 0,
        isSummary: false,
        isMilestone: true,
        isCritical: false,
        parentId: null,
        wbs: '1',
        ...overrides,
      } as unknown as Task;
    }

    it('draws a rotated diamond for a committed milestone', () => {
      const { ctx, calls } = makeCtxSpy();
      drawMilestone(ctx, milestone(), 0, scales, 0, false);
      expect(calls.filter((c) => c.name === 'translate').length).toBe(1);
      const rotate = calls.find((c) => c.name === 'rotate');
      expect(rotate?.args[0]).toBeCloseTo(Math.PI / 4);
      const rect = calls.find((c) => c.name === 'rect');
      expect(rect?.args[2]).toBe(MILESTONE_SIZE);
      expect(calls.filter((c) => c.name === 'fill').length).toBe(1);
    });

    it('adds a selection-ring stroke when selected', () => {
      const { ctx, calls } = makeCtxSpy();
      drawMilestone(ctx, milestone(), 0, scales, 0, true);
      expect(calls.filter((c) => c.name === 'stroke').length).toBe(1);
    });

    it('skips uncommitted milestones (no plannedStart, no sprintId) — #332', () => {
      const { ctx, calls } = makeCtxSpy();
      drawMilestone(ctx, milestone({ plannedStart: undefined }), 0, scales, 0, false);
      expect(calls.filter((c) => c.name === 'translate').length).toBe(0);
      expect(calls.filter((c) => c.name === 'fill').length).toBe(0);
    });
  });

  describe('drawDragShadow', () => {
    function bar(): Task {
      return {
        id: 't1',
        name: 'Task',
        start: '2026-04-06',
        finish: '2026-04-10',
        duration: 5,
        progress: 0,
        isSummary: false,
        isMilestone: false,
        isCritical: false,
        parentId: null,
        wbs: '1',
      } as unknown as Task;
    }

    it('draws a ghost roundRect with fill + stroke at the given x and row', () => {
      const { ctx, calls } = makeCtxSpy();
      drawDragShadow(ctx, bar(), 120, 2, scales);
      const rr = calls.find((c) => c.name === 'roundRect');
      expect(rr).toBeDefined();
      expect(rr!.args[0]).toBe(120); // canvasX
      expect(rr!.args[1]).toBeCloseTo(2 * ROW_HEIGHT + HEADER_HEIGHT + BAR_TOP_OFFSET);
      expect(calls.filter((c) => c.name === 'fill').length).toBe(1);
      expect(calls.filter((c) => c.name === 'stroke').length).toBe(1);
    });
  });

  describe('drawResizeIndicator', () => {
    it('strokes a 1px vertical line at barRight - 4 across the bar height', () => {
      const { ctx, calls } = makeCtxSpy();
      drawResizeIndicator(ctx, 200, 50);
      const moveTo = calls.find((c) => c.name === 'moveTo');
      const lineTo = calls.find((c) => c.name === 'lineTo');
      expect(moveTo!.args[0]).toBe(200 - 4 + 0.5);
      expect(moveTo!.args[1]).toBe(50);
      expect(lineTo!.args[1]).toBe(50 + BAR_HEIGHT);
      expect(calls.filter((c) => c.name === 'stroke').length).toBe(1);
    });
  });
});

describe('forced-colors (Windows High Contrast) palette (#1742)', () => {
  // Restore the default light palette so forced state never leaks (module-global).
  afterEach(() => setRendererColorMode(false, false));

  it('pickPalette: forced wins over dark/light', () => {
    expect(pickPalette(false, false)).toBe(COLOR);
    expect(pickPalette(true, false)).toBe(COLOR_DARK);
    expect(pickPalette(false, true)).toBe(COLOR_FORCED);
    expect(pickPalette(true, true)).toBe(COLOR_FORCED); // forced overrides dark
  });

  it('the forced palette is entirely CSS system-color keywords, never hex', () => {
    // `HighlightText` is the guaranteed-contrast partner of `Highlight` (#2738):
    // a pill filled with the accent must be inked with it, not with `Canvas`.
    const systemColors = new Set([
      'Canvas',
      'CanvasText',
      'GrayText',
      'Highlight',
      'HighlightText',
      'LinkText',
    ]);
    for (const value of Object.values(COLOR_FORCED)) {
      expect(systemColors.has(value)).toBe(true);
    }
  });

  it('drawing a bar in forced mode emits system colors, not the brand hex', () => {
    const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
    setRendererColorMode(false, true);
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, makeBarTask({ progress: 50 }), 0, scales, 0, false, 800);
    const fills = calls.filter((c) => c.name === 'fillStyle').map((c) => c.args[0]);
    // The normal-bar brand blue is replaced by system ink.
    expect(fills).not.toContain('#2F6FD1');
    expect(
      fills.some(
        (f) => f === 'CanvasText' || f === 'GrayText' || f === 'Highlight' || f === 'Canvas',
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #2096 / #2097 — label halo, name gutter, hover-row band, chart options
// ---------------------------------------------------------------------------

import {
  drawTaskBarLabel as drawLabel2096,
  drawHoverRowBand,
  setRendererChartOptions,
} from './GanttRenderer';

const DEFAULT_CHART = {
  taskNamePlacement: 'next' as const,
  showProgressPills: true,
  showSprintBands: true,
};

describe('drawTaskBarLabel — paper halo + placement gate (#2096/#2097)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;

  afterEach(() => setRendererChartOptions(DEFAULT_CHART));

  it('strokes a paper-color halo immediately before filling the name', () => {
    setRendererChartOptions(DEFAULT_CHART);
    const { ctx, calls } = makeCtxSpy();
    const task = makeBarTask({ name: 'Dry-run migration' });
    drawLabel2096(ctx, task, 0, scales, 0, VIEWPORT_W);
    const seq = calls
      .filter((c) => c.name === 'strokeText' || c.name === 'fillText')
      .map((c) => c.name);
    // A strokeText (halo) precedes the fillText (ink) for the name.
    expect(seq[0]).toBe('strokeText');
    expect(seq[1]).toBe('fillText');
  });

  it('draws nothing next to the bar when placement is "hidden"', () => {
    setRendererChartOptions({ ...DEFAULT_CHART, taskNamePlacement: 'hidden' });
    const { ctx, calls } = makeCtxSpy();
    drawLabel2096(ctx, makeBarTask({ name: 'Freeze window prep' }), 0, scales, 0, VIEWPORT_W);
    expect(calls.filter((c) => c.name === 'fillText')).toHaveLength(0);
  });
});

describe('drawHoverRowBand (#2096)', () => {
  it('fills a full-width band for a visible row', () => {
    const { ctx, calls } = makeCtxSpy();
    drawHoverRowBand(ctx, 2, 0, 800, 600);
    const rects = calls.filter((c) => c.name === 'fillRect');
    expect(rects.some((c) => c.args[2] === 800)).toBe(true);
  });

  it('is a no-op for a row scrolled above the header fold', () => {
    const { ctx, calls } = makeCtxSpy();
    // Row 0 with a large scrollTop is entirely above the header band.
    drawHoverRowBand(ctx, 0, 10_000, 800, 600);
    expect(calls.filter((c) => c.name === 'fillRect')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// calculateDependencyPath — Manhattan routing decision tree (ADR-0063)
//
// A pure geometry function: given source/target/obstacle boxes it returns the
// polyline waypoints, no canvas needed. Each branch of the decision tree is a
// distinct visible routing shape, so we assert the exact waypoint geometry.
// ---------------------------------------------------------------------------

import {
  calculateDependencyPath,
  EXIT_STUB,
  APPROACH_STUB,
  ROUTING_PADDING,
  type RoutingBox,
} from './GanttRenderer';

describe('calculateDependencyPath — routing decision tree (ADR-0063)', () => {
  const box = (x: number, y: number, width = 100, height = 18): RoutingBox => ({
    x,
    y,
    width,
    height,
  });
  // Unused viewport-height arg (retained only for API compatibility).
  const VP = 600;

  it('same-row link returns a flat 3-point polyline (exit stub → run-in)', () => {
    const src = box(0, 0);
    const tgt = box(200, 0);
    const pts = calculateDependencyPath(src, tgt, [], VP);
    // startX = 100, startY = 9, exitX = 105, targetX = 200
    expect(pts).toEqual([
      { x: 100, y: 9 },
      { x: 100 + EXIT_STUB, y: 9 },
      { x: 200, y: 9 },
    ]);
  });

  it('forward gap with no obstacles takes the SIMPLE-L (4 points, V at midpoint)', () => {
    const src = box(0, 0); // startX 100, startY 9
    const tgt = box(200, 40); // targetX 200, targetY 49
    const pts = calculateDependencyPath(src, tgt, [], VP);
    const midpoint = Math.round((100 + 200) / 2); // 150
    expect(pts).toHaveLength(4);
    expect(pts[1]).toEqual({ x: midpoint, y: 9 }); // V drop column
    expect(pts[2]).toEqual({ x: midpoint, y: 49 });
    expect(pts[3]).toEqual({ x: 200, y: 49 }); // arrowhead base
  });

  it('right-sweeps the V drop column past an obstacle straddling the midpoint (#1184)', () => {
    const src = box(0, 0); // startX 100
    const tgt = box(200, 40); // midpoint drop = 150
    // Obstacle spans x[140,170] over the intervening row — blocks the x=150 drop.
    const obstacle = box(140, 20, 30, 18);
    const pts = calculateDependencyPath(src, tgt, [obstacle], VP);
    const sweptColumn = obstacle.x + obstacle.width + ROUTING_PADDING; // 178
    expect(pts).toHaveLength(4);
    expect(pts[1].x).toBe(sweptColumn);
    expect(pts[2].x).toBe(sweptColumn);
  });

  it('does not perturb the drop column for an obstacle that misses the midpoint', () => {
    const src = box(0, 0);
    const tgt = box(200, 40);
    // Obstacle far from the x=150 midpoint drop column.
    const obstacle = box(180, 20, 10, 18);
    const pts = calculateDependencyPath(src, tgt, [obstacle], VP);
    expect(pts[1].x).toBe(150); // untouched midpoint
  });

  it('stacked/overlapping target (target.x ≤ source.right) routes the 5-segment gutter dogleg', () => {
    const src = box(0, 0); // startX 100, startY 9
    const tgt = box(50, 40); // targetBox.x 50 ≤ 100 → skips SIMPLE-L
    const pts = calculateDependencyPath(src, tgt, [], VP);
    // 6 waypoints: start, exit, gutter-in, gutter-out, V-into-row, run-in.
    expect(pts).toHaveLength(6);
    // Gutter Y sits ROW_HEIGHT/2 (14) above the target row for a short span.
    const gutterY = 49 - ROW_HEIGHT / 2; // 35
    expect(pts[2].y).toBe(gutterY);
    expect(pts[3].y).toBe(gutterY);
    // Approach V drops APPROACH_STUB west of the arrowhead base.
    expect(pts[3].x).toBe(50 - APPROACH_STUB);
    expect(pts[pts.length - 1]).toEqual({ x: 50, y: 49 });
  });

  it('lifts the gutter higher (ROW_HEIGHT*1.5) for long-span arrows (≥4 rows)', () => {
    const src = box(0, 0); // startY 9
    const tgt = box(50, 120); // targetY 129, span = 120px ≈ 4.3 rows
    const pts = calculateDependencyPath(src, tgt, [], VP);
    const gutterY = 129 - ROW_HEIGHT * 1.5; // 87
    expect(pts[2].y).toBe(gutterY);
  });

  it('routes upward (target above source) with the gutter below the target row', () => {
    const src = box(0, 40); // startY 49
    const tgt = box(50, 0); // targetY 9, above the source
    const pts = calculateDependencyPath(src, tgt, [], VP);
    // Descending direction is -1 → gutter sits ROW_HEIGHT/2 BELOW the target.
    const gutterY = 9 + ROW_HEIGHT / 2; // 23
    expect(pts[2].y).toBe(gutterY);
  });

  it('inserts a source-row jog when a blocker at the exit stub shifts the V column', () => {
    const src = box(0, 0); // startX 100, exitX 105
    const tgt = box(200, 40);
    // Obstacle covers the exit column x[100,140].
    const obstacle = box(100, 20, 40, 18);
    const pts = calculateDependencyPath(src, tgt, [obstacle], VP);
    const vColumn = obstacle.x + obstacle.width + EXIT_STUB; // 145
    // 7 waypoints: the extra jog to (vColumn, startY) at source-row level.
    expect(pts).toHaveLength(7);
    expect(pts[2]).toEqual({ x: vColumn, y: 9 });
    expect(pts[3]).toEqual({ x: vColumn, y: 35 });
  });

  it('collapses the run-in for a merge predecessor (approachX === targetX)', () => {
    const src = box(0, 0);
    const tgt = box(50, 40); // stacked → 5-segment path
    const junctionX = 50;
    const merge = calculateDependencyPath(
      src,
      tgt,
      [],
      VP,
      junctionX,
      /* isMergePredecessor */ true,
    );
    // No trailing arrowhead-base waypoint — the line ends AT the junction.
    expect(merge).toHaveLength(5);
    expect(merge[merge.length - 1]).toEqual({ x: 50, y: 49 });

    // The non-merge variant keeps the APPROACH_STUB shaft → one extra waypoint.
    const single = calculateDependencyPath(src, tgt, [], VP);
    expect(single).toHaveLength(6);
    expect(single[3].x).toBe(50 - APPROACH_STUB);
  });

  it('falls through to the gutter path when the SIMPLE-L entry gap is too tight (minV > maxV)', () => {
    const src = box(0, 0); // startX 100
    const tgt = box(150, 40); // targetBox.x 150 > 100 → enters SIMPLE-L block…
    // …but targetEntryX 101 makes maxV = 100 < minV = 101, so the inner L is skipped.
    const pts = calculateDependencyPath(src, tgt, [], VP, 101);
    // A SIMPLE-L would be 4 points; the fall-through gutter path is longer.
    expect(pts.length).toBeGreaterThan(4);
    expect(pts.some((p) => p.y === 49 - ROW_HEIGHT / 2)).toBe(true); // gutter waypoint
  });
});

// ---------------------------------------------------------------------------
// drawLinkPreview — drag-to-link gesture cue (#1666)
// ---------------------------------------------------------------------------

import { drawLinkPreview } from './GanttRenderer';

describe('drawLinkPreview (#1666)', () => {
  // drawLinkPreview uses closePath (for the arrowhead triangle), absent from the
  // bare spy — augment it.
  function makePreviewCtx() {
    const { ctx, calls } = makeCtxSpy();
    (ctx as unknown as Record<string, unknown>).closePath = vi.fn(() =>
      calls.push({ name: 'closePath', args: [] }),
    );
    return { ctx, calls };
  }

  const dashPatterns = (calls: Array<{ name: string; args: unknown[] }>) =>
    calls.filter((c) => c.name === 'setLineDash').map((c) => c.args[0]);

  it('draws a DASHED line and no target ring while hunting (unsnapped)', () => {
    const { ctx, calls } = makePreviewCtx();
    drawLinkPreview(ctx, {
      originX: 10,
      originY: 20,
      endX: 100,
      endY: 20,
      snapped: false,
      targetRing: null,
    });
    // The preview line uses the [4,3] dash pattern.
    expect(dashPatterns(calls)).toContainEqual([4, 3]);
    // No ring: the only roundRect (ring) is absent — no roundRect calls at all.
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
    // Line drawn from origin to endpoint.
    const moveTo = calls.find((c) => c.name === 'moveTo');
    expect(moveTo!.args).toEqual([10, 20]);
    // Arrowhead triangle: closePath + fill.
    expect(calls.filter((c) => c.name === 'closePath')).toHaveLength(1);
    expect(calls.filter((c) => c.name === 'fill')).toHaveLength(1);
  });

  it('draws a SOLID line and a target ring once snapped to a valid target', () => {
    const { ctx, calls } = makePreviewCtx();
    drawLinkPreview(ctx, {
      originX: 10,
      originY: 20,
      endX: 100,
      endY: 40,
      snapped: true,
      targetRing: { left: 90, top: 30, width: 120, height: 18 },
    });
    // Snapped → solid line: the dash pattern is reset to [] (never [4,3]).
    expect(dashPatterns(calls)).not.toContainEqual([4, 3]);
    expect(dashPatterns(calls)).toContainEqual([]);
    // The valid-target ring is a roundRect at the ring rect.
    const ring = calls.find((c) => c.name === 'roundRect');
    expect(ring).toBeDefined();
    expect(ring!.args.slice(0, 2)).toEqual([90, 30]);
    // Ring + line + arrowhead → uses the linkPreview brand token as stroke.
    const strokes = calls.filter((c) => c.name === 'strokeStyle').map((c) => c.args[0]);
    expect(strokes).toContain(COLOR.linkPreview);
  });

  it('draws a solid line but NO ring when snapped with a null targetRing', () => {
    const { ctx, calls } = makePreviewCtx();
    drawLinkPreview(ctx, {
      originX: 0,
      originY: 0,
      endX: 50,
      endY: 0,
      snapped: true,
      targetRing: null,
    });
    // snapped && targetRing is false → the ring branch is skipped.
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
    // …but the line is still solid.
    expect(dashPatterns(calls)).not.toContainEqual([4, 3]);
    // Arrowhead still drawn.
    expect(calls.filter((c) => c.name === 'fill')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// setRendererChartOptions / getRendererChartOptions — module-state round-trip
// ---------------------------------------------------------------------------

import { getRendererChartOptions } from './GanttRenderer';

describe('chart render options round-trip (#2097)', () => {
  afterEach(() => setRendererChartOptions(DEFAULT_CHART));

  it('getRendererChartOptions returns the last set options', () => {
    const opts = {
      taskNamePlacement: 'hidden' as const,
      showProgressPills: false,
      showSprintBands: false,
    };
    setRendererChartOptions(opts);
    expect(getRendererChartOptions()).toEqual(opts);
  });

  it('drawTaskBar suppresses the % chip when showProgressPills is false', () => {
    const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
    setRendererChartOptions({ ...DEFAULT_CHART, showProgressPills: false });
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, makeBarTask({ progress: 50 }), 0, scales, 0, false, 800);
    // The chip pill fill is never laid down when pills are disabled.
    const chipFill = calls.find((c) => c.name === 'fillStyle' && c.args[0] === 'rgba(0,0,0,0.18)');
    expect(chipFill).toBeUndefined();
  });

  it('drawTaskBar draws the % chip when showProgressPills is true', () => {
    const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
    setRendererChartOptions({ ...DEFAULT_CHART, showProgressPills: true });
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, makeBarTask({ progress: 50 }), 0, scales, 0, false, 800);
    const chipFill = calls.find((c) => c.name === 'fillStyle' && c.args[0] === 'rgba(0,0,0,0.18)');
    expect(chipFill).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// drawTaskBarLabel — capping and flipping (#2960)
//
// The Timeline's bar track no longer owns the full window width: the outline
// renders to its left on BOTH surfaces, so a label that overflows used to be
// clipped mid-glyph on exactly the crowded charts it was written for.
// ---------------------------------------------------------------------------

describe('drawTaskBarLabel — cap and flip (#2960)', () => {
  const capScales = buildScaleData('week', '2026-04-01', '2026-05-01');

  afterEach(() => setRendererChartOptions(DEFAULT_CHART));

  /** Width ∝ length, so the binary-search cap actually fires. */
  function measureByLength(ctx: CanvasRenderingContext2D, pxPerChar: number) {
    (ctx.measureText as ReturnType<typeof vi.fn>).mockImplementation((t: string) => ({
      width: t.length * pxPerChar,
    }));
  }

  it('draws the whole name when it fits to the right of the bar', () => {
    setRendererChartOptions(DEFAULT_CHART);
    const { ctx, calls } = makeCtxSpy();
    measureByLength(ctx, 4);
    drawLabel2096(ctx, makeBarTask({ name: 'Cutover' }), 0, capScales, 0, 1200);
    expect(argsOf(calls, 'fillText')[0][0]).toBe('Cutover');
  });

  it('flips the label to the LEFT of the bar when it would overflow the viewport', () => {
    setRendererChartOptions(DEFAULT_CHART);
    const { ctx, calls } = makeCtxSpy();
    measureByLength(ctx, 6);
    const task = makeBarTask({ name: 'Regulatory sign-off window' });
    const barLeft = dateToLeft(task.start, capScales);
    // Viewport ends just past the bar, so there is no room on the right.
    drawLabel2096(ctx, task, 0, capScales, 0, dateToRight(task.finish, capScales) + 12);
    const [text, x] = argsOf(calls, 'fillText')[0] as [string, number];
    expect(x).toBeLessThan(barLeft);
    expect(text.length).toBeGreaterThan(0);
  });

  it('caps the flipped label with an ellipsis rather than clipping it', () => {
    setRendererChartOptions(DEFAULT_CHART);
    const { ctx, calls } = makeCtxSpy();
    measureByLength(ctx, 40);
    const task = makeBarTask({ name: 'A very long milestone-adjacent task name' });
    drawLabel2096(ctx, task, 0, capScales, 0, dateToRight(task.finish, capScales) + 12);
    const drawn = argsOf(calls, 'fillText')[0][0] as string;
    expect(drawn.endsWith('…')).toBe(true);
    expect(drawn.length).toBeLessThan(task.name.length);
  });

  it('caps into the RIGHT field when the bar is flush left and cannot flip', () => {
    // The arm that fires on a Timeline whose track starts at the outline's
    // right edge: scrolled so the bar begins at x≈0, there is no left field to
    // flip into, so the label caps into whatever the right-hand field offers
    // rather than being dropped.
    setRendererChartOptions(DEFAULT_CHART);
    const { ctx, calls } = makeCtxSpy();
    measureByLength(ctx, 20);
    const task = makeBarTask({ name: 'Commissioning and handover' });
    const scrollLeft = dateToLeft(task.start, capScales);
    const rightOfBar = dateToRight(task.finish, capScales) - scrollLeft + 4;
    // Wide enough on the right for a few glyphs, nothing at all on the left.
    drawLabel2096(ctx, task, 0, capScales, scrollLeft, rightOfBar + 120);
    const [text, x] = argsOf(calls, 'fillText')[0] as [string, number];
    expect(x).toBeCloseTo(rightOfBar, 0);
    expect(text.endsWith('…')).toBe(true);
    expect(text.length).toBeLessThan(task.name.length);
  });

  it('draws NOTHING when neither side has room — a bare ellipsis names no task', () => {
    setRendererChartOptions(DEFAULT_CHART);
    const { ctx, calls } = makeCtxSpy();
    measureByLength(ctx, 1000);
    const task = makeBarTask({ name: 'Overflowing name' });
    // Bar starts at x=0 (no left room) and the viewport ends at its finish.
    const scrollLeft = dateToLeft(task.start, capScales);
    drawLabel2096(ctx, task, 0, capScales, scrollLeft, 8);
    expect(calls.filter((c) => c.name === 'fillText')).toHaveLength(0);
  });
});

describe('canvas text-only zoom font scaling (#1758)', () => {
  const realGetComputedStyle = globalThis.getComputedStyle;
  function stubRootFontSize(px: string) {
    globalThis.getComputedStyle = vi.fn(() => ({ fontSize: px }) as unknown as CSSStyleDeclaration);
  }
  afterEach(() => {
    // Reset the module-level scale back to 1 so other suites draw at parity.
    stubRootFontSize('16px');
    refreshFontScale();
    globalThis.getComputedStyle = realGetComputedStyle;
  });

  it('is factor 1 at the 16px root default — fonts byte-identical (no regression)', () => {
    stubRootFontSize('16px');
    refreshFontScale();
    expect(getFontScale()).toBe(1);
    // Must equal the pre-#1758 hardcoded constants exactly.
    expect(canvasFont()).toBe('12px Inter, system-ui, sans-serif');
    expect(chipFont()).toBe('11px "JetBrains Mono", monospace');
  });

  it('scales canvas fonts up under text-only zoom (larger root font-size)', () => {
    stubRootFontSize('20px'); // 20 / 16 = 1.25
    refreshFontScale();
    expect(getFontScale()).toBeCloseTo(1.25);
    expect(canvasFont()).toBe('15px Inter, system-ui, sans-serif'); // round(12 * 1.25)
    expect(chipFont()).toBe('14px "JetBrains Mono", monospace'); // round(11 * 1.25) = 13.75 → 14
  });

  it('clamps an extreme root font-size into a sane band', () => {
    stubRootFontSize('64px'); // 4× → clamp to 2
    refreshFontScale();
    expect(getFontScale()).toBe(2);
    stubRootFontSize('4px'); // 0.25× → clamp to 0.75
    refreshFontScale();
    expect(getFontScale()).toBe(0.75);
  });

  it('bar-internal fonts cap at what fits the fixed bar/chip interior (#2288)', () => {
    stubRootFontSize('16px');
    refreshFontScale();
    // Scale 1: byte-identical to the uncapped fonts.
    expect(barChipFont()).toBe(chipFont());
    expect(barInitialsFont()).toBe(canvasFont());
    stubRootFontSize('32px'); // scale 2: chip 22px / initials 24px would clip
    refreshFontScale();
    expect(chipFont()).toContain('22px');
    expect(barChipFont()).toBe('11px "JetBrains Mono", monospace'); // CHIP_H 12 - 1
    expect(barInitialsFont()).toBe('14px Inter, system-ui, sans-serif'); // BAR_HEIGHT 18 - 4
    stubRootFontSize('12px'); // scale 0.75 shrinks, never capped upward
    refreshFontScale();
    expect(barChipFont()).toBe('8px "JetBrains Mono", monospace');
    expect(barInitialsFont()).toBe('9px Inter, system-ui, sans-serif');
  });

  it('cadence-rail font caps at the rail band height (#2288)', () => {
    stubRootFontSize('16px');
    refreshFontScale();
    expect(cadenceRailFont()).toBe(canvasFont());
    stubRootFontSize('32px'); // scale 2: 24px would clip in the 16px band
    refreshFontScale();
    expect(cadenceRailFont()).toBe('14px Inter, system-ui, sans-serif');
    stubRootFontSize('12px');
    refreshFontScale();
    expect(cadenceRailFont()).toBe('9px Inter, system-ui, sans-serif');
  });

  it('ignores an unparseable root font-size and keeps the prior scale', () => {
    stubRootFontSize('16px');
    refreshFontScale();
    expect(getFontScale()).toBe(1);
    stubRootFontSize('inherit'); // parseFloat → NaN → no-op
    refreshFontScale();
    expect(getFontScale()).toBe(1); // unchanged
  });
});

// ---------------------------------------------------------------------------
// Branch-coverage sweep (#2459)
//
// Everything below drives the guards, fallbacks and empty states the suite
// above never reached: assignee-initial edge cases, redacted external bars,
// external-link status dots, the flush-right label fallback, the header
// auto-tier units outside week/quarter zoom, non-FS (SS/FF/SF) Bézier links,
// hover-chain pens, merge-junction fallbacks, and the Rule 15 bridge hop.
// ---------------------------------------------------------------------------

import type { GanttScaleData } from './GanttScaleData';
import type { TaskLink } from '@/types';

/** makeCtxSpy plus the canvas surface + path methods the arrow layer needs. */
function makeFullCtx(canvasWidth = 800, canvasHeight = 600) {
  const { ctx, calls } = makeCtxSpy();
  const aug = ctx as unknown as Record<string, unknown>;
  aug.canvas = { width: canvasWidth, height: canvasHeight };
  aug.bezierCurveTo = vi.fn((...args: unknown[]) => calls.push({ name: 'bezierCurveTo', args }));
  aug.quadraticCurveTo = vi.fn((...args: unknown[]) =>
    calls.push({ name: 'quadraticCurveTo', args }),
  );
  aug.closePath = vi.fn(() => calls.push({ name: 'closePath', args: [] }));
  aug.arc = vi.fn((...args: unknown[]) => calls.push({ name: 'arc', args }));
  return { ctx, calls };
}

type SpyCall = { name: string; args: unknown[] };
const argsOf = (calls: SpyCall[], name: string): unknown[][] =>
  calls.filter((c) => c.name === name).map((c) => c.args);
const styleValues = (calls: SpyCall[], name: 'fillStyle' | 'strokeStyle'): string[] =>
  calls.filter((c) => c.name === name).map((c) => c.args[0] as string);

const WEEK_SCALES = buildScaleData('week', '2026-04-01', '2026-05-01');
const DAY_SCALES = buildScaleData('day', '2026-04-01', '2026-05-01');

/** Override only the px/ms of a real scale — lets a test pin a header auto-tier
 *  (or a degenerate zero scale) the public builders clamp away. */
function atPxPerDay(pxPerDay: number, base: GanttScaleData = WEEK_SCALES): GanttScaleData {
  return { ...base, pxPerMs: pxPerDay / 86_400_000 };
}

function depTask(id: string, start: string, finish: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    wbs: id,
    name: `Task ${id}`,
    start,
    finish,
    plannedStart: start,
    duration: 5,
    progress: 0,
    status: 'NOT_STARTED',
    assignees: [],
    isSummary: false,
    isMilestone: false,
    isCritical: false,
    isComplete: false,
    parentId: null,
    ...extra,
  } as unknown as Task;
}

function depLink(sourceId: string, targetId: string, extra: Partial<TaskLink> = {}): TaskLink {
  return {
    id: `${sourceId}->${targetId}`,
    sourceId,
    targetId,
    type: 'FS',
    lag: 0,
    isCritical: false,
    ...extra,
  };
}

describe('drawTaskBar — assignee initials (#2459)', () => {
  const VIEWPORT_W = 800;
  const assignee = (name: string): Task['assignees'] =>
    [{ resourceId: 'r1', name, units: 1 }] as Task['assignees'];

  const drawnText = (task: Task): string[] => {
    const { ctx, calls } = makeCtxSpy();
    // skipLabel: the task NAME is drawn by drawTaskBarLabel; keeping it out
    // leaves only in-bar text (the % chip and the initials).
    drawTaskBar(ctx, task, 0, WEEK_SCALES, 0, false, VIEWPORT_W, true);
    return argsOf(calls, 'fillText').map((a) => a[0] as string);
  };

  it('renders first + last initial for a multi-word name', () => {
    expect(drawnText(makeBarTask({ assignees: assignee('jane smith') }))).toContain('JS');
  });

  it('draws a square mark and no initials for a non-human (rule 471)', () => {
    for (const kind of ['ai_agent', 'machine', 'crew'] as const) {
      const { ctx, calls } = makeCtxSpy();
      const assignees = [{ ...assignee('Planner Bot')[0], kind }];
      drawTaskBar(ctx, makeBarTask({ assignees }), 0, WEEK_SCALES, 0, false, VIEWPORT_W, true);
      expect(argsOf(calls, 'fillText').map((a) => a[0])).not.toContain('PB');
      expect(argsOf(calls, 'rect').some((a) => a[2] === 11 && a[3] === 11)).toBe(true);
    }
  });

  it('renders a single initial for a one-word name', () => {
    expect(drawnText(makeBarTask({ assignees: assignee('grace') }))).toContain('G');
  });

  it('falls back to "?" for a whitespace-only name', () => {
    expect(drawnText(makeBarTask({ assignees: assignee('   ') }))).toContain('?');
  });

  it('omits initials entirely on a bar too narrow to hold them', () => {
    const narrow = atPxPerDay(0.5);
    const text = (() => {
      const { ctx, calls } = makeCtxSpy();
      drawTaskBar(
        ctx,
        makeBarTask({ assignees: assignee('Jane Smith') }),
        0,
        narrow,
        0,
        false,
        VIEWPORT_W,
        true,
      );
      return argsOf(calls, 'fillText').map((a) => a[0] as string);
    })();
    expect(text).not.toContain('JS');
  });
});

describe('drawTaskBar — redacted external rows and missing dates (#2459)', () => {
  const VIEWPORT_W = 800;
  const HATCH_INK = 'rgba(0,0,0,0.28)';

  const draw = (task: Task, selected = false) => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, task, 0, WEEK_SCALES, 0, selected, VIEWPORT_W, true);
    return calls;
  };

  it('paints a redacted external task muted and hatched, never in a state color', () => {
    const calls = draw(makeBarTask({ isExternal: true, progress: 0 }));
    expect(styleValues(calls, 'fillStyle')).toContain(COLOR.textSecondary);
    expect(styleValues(calls, 'fillStyle')).not.toContain(COLOR.barNormal);
    expect(styleValues(calls, 'strokeStyle')).toContain(HATCH_INK);
  });

  it('outlines a critical external task in red without ever filling it red', () => {
    const calls = draw(makeBarTask({ isExternal: true, isCritical: true, progress: 0 }));
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.barCritical);
    expect(styleValues(calls, 'fillStyle')).not.toContain(COLOR.barCritical);
  });

  it('dashes the critical external outline and keeps the selection ring solid (WCAG 1.4.1, #4397)', () => {
    const calls = draw(makeBarTask({ isExternal: true, isCritical: true, progress: 0 }), true);
    let dash: unknown = [];
    let color: unknown;
    const out: Record<string, unknown> = {};
    for (const c of calls) {
      if (c.name === 'setLineDash') dash = c.args[0];
      if (c.name === 'strokeStyle') color = c.args[0];
      if (c.name === 'stroke' && typeof color === 'string') out[color] = dash;
    }
    expect(out[COLOR.barCritical]).toEqual([6, 3]);
    expect(out[COLOR.selectionRing]).toEqual([]);
  });

  it('leaves a non-critical external task without a red outline', () => {
    const calls = draw(makeBarTask({ isExternal: true, progress: 0 }));
    expect(styleValues(calls, 'strokeStyle')).not.toContain(COLOR.barCritical);
  });

  it('uses the neutral summary fill when a summary row is drawn as a bar', () => {
    const calls = draw(makeBarTask({ isSummary: true, progress: 0 }));
    expect(styleValues(calls, 'fillStyle')).toContain(COLOR.barSummary);
  });

  it('uses the complete fill once progress reaches 100 even with isComplete false', () => {
    const calls = draw(makeBarTask({ progress: 100, isComplete: false }));
    expect(styleValues(calls, 'fillStyle')).toContain(COLOR.barComplete);
  });

  it('draws nothing at all when the task has no start date', () => {
    const calls = draw(makeBarTask({ start: '' }));
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
  });

  it('draws nothing at all when the task has no finish date', () => {
    const calls = draw(makeBarTask({ finish: '' }));
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
  });
});

describe('drawTaskBar — selection ring nesting fallback (#1699/#2459)', () => {
  const VIEWPORT_W = 800;

  it('does NOT nest the ring on a critical bar too narrow to hold both rings', () => {
    // A one-day bar at the coarsest zoom is 2px wide — far below MIN_NEST_WIDTH,
    // so the ring keeps the standard inset and the red frame paints over it.
    const tiny = atPxPerDay(0.2);
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(
      ctx,
      makeBarTask({ start: '2026-04-06', finish: '2026-04-06', isCritical: true }),
      0,
      tiny,
      0,
      true,
      VIEWPORT_W,
      true,
    );
    const radii = argsOf(calls, 'roundRect').map((a) => a[4]);
    expect(radii).not.toContain(1.5); // 1.5 is the nested-ring radius
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.barCritical);
  });

  it('draws a plain selection ring and no red frame on a selected non-critical bar', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, makeBarTask(), 0, WEEK_SCALES, 0, true, VIEWPORT_W, true);
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.selectionRing);
    expect(styleValues(calls, 'strokeStyle')).not.toContain(COLOR.barCritical);
  });
});

describe('drawTaskBarLabel — flush-right fallback (#2459)', () => {
  const nameCalls = (task: Task, viewportWidth: number, scales = WEEK_SCALES) => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBarLabel(ctx, task, 0, scales, 0, viewportWidth);
    return argsOf(calls, 'fillText');
  };

  it('draws the name to the RIGHT of the bar when it fits', () => {
    const task = makeBarTask();
    const drawn = nameCalls(task, 800);
    expect(drawn).toHaveLength(1);
    const x = drawn[0][1] as number;
    expect(x).toBeGreaterThan(dateToRight(task.finish, WEEK_SCALES));
  });

  it('falls back to a right-aligned name LEFT of the bar when the right side overflows', () => {
    const task = makeBarTask();
    // measureText is stubbed at 20px, so a viewport that ends just past the bar
    // pushes the label past the right edge.
    const drawn = nameCalls(task, dateToRight(task.finish, WEEK_SCALES) + 10);
    expect(drawn).toHaveLength(1);
    const x = drawn[0][1] as number;
    expect(x).toBeLessThan(dateToLeft(task.start, WEEK_SCALES));
  });

  it('omits the name when the bar is flush against BOTH viewport edges', () => {
    // Bar starts at canvas x=0, so there is no room to the left either.
    const originIso = WEEK_SCALES.start.toISOString().slice(0, 10);
    const task = makeBarTask({ start: originIso, plannedStart: originIso });
    expect(dateToLeft(task.start, WEEK_SCALES)).toBe(0);
    expect(nameCalls(task, dateToRight(task.finish, WEEK_SCALES) + 10)).toHaveLength(0);
  });

  it('draws nothing when the task has no dates', () => {
    expect(nameCalls(makeBarTask({ start: '' }), 800)).toHaveLength(0);
  });
});

describe('external-link status dot (#767/#2459)', () => {
  const VIEWPORT_W = 800;
  const summary = (count: number, worstStatus: 'open' | 'closed' | 'unknown' | null) =>
    ({ count, worstStatus }) as Task['externalLinkSummary'];

  const drawBar = (task: Task, scales = DAY_SCALES) => {
    const { ctx, calls } = makeFullCtx();
    drawTaskBar(ctx, task, 0, scales, 0, false, VIEWPORT_W, true);
    return calls;
  };

  it('fills the dot with the on-track green stop for an open link', () => {
    const calls = drawBar(makeBarTask({ externalLinkSummary: summary(2, 'open') }));
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(1);
    expect(styleValues(calls, 'fillStyle')).toContain(COLOR.linkOpen);
  });

  it('uses the critical stop for a closed link', () => {
    const calls = drawBar(makeBarTask({ externalLinkSummary: summary(1, 'closed') }));
    expect(styleValues(calls, 'fillStyle')).toContain(COLOR.barCritical);
  });

  it('draws a HOLLOW ring when links exist but the worst status is unknown', () => {
    const calls = drawBar(makeBarTask({ externalLinkSummary: summary(3, null) }));
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(1);
    // Hollow = stroked in the neutral stop, never filled with it.
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.textSecondary);
    expect(styleValues(calls, 'fillStyle')).not.toContain(COLOR.textSecondary);
  });

  it('draws no dot when the task has zero external links', () => {
    const calls = drawBar(makeBarTask({ externalLinkSummary: summary(0, null) }));
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });

  it('draws no dot when the task carries no link summary at all', () => {
    const calls = drawBar(makeBarTask());
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });

  it('draws no dot on a summary row', () => {
    const calls = drawBar(
      makeBarTask({ isSummary: true, externalLinkSummary: summary(2, 'open') }),
    );
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });

  it('draws no dot below week zoom (the gutter is too tight)', () => {
    const monthScales = buildScaleData('month', '2026-04-01', '2026-05-01');
    const calls = drawBar(makeBarTask({ externalLinkSummary: summary(2, 'open') }), monthScales);
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });

  it('shifts the task label right so it never collides with the dot', () => {
    const withDot = makeBarTask({ externalLinkSummary: summary(2, 'open') });
    const without = makeBarTask();
    const labelX = (task: Task): number => {
      const { ctx, calls } = makeFullCtx();
      drawTaskBarLabel(ctx, task, 0, DAY_SCALES, 0, 4000);
      return argsOf(calls, 'fillText')[0][1] as number;
    };
    expect(labelX(withDot)).toBeGreaterThan(labelX(without));
  });
});

describe('drawHoverRowBand — degenerate viewport (#2459)', () => {
  it('is a no-op when the visible slice of the row collapses to zero height', () => {
    const { ctx, calls } = makeCtxSpy();
    // scrollTop pulls the row up under the header while the viewport ends
    // above the header fold — the clamped band has negative height.
    drawHoverRowBand(ctx, 0, HEADER_HEIGHT - 5, 800, 10);
    expect(calls.filter((c) => c.name === 'fillRect')).toHaveLength(0);
  });

  it('is a no-op for a row scrolled below the viewport bottom', () => {
    const { ctx, calls } = makeCtxSpy();
    drawHoverRowBand(ctx, 40, 0, 800, 200);
    expect(calls.filter((c) => c.name === 'fillRect')).toHaveLength(0);
  });
});

describe('drawGridLines / drawTodayLine — viewport clipping (#2459)', () => {
  const bgCtx = (width: number) => {
    const { ctx, calls } = makeCtxSpy();
    (ctx as unknown as { canvas: { width: number; height: number } }).canvas = {
      width,
      height: 600,
    };
    return { ctx, calls };
  };

  it('stops walking day columns once past the right edge of a narrow viewport', () => {
    const narrow = bgCtx(120);
    const wide = bgCtx(100_000);
    drawGridLines(narrow.ctx, WEEK_SCALES, 0, 0, 600, 0, 1);
    drawGridLines(wide.ctx, WEEK_SCALES, 0, 0, 600, 0, 1);
    expect(narrow.calls.filter((c) => c.name === 'moveTo').length).toBeLessThan(
      wide.calls.filter((c) => c.name === 'moveTo').length,
    );
  });

  it('skips day columns that have scrolled off the left edge', () => {
    const { ctx, calls } = bgCtx(200);
    drawGridLines(ctx, WEEK_SCALES, 240, 0, 600, 0, 1);
    // Every vertical grid line drawn must sit at/after the left edge.
    const verticals = argsOf(calls, 'moveTo').filter((a) => (a[1] as number) === HEADER_HEIGHT);
    for (const v of verticals) expect(v[0] as number).toBeGreaterThan(-2);
  });

  it('shades weekend columns and only weekend columns', () => {
    const { ctx, calls } = bgCtx(100_000);
    drawGridLines(ctx, DAY_SCALES, 0, 0, 600, 0, 1);
    const weekendRects = argsOf(calls, 'fillRect');
    // Apr 2026 → May 2026 window: at least four weekends are in range.
    expect(weekendRects.length).toBeGreaterThanOrEqual(8);
  });

  it('falls back to a 1× pixel ratio when devicePixelRatio is 0', () => {
    const original = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', { value: 0, configurable: true });
    try {
      const { ctx, calls } = bgCtx(400);
      drawGridLines(ctx, WEEK_SCALES, 0, 0, 600, 0, 1);
      // With a 0 ratio the viewport width must still resolve to the raw canvas
      // width, so lines are drawn rather than the walk collapsing immediately.
      expect(calls.filter((c) => c.name === 'moveTo').length).toBeGreaterThan(2);
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', {
        value: original,
        configurable: true,
      });
    }
  });

  it('degrades gracefully on a zero-width scale (no infinite column walk)', () => {
    const { ctx, calls } = bgCtx(400);
    drawGridLines(ctx, atPxPerDay(0), 0, 0, 600, 0, 1);
    expect(calls.filter((c) => c.name === 'stroke').length).toBeGreaterThanOrEqual(2);
  });

  it('drawTodayLine draws nothing when today is far outside the project window', () => {
    const ancient = buildScaleData('week', '1990-01-01', '1990-02-01');
    const { ctx, calls } = bgCtx(400);
    drawTodayLine(ctx, ancient, 0, 600);
    expect(calls.filter((c) => c.name === 'stroke')).toHaveLength(0);
  });
});

describe('drawTimelineHeader — auto-tier units across the zoom continuum (#2459)', () => {
  const labels = (scales: GanttScaleData, canvasWidth = 1200, scrollLeft = 0): string[] => {
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, scales, scrollLeft, canvasWidth);
    return argsOf(calls, 'fillText').map((a) => a[0] as string);
  };

  it('day zoom pairs day numbers (major) with ISO week labels (minor)', () => {
    const drawn = labels(DAY_SCALES);
    expect(drawn.some((l) => /^\d{1,2}$/.test(l))).toBe(true); // day-of-month
    expect(drawn.some((l) => /^W\d+$/.test(l))).toBe(true); // week
  });

  it('week zoom pairs week labels (major) with month names (minor)', () => {
    const drawn = labels(WEEK_SCALES);
    expect(drawn.some((l) => /^W\d+$/.test(l))).toBe(true);
    expect(drawn.some((l) => /^[A-Z][a-z]{2}$/.test(l))).toBe(true); // "Apr"
  });

  it('renders day cells on BOTH rows past the finest auto-tier threshold', () => {
    const drawn = labels(atPxPerDay(100, DAY_SCALES));
    expect(drawn.every((l) => /^\d{1,2}$/.test(l))).toBe(true);
  });

  it('renders year labels on both rows at the coarsest tier', () => {
    const multiYear = buildScaleData('year', '2020-01-01', '2026-01-01');
    const drawn = labels(atPxPerDay(0.3, multiYear));
    expect(drawn.every((l) => /^\d{4}$/.test(l))).toBe(true);
    expect(drawn).toContain('2022');
  });

  it('drops header cells narrower than the label gutter instead of crowding them', () => {
    // A 40px canvas holds one day cell; the trailing flush cell is narrower
    // than the label gutter and is dropped rather than drawn clipped.
    expect(labels(DAY_SCALES, 40).length).toBeLessThan(labels(DAY_SCALES, 1200).length);
  });

  it('still renders a header when the scale has zero width', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, atPxPerDay(0), 0, 800);
    // Opaque header background + separator still paint.
    expect(calls.filter((c) => c.name === 'fillRect').length).toBeGreaterThan(0);
  });

  it('uses calendar labels in fiscal mode for units that have no fiscal form', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTimelineHeader(ctx, WEEK_SCALES, 0, 1200, { startMonth: 4, mode: 'fiscal' });
    const drawn = argsOf(calls, 'fillText').map((a) => a[0] as string);
    // Week/month units are calendar-only — no FY string appears.
    expect(drawn.some((l) => l.includes('FY'))).toBe(false);
    expect(drawn.some((l) => /^W\d+$/.test(l))).toBe(true);
  });
});

describe('drawActualDateBar / drawSummaryBar / drawMilestone guards (#2459)', () => {
  it('falls back to the planned start when only an actual FINISH is recorded', () => {
    const task = makeActualTask({ actualStart: undefined, actualFinish: '2026-04-11' });
    const { ctx, calls } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);
    expect(argsOf(calls, 'moveTo')[0][0] as number).toBeCloseTo(dateToLeft(task.start, SCALES));
  });

  it('falls back to the planned finish when only an actual START is recorded', () => {
    const task = makeActualTask({ actualStart: '2026-04-06', actualFinish: undefined });
    const { ctx, calls } = makeCtxSpy();
    drawActualDateBar(ctx, task, 0, SCALES, 0);
    expect(argsOf(calls, 'lineTo')[0][0] as number).toBeCloseTo(dateToRight(task.finish, SCALES));
  });

  it('rings a selected summary rollup with the selection ink', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, SUMMARY_TASK, 0, SCALES, 0, true);
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.selectionRing);
  });

  it('rings a selected milestone diamond with the selection ink', () => {
    const ms = makeBarTask({ isMilestone: true });
    const { ctx, calls } = makeCtxSpy();
    drawMilestone(ctx, ms, 0, SCALES, 0, true);
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.selectionRing);
  });

  it('drawMilestone draws nothing without a start date', () => {
    const { ctx, calls } = makeCtxSpy();
    drawMilestone(ctx, makeBarTask({ isMilestone: true, start: '' }), 0, SCALES, 0, false);
    expect(calls.filter((c) => c.name === 'rect')).toHaveLength(0);
  });

  it('drawSummaryBar draws nothing without a finish date', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, makeBarTask({ isSummary: true, finish: '' }), 0, SCALES, 0, false);
    expect(calls.filter((c) => c.name === 'roundRect')).toHaveLength(0);
  });
});

describe('calculateDependencyPath — obstacle fallbacks (#2459)', () => {
  const box = (x: number, y: number, width = 100, height = 18): RoutingBox => ({
    x,
    y,
    width,
    height,
  });
  const VP = 600;

  it('ignores the arrow’s own source and target boxes when probing for blockers', () => {
    const src = box(0, 0);
    const tgt = box(200, 56);
    const pts = calculateDependencyPath(src, tgt, [src, tgt], VP);
    // Still the 4-point SIMPLE-L: neither endpoint counts as a wall.
    expect(pts).toHaveLength(4);
    expect(pts[1].x).toBe(Math.round((100 + 200) / 2));
  });

  it('falls back to the gutter dogleg when the right-sweep would overshoot the gap', () => {
    const src = box(0, 0);
    const tgt = box(200, 56);
    // Blocker straddles the drop column AND runs to the target's edge, so the
    // swept column lands past maxV — no clear column fits inside the L gap.
    const blocker = box(140, 20, 60, 18);
    const pts = calculateDependencyPath(src, tgt, [blocker], VP);
    expect(pts).toHaveLength(6);
    expect(pts[1]).toEqual({ x: 100 + EXIT_STUB, y: 9 });
    expect(pts[2].y).toBe(65 - ROW_HEIGHT / 2); // gutter row gap
  });

  it('pushes the approach V column LEFT past a wall standing in the target row gap', () => {
    const src = box(0, 0);
    const tgt = box(50, 56); // overlaps the source horizontally → gutter dogleg
    const wall = box(35, 50, 20, 10);
    const pts = calculateDependencyPath(src, tgt, [wall], VP);
    const approachX = 35 - EXIT_STUB;
    expect(pts.some((p) => p.x === approachX && p.y === 51)).toBe(true);
    expect(pts.some((p) => p.x === approachX && p.y === 65)).toBe(true);
  });

  it('leaves a padded right-sweep column when it still fits inside the gap', () => {
    const src = box(0, 0);
    const tgt = box(400, 56);
    const blocker = box(240, 20, 30, 18); // straddles the 250 midpoint
    const pts = calculateDependencyPath(src, tgt, [blocker], VP);
    expect(pts).toHaveLength(4);
    expect(pts[1].x).toBe(240 + 30 + ROUTING_PADDING);
  });
});

describe('dependency layer — layout construction (#2459)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

  it('suppresses a redundant FS edge that a summary edge already implies', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('s', '2026-04-13', '2026-04-30', { isSummary: true }),
      depTask('c', '2026-04-20', '2026-04-24', { parentId: 's' }),
    ];
    const layout = prepareDependencyLayout(tasks, [depLink('a', 's'), depLink('a', 'c')], scales);
    const targets = [...layout.fsByTarget.keys()];
    expect(targets).toEqual(['s']);
  });

  it('keeps both edges when the second target is NOT a descendant of the summary', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('s', '2026-04-13', '2026-04-30', { isSummary: true }),
      depTask('c', '2026-04-20', '2026-04-24', { parentId: null }),
    ];
    const layout = prepareDependencyLayout(tasks, [depLink('a', 's'), depLink('a', 'c')], scales);
    expect([...layout.fsByTarget.keys()].sort()).toEqual(['c', 's']);
  });

  it('routes SS / FF / SF edges into the non-FS Bézier bucket', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('b', '2026-04-20', '2026-04-24'),
    ];
    const layout = prepareDependencyLayout(
      tasks,
      [
        depLink('a', 'b', { id: 'ss', type: 'SS' }),
        depLink('a', 'b', { id: 'ff', type: 'FF' }),
        depLink('a', 'b', { id: 'sf', type: 'SF' }),
      ],
      scales,
    );
    expect(layout.nonFSLinks.map((l) => l.id)).toEqual(['ss', 'ff', 'sf']);
    expect(layout.fsByTarget.size).toBe(0);
  });

  it('leaves no obstacle box for an unscheduled row', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('gap', '', ''),
      depTask('b', '2026-04-20', '2026-04-24'),
    ];
    const layout = prepareDependencyLayout(tasks, [depLink('a', 'b')], scales);
    expect(layout.barByRow[1]).toBeUndefined();
    expect(layout.barByRow[0]).toBeDefined();
  });

  it('anchors a milestone on its diamond vertices, not the bar rect', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('m', '2026-04-20', '2026-04-20', { isMilestone: true }),
    ];
    const layout = prepareDependencyLayout(tasks, [depLink('a', 'm')], scales);
    const node = layout.nodes.get('m')!;
    const cx = dateToLeft('2026-04-20', scales);
    expect(node.barLeft).toBeCloseTo(cx - 9);
    expect(node.barRight).toBeCloseTo(cx + 9);
  });
});

describe('dependency layer — paint-time culling and pens (#2459)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');
  const paint = (
    tasks: Task[],
    links: TaskLink[],
    opts: {
      scrollLeft?: number;
      scrollTop?: number;
      selected?: ReadonlySet<string>;
      chain?: Parameters<typeof paintDependencyLayout>[5];
    } = {},
  ) => {
    const { ctx, calls } = makeFullCtx();
    paintDependencyLayout(
      ctx,
      prepareDependencyLayout(tasks, links, scales),
      opts.scrollLeft ?? 0,
      opts.scrollTop ?? 0,
      opts.selected ?? new Set<string>(),
      opts.chain ?? null,
    );
    return calls;
  };

  const a = depTask('a', '2026-04-06', '2026-04-10');
  const b = depTask('b', '2026-04-20', '2026-04-24');
  const c = depTask('c', '2026-05-04', '2026-05-08');

  it('culls arrows scrolled entirely below the viewport', () => {
    const calls = paint([a, b], [depLink('a', 'b')], { scrollTop: 5000 });
    expect(calls.filter((c2) => c2.name === 'lineTo')).toHaveLength(0);
  });

  it('culls arrows scrolled entirely off the left edge', () => {
    const calls = paint([a, b], [depLink('a', 'b')], { scrollLeft: 100_000 });
    expect(calls.filter((c2) => c2.name === 'lineTo')).toHaveLength(0);
  });

  it('skips an edge whose source row is uncommitted', () => {
    const uncommitted = depTask('u', '2026-04-06', '2026-04-10', { plannedStart: null });
    const calls = paint([uncommitted, b], [depLink('u', 'b')]);
    expect(calls.filter((c2) => c2.name === 'lineTo')).toHaveLength(0);
  });

  it('dashes a cross-project edge and leaves a within-project edge solid', () => {
    const dashed = paint([a, b], [depLink('a', 'b', { crossProject: true })]);
    const solid = paint([a, b], [depLink('a', 'b')]);
    const patterns = argsOf(dashed, 'setLineDash').map((x) => x[0]);
    expect(patterns).toContainEqual([6, 4]);
    expect(argsOf(solid, 'setLineDash').map((x) => x[0])).not.toContainEqual([6, 4]);
  });

  it('dots a proposed edge, over the cross-project dash (ADR-0120 D2)', () => {
    const calls = paint([a, b], [depLink('a', 'b', { crossProject: true, pending: true })]);
    const patterns = argsOf(calls, 'setLineDash').map((x) => x[0]);
    expect(patterns).toContainEqual([2, 3]);
    expect(patterns).not.toContainEqual([6, 4]);
  });

  it('recolors the hovered task’s incoming and outgoing chains and dims the rest', () => {
    const d = depTask('d', '2026-04-06', '2026-04-10');
    const e = depTask('e', '2026-04-20', '2026-04-24');
    const calls = paint(
      [a, b, c, d, e],
      [depLink('a', 'b'), depLink('b', 'c'), depLink('d', 'e')],
      {
        chain: {
          hoveredId: 'b',
          predecessors: new Set(['a']),
          successors: new Set(['c']),
        },
      },
    );
    const strokes = styleValues(calls, 'strokeStyle');
    expect(strokes).toContain('#60A5FA'); // predecessor chain — blue
    expect(strokes).toContain('#34D399'); // successor chain — green
    expect(argsOf(calls, 'globalAlpha').map((x) => x[0])).toContain(0.2); // out-of-chain dim
  });

  it('cuts a paper channel where an arrow descends through a transparent rollup', () => {
    // 's' is an ancestor of the target, so it is NOT an obstacle — the V drop
    // passes straight through its bar and needs a halo to stay legible. 'wide'
    // sits in the row above the source: the halo pass sees it (row band) but the
    // V never overlaps it, so no channel is cut there.
    const tasks = [
      depTask('wide', '2026-04-01', '2026-05-20'),
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('s', '2026-04-13', '2026-04-30', { isSummary: true }),
      depTask('c', '2026-04-20', '2026-04-24', { parentId: 's' }),
    ];
    const calls = paint(tasks, [depLink('a', 'c')]);
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.surface);
  });

  it('culls arrows scrolled entirely off the RIGHT edge', () => {
    const calls = paint([a, b], [depLink('a', 'b')], { scrollLeft: -100_000 });
    expect(calls.filter((c2) => c2.name === 'lineTo')).toHaveLength(0);
  });

  it('paints an SS edge from both bars’ START edges as a Bézier', () => {
    const calls = paint([a, b], [depLink('a', 'b', { type: 'SS' })]);
    const bez = argsOf(calls, 'bezierCurveTo');
    expect(bez).toHaveLength(1);
    const x1 = dateToLeft(a.start, scales);
    const x2 = dateToLeft(b.start, scales);
    expect(bez[0][0] as number).toBeCloseTo(x1 - 40);
    expect(bez[0][2] as number).toBeCloseTo(x2 - 40);
    expect(bez[0][4] as number).toBeCloseTo(x2);
  });

  it('paints an FF edge from both bars’ FINISH edges', () => {
    const calls = paint([a, b], [depLink('a', 'b', { type: 'FF' })]);
    const bez = argsOf(calls, 'bezierCurveTo');
    const x1 = dateToRight(a.finish, scales);
    const x2 = dateToRight(b.finish, scales);
    expect(bez[0][0] as number).toBeCloseTo(x1 + 40);
    expect(bez[0][4] as number).toBeCloseTo(x2);
  });

  it('paints an SF edge from the source START to the target FINISH', () => {
    const calls = paint([a, b], [depLink('a', 'b', { type: 'SF' })]);
    const bez = argsOf(calls, 'bezierCurveTo');
    const x1 = dateToLeft(a.start, scales);
    const x2 = dateToRight(b.finish, scales);
    expect(bez[0][0] as number).toBeCloseTo(x1 - 40);
    expect(bez[0][4] as number).toBeCloseTo(x2);
  });

  it('skips a non-FS edge whose endpoint is unscheduled', () => {
    const ghost = depTask('ghost', '', '');
    const calls = paint([a, ghost], [depLink('a', 'ghost', { type: 'SS' })]);
    expect(calls.filter((c2) => c2.name === 'bezierCurveTo')).toHaveLength(0);
  });

  it('culls a non-FS edge scrolled off screen', () => {
    const calls = paint([a, b], [depLink('a', 'b', { type: 'SS' })], { scrollTop: 5000 });
    expect(calls.filter((c2) => c2.name === 'bezierCurveTo')).toHaveLength(0);
  });

  it('uses the selection ink for a non-FS edge touching a selected task', () => {
    const calls = paint([a, b], [depLink('a', 'b', { type: 'SS' })], {
      selected: new Set(['b']),
    });
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.selectionRing);
  });

  it('falls back to a 1× pixel ratio when devicePixelRatio is 0', () => {
    const original = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', { value: 0, configurable: true });
    try {
      const calls = paint([a, b], [depLink('a', 'b')]);
      expect(calls.filter((c2) => c2.name === 'lineTo').length).toBeGreaterThan(0);
    } finally {
      Object.defineProperty(window, 'devicePixelRatio', {
        value: original,
        configurable: true,
      });
    }
  });
});

describe('dependency layer — merge junction fallbacks (#2459)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');
  const paint = (
    tasks: Task[],
    links: TaskLink[],
    selected: ReadonlySet<string> = new Set<string>(),
  ) => {
    const { ctx, calls } = makeFullCtx();
    paintDependencyLayout(ctx, prepareDependencyLayout(tasks, links, scales), 0, 0, selected, null);
    return calls;
  };

  const p1 = depTask('p1', '2026-04-06', '2026-04-10');
  const p2 = depTask('p2', '2026-04-08', '2026-04-13');
  const target = depTask('t', '2026-05-04', '2026-05-08');

  it('draws a single merge dot when two predecessors converge', () => {
    const calls = paint([p1, p2, target], [depLink('p1', 't'), depLink('p2', 't')]);
    // Halo + dot per junction.
    const radii = argsOf(calls, 'arc').map((x) => x[2]);
    expect(radii).toContain(MERGE_HALO_RADIUS);
    expect(radii).toContain(MERGE_DOT_RADIUS);
  });

  it('anchors the junction at the RIGHTMOST predecessor exit regardless of link order', () => {
    const forward = paint([p1, p2, target], [depLink('p1', 't'), depLink('p2', 't')]);
    const reversed = paint([p1, p2, target], [depLink('p2', 't'), depLink('p1', 't')]);
    const junctionX = (calls: SpyCall[]) => argsOf(calls, 'arc')[0][0] as number;
    expect(junctionX(forward)).toBeCloseTo(junctionX(reversed));
  });

  it('degrades to a plain arrow when only one predecessor is actually renderable', () => {
    const ghost = depTask('ghost', '', '');
    const calls = paint([p1, ghost, target], [depLink('p1', 't'), depLink('ghost', 't')]);
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
    expect(calls.filter((c) => c.name === 'closePath')).toHaveLength(1); // one arrowhead
  });

  it('promotes the trunk to the selection ink when a predecessor is selected', () => {
    const calls = paint(
      [p1, p2, target],
      [depLink('p1', 't'), depLink('p2', 't')],
      new Set(['p1']),
    );
    expect(styleValues(calls, 'strokeStyle')).toContain(COLOR.selectionRing);
  });

  it('still draws the trunk when the target row is visible but every predecessor feeder is off-screen (#4087)', () => {
    // 't' sits at row 0 (on screen in an 800x200 viewport); 40 filler rows
    // push p1/p2 far enough down to fail the per-feeder offScreen test. The
    // junction's own offScreen test (#4087) keys off the TARGET's row, which
    // is on screen, so the trunk + dot must still render even though neither
    // predecessor does.
    const filler = Array.from({ length: 40 }, (_, i) =>
      depTask(`f${i}`, '2026-04-06', '2026-04-07'),
    );
    const tasks = [target, ...filler, p1, p2];
    const { ctx, calls } = makeFullCtx(800, 200); // short viewport → deep rows are culled
    paintDependencyLayout(
      ctx,
      prepareDependencyLayout(tasks, [depLink('p1', 't'), depLink('p2', 't')], scales),
      0,
      0,
    );
    // Junction + trunk are still emitted even though both feeders were culled.
    expect(calls.filter((c) => c.name === 'arc').length).toBeGreaterThan(0);
  });

  it('still draws the trunk when the target is at a mid-list row inside an explicit visible range and both predecessor feeders are outside it (#4087)', () => {
    // The test above never passes `visibleRowRange`, so it defaults to the
    // layout's full row extent and never actually exercises
    // `collectFSPaths`'s own row pre-filter — only the pixel-based
    // offScreen tests. This variant passes an explicit, mid-list
    // `visibleRowRange` so the pre-filter itself is in play: 't' sits at
    // row 502, inside [490, 520]; p1/p2 sit at rows 0/1, far outside it
    // (and off-screen in pixel space too, once `scrollTop` is aligned).
    const before: Task[] = [];
    for (let i = 0; i < 503; i++) {
      if (i === 0) before.push(p1);
      else if (i === 1) before.push(p2);
      else if (i === 502) before.push(target);
      else before.push(depTask(`f${i}`, '2026-04-06', '2026-04-07'));
    }
    const { ctx, calls } = makeFullCtx(800, 800);
    const firstRow = 490;
    const lastRow = 520;
    const scrollTop = firstRow * ROW_HEIGHT;
    paintDependencyLayout(
      ctx,
      prepareDependencyLayout(before, [depLink('p1', 't'), depLink('p2', 't')], scales),
      0,
      scrollTop,
      undefined,
      null,
      { firstRow, lastRow },
    );
    expect(calls.filter((c) => c.name === 'arc').length).toBeGreaterThan(0);
  });

  it('culls the trunk and junction dot when the merge target itself is off-screen (#4087)', () => {
    // Same shape as above, but reversed: the target is ALSO pushed below the
    // fold (it sits after the filler, like every predecessor). Nothing in
    // this group is on screen, so the trunk/junction must not be emitted —
    // the pre-#4087 bug pushed them unconditionally regardless of the
    // target's own visibility.
    const filler = Array.from({ length: 40 }, (_, i) =>
      depTask(`f${i}`, '2026-04-06', '2026-04-07'),
    );
    const tasks = [...filler, p1, p2, target];
    const { ctx, calls } = makeFullCtx(800, 200);
    paintDependencyLayout(
      ctx,
      prepareDependencyLayout(tasks, [depLink('p1', 't'), depLink('p2', 't')], scales),
      0,
      0,
    );
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });

  it('treats a summary ancestor of the merge target as transparent for EVERY predecessor (#3769)', () => {
    // pushMergeJunction hoists the target's ancestor set ONCE for the whole
    // group instead of re-walking the parent chain per predecessor per row —
    // this pins that both mp1's and mp2's feeder paths still get the
    // ancestor exclusion after that hoist, not just whichever feeder happens
    // to be scanned first.
    //
    // 's' sits in the row between BOTH predecessors and the target and spans
    // an X range wide enough to cover each predecessor's exit column, so a
    // NOT-excluded 's' is picked up as `blockerAtExit` for both feeders and
    // forces the longer 5-segment detour (exit stub → V past its right edge
    // → gutter sweep back → V into the target row); an excluded 's' lets
    // both feeders take the short direct route instead. The two scenarios
    // below differ ONLY in whether 's' is the target's ancestor, so a
    // shorter polyline (fewer `lineTo` calls) is the tell that the
    // exclusion reached both feeders.
    const mp1 = depTask('mp1', '2026-04-06', '2026-04-10');
    const mp2 = depTask('mp2', '2026-04-08', '2026-04-14');
    const s = depTask('s', '2026-04-01', '2026-05-20', { isSummary: true });
    const links = [depLink('mp1', 't2'), depLink('mp2', 't2')];
    const lineToCount = (calls: SpyCall[]) => calls.filter((c) => c.name === 'lineTo').length;

    const asAncestor = paint(
      [mp1, mp2, s, depTask('t2', '2026-05-04', '2026-05-08', { parentId: 's' })],
      links,
    );
    const notAncestor = paint(
      [mp1, mp2, s, depTask('t2', '2026-05-04', '2026-05-08', { parentId: null })],
      links,
    );
    expect(lineToCount(asAncestor)).toBeLessThan(lineToCount(notAncestor));
  });
});

describe('dependency layer — obstacle/halo scan intersects the visible row range (#3769)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

  it('does not grow the per-frame obstacle+halo box count with an arrow spanning thousands of off-screen rows', () => {
    // Reproduces the issue's own reported shape: source row 0, target row
    // 2,999 — the same short-range task repeated so every row carries a bar,
    // maximizing candidate obstacles in the (previously unbounded) row band.
    const ROW_COUNT = 3000;
    const tasks = Array.from({ length: ROW_COUNT }, (_, i) =>
      depTask(`row${i}`, '2026-04-06', '2026-04-10'),
    );
    const links = [depLink('row0', `row${ROW_COUNT - 1}`)];
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(800, 600);

    // Baseline: no visible-row-range supplied (the pre-#3769 shape, and the
    // shape every non-virtualized caller — including this file's other
    // `paintDependencyLayout` calls — still exercises) scans the FULL row
    // band, exactly reproducing the reported blow-up.
    paintDependencyLayout(ctx, layout, 0, 0);
    const unclamped = getLastObstacleBoxCount();
    expect(unclamped).toBeGreaterThan(2000);

    // Fixed shape: the caller passes the actual visible row band, the same
    // shape GanttEngineImpl's `_visibleRange()` supplies every frame.
    paintDependencyLayout(ctx, layout, 0, 0, undefined, undefined, { firstRow: 0, lastRow: 30 });
    const clamped = getLastObstacleBoxCount();

    // Falsification line from #3769: a p95 frame total under ~2,000 boxes
    // would have closed the issue without work. The fix must land far under
    // that floor and scale with the viewport window, not the row span.
    expect(clamped).toBeLessThan(200);
    expect(clamped).toBeLessThan(unclamped / 10);
  });

  it('does not drop a single box for an arrow that is fully inside the visible range', () => {
    // Correctness invariant: intersecting with the visible range must not
    // change anything for an arrow whose whole row span already fits inside
    // it — the fix must be a no-op for the common (non-long-span) case.
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('mid', '2026-04-13', '2026-04-17'),
      depTask('b', '2026-04-20', '2026-04-24'),
    ];
    const links = [depLink('a', 'b')];
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(800, 600);

    paintDependencyLayout(ctx, layout, 0, 0);
    const unclamped = getLastObstacleBoxCount();

    paintDependencyLayout(ctx, layout, 0, 0, undefined, undefined, { firstRow: 0, lastRow: 2 });
    const clamped = getLastObstacleBoxCount();

    expect(clamped).toBe(unclamped);
  });
});

describe('dependency layer — merge junction trunk/junction visibility culling (#4087)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

  /** `n` sequential FS-linked tasks; every 5th target also gets a second
   *  predecessor two rows back, producing the issue's ~40% merge-junction
   *  density over a long, mostly off-screen task list. */
  function buildMergeHeavyTasks(n: number): { tasks: Task[]; links: TaskLink[] } {
    const tasks: Task[] = [];
    const links: TaskLink[] = [];
    for (let i = 0; i < n; i++) {
      const day = (i % 25) + 1;
      const start = `2026-04-${String(day).padStart(2, '0')}`;
      tasks.push(depTask(`t${i}`, start, start));
      if (i === 0) continue;
      links.push(depLink(`t${i - 1}`, `t${i}`));
      if (i >= 2 && i % 5 < 2) links.push(depLink(`t${i - 2}`, `t${i}`)); // 2/5 = 40% merges
    }
    return { tasks, links };
  }

  it('keeps the pending path + junction counts at O(visible rows) for a 5k-task layout with ~40% merges, scrolled to the middle', () => {
    // Reproduces the issue's own measured shape: 5,757 fills at 5k tasks
    // pre-fix, because `collectFSPaths` walked every target in the layout
    // regardless of visibility. A ~30-row visible band (the issue's own
    // measurement at a 1400x800 viewport) must bound the per-frame count
    // regardless of total task count.
    const ROW_COUNT = 5000;
    const { tasks, links } = buildMergeHeavyTasks(ROW_COUNT);
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(1400, 800);

    const firstRow = Math.floor(ROW_COUNT / 2) - 15;
    const lastRow = firstRow + 30;
    const scrollTop = firstRow * ROW_HEIGHT;

    paintDependencyLayout(ctx, layout, 0, scrollTop, undefined, null, { firstRow, lastRow });

    // Falsification line from #4087: the fix must land far under the
    // pre-fix per-frame path count and scale with the viewport window, not
    // the 5k-task layout.
    expect(getLastPendingPathCount()).toBeLessThan(200);

    // A junction is only ever emitted for a target that resolves to a row
    // in the visible band — never more than the rows actually on screen.
    const visibleRowCount = lastRow - firstRow + 1;
    expect(getLastPendingJunctionCount()).toBeLessThanOrEqual(visibleRowCount);

    // GAP 3 (completeness-check round 2): neither count above actually
    // proves the PRE-FILTER itself is bounding the work — both can stay
    // small for reasons entirely downstream of it (e.g. every surviving
    // group degrading to a single culled arrow). Assert directly on the
    // pre-filter's own output: it must evaluate O(visible rows) groups,
    // nowhere near the ~5k total merge-target count in this layout.
    const totalTargets = ROW_COUNT - 1; // every row but the first gets a link
    expect(getLastFSGroupsEvaluated()).toBeLessThan(100);
    expect(getLastFSGroupsEvaluated()).toBeLessThan(totalTargets / 10);
  });

  it('keeps a merge trunk alive when the target row is past the row-range margin but a predecessor is inside it', () => {
    // p1/p2 land at rows 9/10 (inside the visible [0, 15] band); 9 more
    // filler rows after them push the target 't' to row 20 — 4 rows past
    // the visible range's last row plus the #4087 ±1 margin (16), the first
    // row a target-row-only pre-filter would have dropped. The span from
    // either predecessor's row to the target's row overlaps [0, 16], so
    // `groupSpanOverlapsRange` keeps the group alive — the feeder/trunk
    // crossing the viewport must not disappear.
    const before = Array.from({ length: 9 }, (_, i) =>
      depTask(`f${i}`, '2026-04-06', '2026-04-07'),
    );
    const after = Array.from({ length: 9 }, (_, i) => depTask(`g${i}`, '2026-04-06', '2026-04-07'));
    const p1 = depTask('p1', '2026-04-06', '2026-04-10');
    const p2 = depTask('p2', '2026-04-08', '2026-04-13');
    const target = depTask('t', '2026-05-04', '2026-05-08');
    const tasks = [...before, p1, p2, ...after, target];
    const links = [depLink('p1', 't'), depLink('p2', 't')];
    const layout = prepareDependencyLayout(tasks, links, scales);
    // Tall enough that the pixel offScreen test never culls on its own —
    // isolates the row-range pre-filter as the only thing under test.
    const { ctx, calls } = makeFullCtx(800, 2000);

    paintDependencyLayout(ctx, layout, 0, 0, undefined, null, { firstRow: 0, lastRow: 15 });

    expect(calls.filter((c) => c.name === 'arc').length).toBeGreaterThan(0);
  });

  it('culls a merge group entirely when neither the target nor any predecessor is near the visible row range', () => {
    const filler = Array.from({ length: 50 }, (_, i) =>
      depTask(`f${i}`, '2026-04-06', '2026-04-07'),
    );
    const p1 = depTask('p1', '2026-04-06', '2026-04-10');
    const p2 = depTask('p2', '2026-04-08', '2026-04-13');
    const target = depTask('t', '2026-05-04', '2026-05-08');
    const tasks = [...filler, p1, p2, target]; // rows 50/51/52 — far past [0, 15]
    const links = [depLink('p1', 't'), depLink('p2', 't')];
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx, calls } = makeFullCtx(800, 2000);

    paintDependencyLayout(ctx, layout, 0, 0, undefined, null, { firstRow: 0, lastRow: 15 });

    expect(getLastPendingPathCount()).toBe(0);
    expect(calls.filter((c) => c.name === 'arc')).toHaveLength(0);
  });

  it('keeps a straddling single-FS arrow whose predecessor and target sit on opposite sides of a distant visible band (#4087 BLOCKER)', () => {
    // A point-only pre-filter ("is the target's row, or a predecessor's
    // row, individually inside the margin-expanded band?") drops this
    // entirely: neither row 10 nor row 2000 is anywhere near [500, 530],
    // even though the straight feeder between them visibly crosses the
    // viewport. The auditor's reproduction of this exact shape measured
    // `getLastPendingPathCount() === 0`. The span test must catch it.
    const p = depTask('p', '2026-04-06', '2026-04-10');
    const target = depTask('t', '2026-05-04', '2026-05-08');
    const tasks: Task[] = [];
    for (let i = 0; i <= 2000; i++) {
      if (i === 10) tasks.push(p);
      else if (i === 2000) tasks.push(target);
      else tasks.push(depTask(`f${i}`, '2026-04-06', '2026-04-07'));
    }
    const links = [depLink('p', 't')];
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(800, 800);
    const firstRow = 500;
    const lastRow = 530;
    const scrollTop = firstRow * ROW_HEIGHT;

    paintDependencyLayout(ctx, layout, 0, scrollTop, undefined, null, { firstRow, lastRow });

    expect(getLastPendingPathCount()).toBeGreaterThan(0);
  });

  it('keeps a straddling merge feeder alive when one predecessor crosses the band even though the target itself is far away', () => {
    // p1 (row 10) and the target (row 2000) straddle [500, 530] exactly
    // like the single-FS case above, so `groupSpanOverlapsRange` must keep
    // the GROUP — not just a lone link — alive via p1's span alone (p2,
    // row 1990, sits entirely below the band on its own and contributes no
    // crossing span; this pins the "ANY predecessor" semantics, not just
    // "the only predecessor"). The merge target's own row is genuinely
    // nowhere near the viewport in pixel space, so the trunk/junction dot
    // correctly does not render — only the straddling feeder does. That is
    // real off-screen culling (step 1 of the fix), not the BLOCKER: the
    // BLOCKER was the pre-filter dropping the group before `pushMergeJunction`
    // ever got a chance to make that per-edge decision.
    const p1 = depTask('p1', '2026-04-06', '2026-04-10');
    const p2 = depTask('p2', '2026-04-08', '2026-04-13');
    const target = depTask('t', '2026-05-04', '2026-05-08');
    const tasks: Task[] = [];
    for (let i = 0; i <= 2000; i++) {
      if (i === 10) tasks.push(p1);
      else if (i === 1990) tasks.push(p2);
      else if (i === 2000) tasks.push(target);
      else tasks.push(depTask(`f${i}`, '2026-04-06', '2026-04-07'));
    }
    const links = [depLink('p1', 't'), depLink('p2', 't')];
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(800, 800);
    const firstRow = 500;
    const lastRow = 530;
    const scrollTop = firstRow * ROW_HEIGHT;

    paintDependencyLayout(ctx, layout, 0, scrollTop, undefined, null, { firstRow, lastRow });

    // Pre-fix (point-only pre-filter): neither predecessor's row nor the
    // target's row is near [500, 530], so the whole group — including
    // p1's genuinely-crossing feeder — was dropped before any per-edge
    // check ran, and `getLastPendingPathCount()` was 0.
    expect(getLastPendingPathCount()).toBeGreaterThan(0);
  });

  it('still keeps the 5k-task path/junction budget after the span-overlap fix', () => {
    // Re-asserts the O(visible-rows) budget with the span test in place —
    // the BLOCKER fix must not reopen the original #4087 performance issue
    // by widening the filter back to effectively unbounded.
    const ROW_COUNT = 5000;
    const { tasks, links } = buildMergeHeavyTasks(ROW_COUNT);
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(1400, 800);

    const firstRow = Math.floor(ROW_COUNT / 2) - 15;
    const lastRow = firstRow + 30;
    const scrollTop = firstRow * ROW_HEIGHT;

    paintDependencyLayout(ctx, layout, 0, scrollTop, undefined, null, { firstRow, lastRow });

    expect(getLastPendingPathCount()).toBeLessThan(200);

    const totalTargets = ROW_COUNT - 1;
    expect(getLastFSGroupsEvaluated()).toBeLessThan(100);
    expect(getLastFSGroupsEvaluated()).toBeLessThan(totalTargets / 10);
  });
});

describe('dependency layer — row-span pre-filter on non-FS (SS/FF/SF) links (#4087)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

  it('keeps a straddling SS link whose endpoints sit on opposite sides of a distant visible band', () => {
    const src = depTask('s', '2026-04-06', '2026-04-10');
    const tgt = depTask('u', '2026-05-04', '2026-05-08');
    const tasks: Task[] = [];
    for (let i = 0; i <= 2000; i++) {
      if (i === 10) tasks.push(src);
      else if (i === 2000) tasks.push(tgt);
      else tasks.push(depTask(`f${i}`, '2026-04-06', '2026-04-07'));
    }
    const links = [depLink('s', 'u', { type: 'SS' })];
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx, calls } = makeFullCtx(800, 800);
    const firstRow = 500;
    const lastRow = 530;
    const scrollTop = firstRow * ROW_HEIGHT;

    paintDependencyLayout(ctx, layout, 0, scrollTop, undefined, null, { firstRow, lastRow });

    expect(calls.filter((c) => c.name === 'bezierCurveTo').length).toBeGreaterThan(0);
  });

  it('skips a non-FS link whose row span never comes near the visible band', () => {
    const src = depTask('s', '2026-04-06', '2026-04-10');
    const tgt = depTask('u', '2026-05-04', '2026-05-08');
    // Both endpoints sit at rows 10/20 — nowhere near [500, 530] and on the
    // SAME side of it, so the row span itself never overlaps the band.
    const filler = Array.from({ length: 30 }, (_, i) =>
      depTask(`f${i}`, '2026-04-06', '2026-04-07'),
    );
    const tasks = [...filler.slice(0, 10), src, ...filler.slice(10, 19), tgt, ...filler.slice(19)];
    const links = [depLink('s', 'u', { type: 'SS' })];
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx, calls } = makeFullCtx(800, 800);

    paintDependencyLayout(ctx, layout, 0, 0, undefined, null, { firstRow: 500, lastRow: 530 });

    expect(getLastPendingPathCount()).toBe(0);
    expect(calls.filter((c) => c.name === 'bezierCurveTo')).toHaveLength(0);
  });
});

describe('dependency layer — per-frame screen-node cache (#4087)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

  // prepareDependencyLayout short-circuits to an empty layout (no `nodes`)
  // when `links` is empty, so these need at least one real FS link to get
  // a populated `nodes` map — 'a' is the link's source, never its target.
  const tasks = [
    depTask('a', '2026-04-06', '2026-04-10'),
    depTask('b', '2026-04-13', '2026-04-17'),
  ];
  const links = [depLink('a', 'b')];

  it('memoizes the projected screen node per id within one frame', () => {
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(800, 600);
    const pc = makeDepPaintContext(ctx, layout, 0, 0, new Set(), null, 0, 0);

    const first = pc.getScreen('a');
    const second = pc.getScreen('a');

    expect(first).toBeDefined();
    expect(second).toBe(first); // same object, not just equal values
  });

  it('does not carry a cached node across frames — a fresh context returns a fresh object', () => {
    const layout = prepareDependencyLayout(tasks, links, scales);
    const { ctx } = makeFullCtx(800, 600);

    const first = makeDepPaintContext(ctx, layout, 0, 0, new Set(), null, 0, 0).getScreen('a');
    const second = makeDepPaintContext(ctx, layout, 0, 0, new Set(), null, 0, 0).getScreen('a');

    expect(first).toBeDefined();
    expect(second).not.toBe(first); // different object...
    expect(second).toEqual(first); // ...with the same projected values
  });
});

describe('dependency layer — Rule 15 bridge hops (#2459)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');
  const paint = (tasks: Task[], links: TaskLink[]) => {
    const { ctx, calls } = makeFullCtx(2000, 2000);
    paintDependencyLayout(ctx, prepareDependencyLayout(tasks, links, scales), 0, 0);
    return calls;
  };

  it('lifts the horizontal segment over a crossing vertical segment', () => {
    const tasks = [
      depTask('x', '2026-04-06', '2026-04-10'), // row 0 — source of path 1
      depTask('p', '2026-04-13', '2026-04-13'), // row 1 — source of path 2
      depTask('y', '2026-04-20', '2026-04-24'), // row 2 — target of path 1
      depTask('q', '2026-04-27', '2026-04-29'), // row 3 — target of path 2
    ];
    const calls = paint(tasks, [depLink('x', 'y'), depLink('p', 'q')]);
    expect(calls.filter((c) => c.name === 'quadraticCurveTo').length).toBeGreaterThan(0);
  });

  it('emits no hop when the two arrows never cross', () => {
    const tasks = [
      depTask('x', '2026-04-06', '2026-04-10'),
      depTask('y', '2026-04-20', '2026-04-24'),
      depTask('m', '2026-05-04', '2026-05-08'),
      depTask('n', '2026-05-18', '2026-05-22'),
    ];
    const calls = paint(tasks, [depLink('x', 'y'), depLink('m', 'n')]);
    expect(calls.filter((c) => c.name === 'quadraticCurveTo')).toHaveLength(0);
  });

  it('suppresses hops that would land on an arrowhead or a corner (Rule 15.6)', () => {
    // Both crossings here sit inside HOP_ENDPOINT_CLEARANCE of a segment end,
    // so the lines cross flat rather than bridging on top of an endpoint.
    const tasks = [
      depTask('x', '2026-04-06', '2026-04-10'), // row 0
      depTask('p', '2026-04-13', '2026-04-13'), // row 1
      depTask('y', '2026-04-29', '2026-04-30'), // row 2
      depTask('q', '2026-04-27', '2026-04-29'), // row 3
    ];
    const calls = paint(tasks, [depLink('x', 'y'), depLink('p', 'q')]);
    expect(calls.filter((c) => c.name === 'quadraticCurveTo')).toHaveLength(0);
    expect(calls.filter((c) => c.name === 'lineTo').length).toBeGreaterThan(0);
  });

  it('bridges a leftward gutter sweep over every vertical that crosses it', () => {
    // 'back' routes right-to-left through the row gutter; two other arrows drop
    // their V columns straight through that sweep, so it must hop twice.
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'), // row 0
      depTask('back', '2026-04-20', '2026-04-24'), // row 1
      depTask('tgt', '2026-04-06', '2026-04-10'), // row 2
      depTask('c', '2026-04-13', '2026-04-15'), // row 3
    ];
    const calls = paint(tasks, [
      depLink('back', 'tgt'), // leftward gutter sweep at the row1/row2 boundary
      depLink('tgt', 'a'), // V climbs through that sweep
      depLink('c', 'back'), // second V through the same sweep
      depLink('a', 'c', { type: 'SS' }), // Bézier — never participates in hops
    ]);
    expect(calls.filter((c) => c.name === 'quadraticCurveTo').length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((c) => c.name === 'bezierCurveTo')).toHaveLength(1);
  });
});

describe('dependency layer — ancestry walks (#2459)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

  it('suppresses an edge to a GRANDCHILD of a summary the same source already gates', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('s', '2026-04-13', '2026-04-30', { isSummary: true }),
      depTask('mid', '2026-04-15', '2026-04-28', { isSummary: true, parentId: 's' }),
      depTask('leaf', '2026-04-20', '2026-04-24', { parentId: 'mid' }),
    ];
    const layout = prepareDependencyLayout(
      tasks,
      [depLink('a', 's'), depLink('a', 'leaf')],
      scales,
    );
    expect([...layout.fsByTarget.keys()]).toEqual(['s']);
  });

  it('keeps an edge whose parent chain is broken (parent not on the chart)', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('s', '2026-04-13', '2026-04-30', { isSummary: true }),
      depTask('orphan', '2026-04-20', '2026-04-24', { parentId: 'not-on-chart' }),
    ];
    const layout = prepareDependencyLayout(
      tasks,
      [depLink('a', 's'), depLink('a', 'orphan')],
      scales,
    );
    expect([...layout.fsByTarget.keys()].sort()).toEqual(['orphan', 's']);
  });

  it('keeps an edge whose target is uncommitted and therefore not anchorable', () => {
    const tasks = [
      depTask('a', '2026-04-06', '2026-04-10'),
      depTask('s', '2026-04-13', '2026-04-30', { isSummary: true }),
      depTask('u', '2026-04-20', '2026-04-24', { parentId: 's', plannedStart: null }),
    ];
    const layout = prepareDependencyLayout(tasks, [depLink('a', 's'), depLink('a', 'u')], scales);
    // 'u' has no anchor, so ancestry can't be proven and the edge is retained —
    // it is dropped later at paint time when getScreen finds no node.
    expect([...layout.fsByTarget.keys()].sort()).toEqual(['s', 'u']);
  });
});

describe('refreshFontScale — environments without getComputedStyle (#2459)', () => {
  it('keeps the current scale when getComputedStyle is unavailable', () => {
    const real = globalThis.getComputedStyle;
    // Simulate a non-DOM host: the helper must no-op rather than throw.
    (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = undefined;
    try {
      expect(() => refreshFontScale()).not.toThrow();
      expect(getFontScale()).toBe(1);
    } finally {
      globalThis.getComputedStyle = real;
    }
  });
});

// ---------------------------------------------------------------------------
// Sprint-window bands (#2738, ADR-0803)
// ---------------------------------------------------------------------------

describe('sprintBandFadeAlpha — band appearance ramp (#2738)', () => {
  it('starts at 0 and saturates at 1 exactly at the fade duration', () => {
    expect(sprintBandFadeAlpha(0)).toBe(0);
    expect(sprintBandFadeAlpha(SPRINT_BAND_FADE_MS)).toBe(1);
  });

  it('clamps outside the window in both directions', () => {
    expect(sprintBandFadeAlpha(-50)).toBe(0);
    expect(sprintBandFadeAlpha(SPRINT_BAND_FADE_MS * 10)).toBe(1);
  });

  it('eases out — the band is mostly opaque by the halfway point', () => {
    const half = sprintBandFadeAlpha(SPRINT_BAND_FADE_MS / 2);
    expect(half).toBeGreaterThan(0.5);
    expect(half).toBeLessThan(1);
  });

  it('is monotonically non-decreasing, so a band never flickers darker', () => {
    let prev = -1;
    for (let t = 0; t <= SPRINT_BAND_FADE_MS; t += 10) {
      const a = sprintBandFadeAlpha(t);
      expect(a).toBeGreaterThanOrEqual(prev);
      prev = a;
    }
  });
});

describe('drawSprintBands — the window on the shared timeline (#2738)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEW_W = 800;
  const VIEW_H = 600;

  function band(over: Partial<SprintBand> = {}): SprintBand {
    return {
      sprintId: 'sp1',
      name: 'Sprint 4',
      startDate: '2026-04-06',
      finishDate: '2026-04-17',
      firstRow: 1,
      lastRow: 3,
      ...over,
    };
  }

  it('draws nothing for an empty band list', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(ctx, [], scales, 0, 0, VIEW_W, VIEW_H);
    expect(calls.length).toBe(0);
  });

  it('draws nothing at alpha 0 — the first frame of a fade costs no paint', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(ctx, [band()], scales, 0, 0, VIEW_W, VIEW_H, 0);
    expect(calls.length).toBe(0);
  });

  it('washes the exact row span of the band', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(ctx, [band()], scales, 0, 0, VIEW_W, VIEW_H);

    const left = dateToLeft('2026-04-06', scales);
    // Inclusive finish — the window closes at the END of the finish day, the
    // same convention every bar uses (#950).
    const right = dateToRight('2026-04-17', scales);
    const top = 1 * ROW_HEIGHT + HEADER_HEIGHT;
    const bottom = 4 * ROW_HEIGHT + HEADER_HEIGHT;

    const wash = calls.find((c) => c.name === 'fillRect');
    expect(wash).toBeDefined();
    expect(wash!.args[0]).toBeCloseTo(left);
    expect(wash!.args[1]).toBeCloseTo(top);
    expect(wash!.args[2]).toBeCloseTo(right - left);
    expect(wash!.args[3]).toBeCloseTo(bottom - top);
  });

  it('dashes the window rules so they are not another solid vertical line', () => {
    // Under forced-colors the band edge and the today line are BOTH `Highlight`
    // at 2px — a solid rule would be pixel-identical to ADR-0103's "now" mark.
    // The dash is also what carries the window at zoom levels too narrow for the
    // name pill, where hue would otherwise be the sole cue (WCAG 1.4.1).
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(ctx, [band()], scales, 0, 0, VIEW_W, VIEW_H);
    const dashes = calls.filter((c) => c.name === 'setLineDash').map((c) => c.args[0]);
    expect(dashes.some((d) => Array.isArray(d) && d.length > 0)).toBe(true);
    // …and reset before the top/bottom hairlines, which are not window edges.
    expect(dashes.some((d) => Array.isArray(d) && d.length === 0)).toBe(true);
  });

  it('uses the sprint-band palette entries, not the bar palette', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(ctx, [band()], scales, 0, 0, VIEW_W, VIEW_H);
    const fills = calls.filter((c) => c.name === 'fillStyle').map((c) => c.args[0]);
    const strokes = calls.filter((c) => c.name === 'strokeStyle').map((c) => c.args[0]);
    expect(fills).toContain(COLOR.sprintBandFill);
    expect(strokes).toContain(COLOR.sprintBandTexture);
    expect(strokes).toContain(COLOR.sprintBandEdge);
  });

  it('reuses the scrum hue so the band and its hatched bars read as one thing', () => {
    // Vocabulary match with #2727/#2737 is the whole point — a parallel color
    // mechanism would make the band look like a different feature.
    expect(COLOR.sprintBandEdge).toBe(COLOR.deliveryScrum);
  });

  it('multiplies the whole band by alpha during a fade', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(ctx, [band()], scales, 0, 0, VIEW_W, VIEW_H, 0.4);
    const alphas = calls.filter((c) => c.name === 'globalAlpha').map((c) => c.args[0]);
    expect(alphas.length).toBeGreaterThan(0);
    for (const a of alphas) expect(a).toBe(0.4);
  });

  it('culls a band scrolled off the left of the viewport', () => {
    const { ctx, calls } = makeCtxSpy();
    const far = dateToRight('2026-04-17', scales) + 10;
    drawSprintBands(ctx, [band()], scales, far, 0, VIEW_W, VIEW_H);
    expect(calls.length).toBe(0);
  });

  it('culls a band scrolled above the header fold', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(ctx, [band()], scales, 0, 10_000, VIEW_W, VIEW_H);
    expect(calls.length).toBe(0);
  });

  it('clamps the top to below the header so it cannot bleed over the date axis', () => {
    const { ctx, calls } = makeCtxSpy();
    // Scroll the band's first row above the fold.
    drawSprintBands(
      ctx,
      [band({ firstRow: 0, lastRow: 20 })],
      scales,
      0,
      3 * ROW_HEIGHT,
      VIEW_W,
      VIEW_H,
    );
    const wash = calls.find((c) => c.name === 'fillRect');
    expect(wash).toBeDefined();
    expect(wash!.args[1]).toBe(HEADER_HEIGHT);
  });

  it('survives a zoom change by re-deriving x from the live scales', () => {
    const monthScales = buildScaleData('month', '2026-04-01', '2026-07-01');
    const quarterScales = buildScaleData('quarter', '2026-04-01', '2026-07-01');
    const at = (s: ReturnType<typeof buildScaleData>) => {
      const { ctx, calls } = makeCtxSpy();
      drawSprintBands(ctx, [band()], s, 0, 0, VIEW_W, VIEW_H);
      const wash = calls.find((c) => c.name === 'fillRect');
      return { x: wash!.args[0] as number, w: wash!.args[2] as number };
    };
    const month = at(monthScales);
    const quarter = at(quarterScales);
    // Same window, different pixel scale — the band must narrow with the zoom
    // rather than hold a cached width.
    expect(quarter.w).toBeLessThan(month.w);
    expect(quarter.w).toBeGreaterThan(0);
  });

  it('skips the wash under forced colors — an opaque region would erase the grid', () => {
    // COLOR_FORCED.sprintBandFill is the solid system `Canvas`, and this paints
    // AFTER drawGridLines: filling it would delete every day tick and row
    // separator inside the band, which is the cue a high-contrast user needs
    // most (rule 295). The hatch and the edge rules carry the window there.
    setRendererColorMode(false, true);
    try {
      const { ctx, calls } = makeCtxSpy();
      drawSprintBands(ctx, [band()], scales, 0, 0, VIEW_W, VIEW_H);
      expect(calls.filter((c) => c.name === 'fillRect')).toHaveLength(0);
      // Still drawn — the band does not vanish, it changes carrier.
      const strokes = calls.filter((c) => c.name === 'strokeStyle').map((c) => c.args[0]);
      expect(strokes).toContain(COLOR_FORCED.sprintBandEdge);
      expect(strokes).toContain(COLOR_FORCED.sprintBandTexture);
    } finally {
      setRendererColorMode(false, false);
    }
  });

  it('draws each band in a multi-band outline', () => {
    const { ctx, calls } = makeCtxSpy();
    drawSprintBands(
      ctx,
      [band({ firstRow: 0, lastRow: 1 }), band({ sprintId: 'sp2', firstRow: 3, lastRow: 4 })],
      scales,
      0,
      0,
      VIEW_W,
      VIEW_H,
    );
    expect(calls.filter((c) => c.name === 'fillRect')).toHaveLength(2);
  });
});

describe('drawCadenceRail — naming every window on the time axis (#3012)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEW_W = 800;
  const RAIL_TOP = HEADER_HEIGHT;
  const RAIL_BOTTOM = HEADER_HEIGHT + CADENCE_RAIL_HEIGHT;

  const PLANNED: CadenceSegment = {
    startDate: '2026-04-06',
    finishDate: '2026-04-17',
    label: 'Sprint 4',
    sprintIds: ['sp1'],
    active: false,
  };
  const ACTIVE: CadenceSegment = { ...PLANNED, active: true };

  it('draws each window name once', () => {
    const { ctx, calls } = makeCtxSpy();
    drawCadenceRail(ctx, [PLANNED], scales, 0, VIEW_W);
    const texts = calls.filter((c) => c.name === 'fillText').map((c) => c.args[0]);
    expect(texts).toEqual(['Sprint 4']);
  });

  it('keeps the label inside the rail band, clear of the ruler and of row 0', () => {
    // The rail's whole safety argument is that it occupies exactly
    // HEADER_HEIGHT..CHART_HEADER_HEIGHT. Ink outside that would either sit on
    // the date ruler or on the first row's bar.
    const { ctx, calls } = makeCtxSpy();
    drawCadenceRail(ctx, [PLANNED], scales, 0, VIEW_W);
    const baseline = calls.find((c) => c.name === 'fillText')!.args[2] as number;
    expect(baseline).toBeGreaterThan(RAIL_TOP);
    expect(baseline).toBeLessThan(RAIL_BOTTOM);
  });

  it('fills only the ACTIVE window, and inks it with the paired palette entry', () => {
    // Under forced-colors the fill is `Highlight`, whose only guaranteed
    // contrast partner is `HighlightText` — not the `Canvas` that
    // chipTextOnSurface resolves to.
    const active = makeCtxSpy();
    drawCadenceRail(active.ctx, [ACTIVE], scales, 0, VIEW_W);
    const activeFills = active.calls.filter((c) => c.name === 'fillStyle').map((c) => c.args[0]);
    expect(activeFills).toContain(COLOR.sprintBandEdge);
    expect(activeFills).toContain(COLOR.chipTextOnHighlight);
    expect(COLOR_FORCED.chipTextOnHighlight).toBe('HighlightText');

    const planned = makeCtxSpy();
    drawCadenceRail(planned.ctx, [PLANNED], scales, 0, VIEW_W);
    const plannedFills = planned.calls.filter((c) => c.name === 'fillStyle').map((c) => c.args[0]);
    // The backing surface is filled, the cell is not.
    expect(plannedFills).not.toContain(COLOR.sprintBandEdge);
    expect(plannedFills).toContain(COLOR.textSecondary);
  });

  it('rules the window START and never its right edge', () => {
    // Drawing both would double every internal boundary into a 2px seam that
    // reads as a gap between two adjacent sprints where there is none.
    const { ctx, calls } = makeCtxSpy();
    drawCadenceRail(ctx, [PLANNED], scales, 0, VIEW_W);
    const left = dateToLeft(PLANNED.startDate, scales);
    const right = dateToRight(PLANNED.finishDate, scales);
    const verticals = calls
      .filter((c) => c.name === 'moveTo' && (c.args[1] as number) === RAIL_TOP)
      .map((c) => c.args[0] as number);
    expect(verticals).toContainEqual(left + 0.5);
    expect(verticals).not.toContainEqual(right + 0.5);
  });

  it('omits the label on a window too narrow to name', () => {
    // A bare `…` names nothing and reads as a rendering fault. The cell's own
    // left rule still marks the boundary.
    const { ctx, calls } = makeCtxSpy();
    drawCadenceRail(
      ctx,
      [{ ...PLANNED, startDate: '2026-04-06', finishDate: '2026-04-06' }],
      scales,
      0,
      VIEW_W,
    );
    expect(calls.filter((c) => c.name === 'fillText')).toHaveLength(0);
  });

  it('keeps the name on screen when the window start is panned off', () => {
    // The third failure that made the row-anchored pill insufficient: a sprint
    // wider than the viewport was anonymous for most of its own extent.
    const { ctx, calls } = makeCtxSpy();
    const scrolled = dateToLeft('2026-04-10', scales);
    drawCadenceRail(ctx, [PLANNED], scales, scrolled, VIEW_W);
    const text = calls.find((c) => c.name === 'fillText');
    expect(text).toBeDefined();
    expect(text!.args[0]).toBe('Sprint 4');
    expect(text!.args[1] as number).toBeGreaterThanOrEqual(0);
  });

  it('draws nothing at all with no segments — a waterfall project keeps its pixels', () => {
    const { ctx, calls } = makeCtxSpy();
    drawCadenceRail(ctx, [], scales, 0, VIEW_W);
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// #3040 — the outline and the canvas draw the mode from ONE value
// ---------------------------------------------------------------------------

describe('delivery-mode mark reads the outline rollup (#3040)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;
  const styles = (calls: Array<{ name: string; args: unknown[] }>, kind: string): unknown[] =>
    calls.filter((c) => c.name === kind).map((c) => c.args[0]);
  /** Gutter bands are the 3px-wide fillRects; the bar fill is full width. */
  const gutterBands = (calls: Array<{ name: string; args: unknown[] }>) =>
    calls.filter((c) => c.name === 'fillRect' && c.args[2] === 3);
  /** The summary bar's top edge, from the roundRect it fills itself with. */
  const barTopOf = (calls: Array<{ name: string; args: unknown[] }>) =>
    calls.find((c) => c.name === 'roundRect')!.args[1] as number;

  afterEach(() => setRendererRowModes(new Map()));

  it('draws the ROLLED-UP mode on a phase, not the phase’s own stored field', () => {
    // The #3040 case exactly: phase 4 was cascaded to scrum, child 4.1 kept a
    // waterfall override, so `computeRowModes` reads the phase MIXED while its own
    // `delivery_mode` still says scrum.
    const phase = { ...SUMMARY_TASK, id: 'p1', deliveryMode: 'scrum' } as Task;
    setRendererRowModes(
      new Map([['p1', { kind: 'mixed', parts: ['waterfall', 'scrum'] } as const]]),
    );
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, phase, 0, scales, 0, false);
    const bands = gutterBands(calls);
    expect(bands).toHaveLength(1);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.deliveryScrum);
    // HALF height, not the full-height band the row's own scrum field would give
    // — the waterfall half is a gap, so band GEOMETRY is what says "mixed".
    expect(bands[0].args[3] as number).toBeLessThan(SUMMARY_BAR_HEIGHT * 0.6);
    // ...and it sits in the LOWER slot, because `waterfall` is first in canonical order.
    expect(bands[0].args[1] as number).toBeGreaterThan(barTopOf(calls));
  });

  it('draws a full-height band for a single-mode phase, so a mixed row is not just a shorter one', () => {
    const phase = { ...SUMMARY_TASK, id: 'p1' } as Task;
    setRendererRowModes(new Map([['p1', { kind: 'scrum', parts: ['scrum'] } as const]]));
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, phase, 0, scales, 0, false);
    const bands = gutterBands(calls);
    expect(bands).toHaveLength(1);
    expect(bands[0].args[3]).toBe(SUMMARY_BAR_HEIGHT);
  });

  it('separates two drawn bands by a gap — the split survives forced-colors, where every delivery hue is CanvasText', () => {
    const phase = { ...SUMMARY_TASK, id: 'p1' } as Task;
    setRendererRowModes(new Map([['p1', { kind: 'mixed', parts: ['scrum', 'kanban'] } as const]]));
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, phase, 0, scales, 0, false);
    const bands = gutterBands(calls);
    expect(bands).toHaveLength(2);
    const [first, second] = bands;
    const firstBottom = (first.args[1] as number) + (first.args[3] as number);
    // A gap, not an abutment: two touching bands in one color read as one band.
    expect(second.args[1] as number).toBeGreaterThan(firstBottom);
  });

  it('never paints a waterfall band in the bar’s own fill color — the slot is left empty', () => {
    // `--ink-2`, the outline's neutral for waterfall, maps to `barSummary` on the
    // canvas, which IS a phase bar's fill. A waterfall band would be the bar painted
    // onto itself: invisible, and indistinguishable from a single-mode row.
    const phase = { ...SUMMARY_TASK, id: 'p1' } as Task;
    setRendererRowModes(
      new Map([['p1', { kind: 'mixed', parts: ['waterfall', 'kanban'] } as const]]),
    );
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, phase, 0, scales, 0, false);
    expect(gutterBands(calls)).toHaveLength(1);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.deliveryKanban);
  });

  it('draws the phase gutter AFTER the diamond end-caps, which would otherwise cover it', () => {
    // The left cap is a 12px square rotated 45°, so it reaches 8.49px right of
    // barLeft at the row centerline — over the whole 3px gutter, in barSummary.
    // Painted before the caps the mark is invisible on every phase.
    const phase = { ...SUMMARY_TASK, id: 'p1' } as Task;
    setRendererRowModes(new Map([['p1', { kind: 'scrum', parts: ['scrum'] } as const]]));
    const { ctx, calls } = makeCtxSpy();
    drawSummaryBar(ctx, phase, 0, scales, 0, false);
    const lastCapRotate = calls.map((c) => c.name).lastIndexOf('rotate');
    const gutterIdx = calls.findIndex((c) => c.name === 'fillRect' && c.args[2] === 3);
    expect(lastCapRotate).toBeGreaterThan(-1);
    expect(gutterIdx).toBeGreaterThan(lastCapRotate);
  });

  it('draws NO body texture for mixed — two overlaid textures would name a mode neither half has', () => {
    const leaf = makeBarTask({ deliveryMode: 'scrum' });
    setRendererRowModes(
      new Map([[leaf.id, { kind: 'mixed', parts: ['waterfall', 'scrum'] } as const]]),
    );
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, leaf, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'strokeStyle')).not.toContain(COLOR.deliveryTexture);
  });

  it('falls back to the row’s own field when no rollup is pushed (program schedule)', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, makeBarTask({ deliveryMode: 'scrum' }), 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.deliveryScrum);
  });

  it('keeps the milestone cross-hatch ahead of the rollup — computeRowModes cannot describe a milestone', () => {
    // `contributedMode` returns null for a milestone so a gate inside a scrum
    // phase does not read MIXED; consulting the rollup here would silently
    // report `waterfall` and drop the mark this edge case has drawn since #2727.
    const t = makeBarTask({ deliveryMode: 'milestone' });
    setRendererRowModes(new Map([[t.id, { kind: 'waterfall', parts: ['waterfall'] } as const]]));
    const { ctx, calls } = makeCtxSpy();
    drawTaskBar(ctx, t, 0, scales, 0, false, VIEWPORT_W);
    expect(styles(calls, 'fillStyle')).toContain(COLOR.milestone);
  });
});

describe('working-time shading (#1498)', () => {
  /** ISO dates of the day columns drawGridLines shades, recovered from fillRect x. */
  function shadedDays(workingTime?: {
    mask: number;
    exceptions: { start: string; end: string }[];
  }) {
    const { ctx, calls } = makeCtxSpy();
    (ctx as unknown as { canvas: { width: number; height: number } }).canvas = {
      width: 100_000,
      height: 600,
    };
    drawGridLines(ctx, DAY_SCALES, 0, 0, 600, 0, 1, workingTime);
    const startMs = DAY_SCALES.start.getTime();
    return argsOf(calls, 'fillRect')
      .map((a) => new Date(startMs + Math.round((a[0] as number) / (a[2] as number)) * 86_400_000))
      .map((d) => d.toISOString().slice(0, 10));
  }

  it('defaults to Saturday and Sunday when no calendar is supplied', () => {
    const days = shadedDays();
    expect(days).toContain('2026-04-04'); // Sat
    expect(days).toContain('2026-04-05'); // Sun
    expect(days).not.toContain('2026-04-03'); // Fri
    expect(days).not.toContain('2026-04-06'); // Mon
  });

  it('shades exactly the days a Sun–Thu mask blocks (Fri and Sat)', () => {
    // Mon=1 Tue=2 Wed=4 Thu=8 Fri=16 Sat=32 Sun=64 → Sun–Thu = 64+1+2+4+8
    const days = shadedDays({ mask: 79, exceptions: [] });
    expect(days).toContain('2026-04-03'); // Fri shaded
    expect(days).toContain('2026-04-04'); // Sat shaded
    expect(days).not.toContain('2026-04-05'); // Sun is a working day
    expect(days).not.toContain('2026-04-06'); // Mon working
  });

  it('shades a four-day week (Fri, Sat, Sun off)', () => {
    const days = shadedDays({ mask: 15, exceptions: [] });
    expect(days).toEqual(expect.arrayContaining(['2026-04-03', '2026-04-04', '2026-04-05']));
    expect(days).not.toContain('2026-04-02'); // Thu working
  });

  it('shades holidays and shutdown ranges on otherwise working days', () => {
    const days = shadedDays({
      mask: 31,
      exceptions: [
        { start: '2026-04-08', end: '2026-04-08' }, // a Wed holiday
        { start: '2026-04-14', end: '2026-04-16' }, // a Tue–Thu shutdown
      ],
    });
    for (const d of ['2026-04-08', '2026-04-14', '2026-04-15', '2026-04-16']) {
      expect(days).toContain(d);
    }
    expect(days).not.toContain('2026-04-09');
    expect(days).not.toContain('2026-04-13');
  });

  it('matches holiday ranges via the expanded-day set, inclusive of both ends', () => {
    const wt = { mask: 31, exceptions: [{ start: '2026-04-08', end: '2026-04-10' }] };
    expect(isNonWorkingDay(new Date('2026-04-07T00:00:00Z'), wt)).toBe(false);
    expect(isNonWorkingDay(new Date('2026-04-08T00:00:00Z'), wt)).toBe(true);
    expect(isNonWorkingDay(new Date('2026-04-09T12:00:00Z'), wt)).toBe(true);
    expect(isNonWorkingDay(new Date('2026-04-10T00:00:00Z'), wt)).toBe(true);
    expect(isNonWorkingDay(new Date('2026-04-13T00:00:00Z'), wt)).toBe(false);
  });

  it('reads the weekday in UTC, never the local getter', () => {
    // 23:30 UTC Friday must stay a Friday for a viewer in any timezone.
    expect(isNonWorkingDay(new Date('2026-04-03T23:30:00Z'), { mask: 31, exceptions: [] })).toBe(
      false,
    );
    expect(isNonWorkingDay(new Date('2026-04-04T00:00:00Z'), { mask: 31, exceptions: [] })).toBe(
      true,
    );
  });
});

describe('drawTaskBarLabel — label collision suppression (#2434)', () => {
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const pred = makeBarTask({ id: 'p', name: 'Pred', start: '2026-04-02', finish: '2026-04-06' });
  const target = makeBarTask({
    id: 't',
    name: 'Target',
    start: '2026-04-20',
    finish: '2026-04-28',
  });
  const tasks = [pred, target];
  const links = [depLink('p', 't')];
  // A viewport just past the bar's right edge forces the label to flip left of the bar,
  // which is exactly where the incoming arrowhead lands.
  const flipViewport = () => dateToRight(target.finish, scales) + 10;
  function makeArrowCtx() {
    const { ctx, calls } = makeCtxSpy();
    const aug = ctx as unknown as Record<string, unknown>;
    aug.canvas = { width: 800, height: 600 };
    aug.bezierCurveTo = vi.fn();
    aug.quadraticCurveTo = vi.fn();
    aug.closePath = vi.fn(() => {
      calls.push({ name: 'closePath', args: [] });
    });
    return { ctx, calls };
  }
  const nameCalls = (calls: Array<{ name: string; args: unknown[] }>) =>
    calls.filter((c) => c.name === 'fillText' && c.args[0] === 'Target');

  it('control: the flipped-left label draws when no arrow is routed into it', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBarLabel(ctx, target, 1, scales, 0, flipViewport());
    expect(nameCalls(calls)).toHaveLength(1);
  });

  it('suppresses a label that would overdraw an arrowhead', () => {
    const arrows = makeArrowCtx();
    paintDependencyLayout(arrows.ctx, prepareDependencyLayout(tasks, links, scales), 0, 0);
    const { ctx, calls } = makeCtxSpy();
    drawTaskBarLabel(ctx, target, 1, scales, 0, flipViewport());
    expect(nameCalls(calls)).toHaveLength(0);
  });

  // ---- geometry recovered from the recorded canvas calls --------------------
  interface Box {
    left: number;
    right: number;
    top: number;
    bottom: number;
  }
  const overlaps = (a: Box, b: Box) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  type Calls = Array<{ name: string; args: unknown[] }>;
  const CHAR_W = 6;
  const withCharWidths = (ctx: CanvasRenderingContext2D) =>
    (ctx.measureText as ReturnType<typeof vi.fn>).mockImplementation((t: string) => ({
      width: t.length * CHAR_W,
    }));
  /** Drawn name runs as measured boxes (fillText only — strokeText is the halo). */
  const textRuns = (calls: Calls) =>
    calls
      .filter((c) => c.name === 'fillText')
      .map((c) => {
        const [text, x, y] = c.args as [string, number, number];
        return {
          text,
          box: { left: x, right: x + text.length * CHAR_W, top: y - 6, bottom: y + 6 } as Box,
        };
      });
  /** Arrowhead triangles (closed 3-point fills) and open-polyline vertical segments. */
  function arrowGeometry(calls: Calls) {
    const heads: Box[] = [];
    const verticals: Array<{ x: number; y0: number; y1: number }> = [];
    let pts: Array<{ x: number; y: number }> = [];
    let closed = false;
    for (const c of calls) {
      if (c.name === 'beginPath') {
        pts = [];
        closed = false;
      } else if (c.name === 'moveTo' || c.name === 'lineTo') {
        pts.push({ x: c.args[0] as number, y: c.args[1] as number });
      } else if (c.name === 'closePath') {
        closed = true;
      } else if (c.name === 'fill' && closed && pts.length === 3) {
        const xs = pts.map((p) => p.x);
        const ys = pts.map((p) => p.y);
        heads.push({
          left: Math.min(...xs),
          right: Math.max(...xs),
          top: Math.min(...ys),
          bottom: Math.max(...ys),
        });
      } else if (c.name === 'stroke' && !closed) {
        for (let i = 1; i < pts.length; i++) {
          if (Math.abs(pts[i].x - pts[i - 1].x) < 0.5 && pts[i].y !== pts[i - 1].y) {
            verticals.push({ x: pts[i].x, y0: pts[i - 1].y, y1: pts[i].y });
          }
        }
      }
    }
    return { heads, verticals };
  }
  /** A vertical segment's span over rows it passes THROUGH (half a row off each end). */
  const throughBox = (v: { x: number; y0: number; y1: number }): Box | null => {
    const top = Math.min(v.y0, v.y1) + ROW_HEIGHT / 2;
    const bottom = Math.max(v.y0, v.y1) - ROW_HEIGHT / 2;
    return bottom > top ? { left: v.x - 1, right: v.x + 1, top, bottom } : null;
  };
  const pipeline = (rows: Task[], rowLinks: TaskLink[], z: GanttScaleData) => {
    const arrows = makeArrowCtx();
    paintDependencyLayout(arrows.ctx, prepareDependencyLayout(rows, rowLinks, z), 0, 0);
    const geo = arrowGeometry(arrows.calls);
    const labels = makeCtxSpy();
    withCharWidths(labels.ctx);
    rows.forEach((t, i) => drawTaskBarLabel(labels.ctx, t, i, z, 0, 4000));
    return { geo, runs: textRuns(labels.calls) };
  };

  // Crossing links (p0->t3, p1->t4, p2->t3) over bars that end just short of their
  // successors, so trunks run down through rows whose labels sit right of the bar.
  const crossRows = [
    depTask('c0', '2026-04-01', '2026-04-14', { name: 'Crossing source zero' }),
    depTask('c1', '2026-04-01', '2026-04-14', { name: 'Crossing source one' }),
    depTask('c2', '2026-04-01', '2026-04-14', { name: 'Crossing source two' }),
    depTask('c3', '2026-04-17', '2026-04-24', { name: 'Crossing target three' }),
    depTask('c4', '2026-04-17', '2026-04-24', { name: 'Crossing target four' }),
  ];
  const crossLinks = [depLink('c0', 'c3'), depLink('c1', 'c4'), depLink('c2', 'c3')];

  it.each(['day', 'week', 'month'] as const)(
    'at the %s tier no two text runs overlap and no label overdraws an arrowhead or vertical arrow segment',
    (zoom) => {
      const z = buildScaleData(zoom, '2026-04-01', '2026-05-01');
      const { geo, runs } = pipeline(crossRows, crossLinks, z);
      // Not vacuous: the fixture must route arrows and still paint some labels.
      expect(geo.heads.length).toBeGreaterThan(0);
      expect(runs.length).toBeGreaterThan(0);
      for (let i = 0; i < runs.length; i++) {
        for (let j = i + 1; j < runs.length; j++) {
          expect(overlaps(runs[i].box, runs[j].box), `${runs[i].text} x ${runs[j].text}`).toBe(
            false,
          );
        }
        for (const h of geo.heads) expect(overlaps(runs[i].box, h), runs[i].text).toBe(false);
        for (const v of geo.verticals) {
          const t = throughBox(v);
          if (t) expect(overlaps(runs[i].box, t), runs[i].text).toBe(false);
        }
      }
    },
  );

  describe('vertical pass-through keep-out', () => {
    // Source row 0 -> target row 3: the trunk drops through rows 1 and 2, whose
    // labels (right of a bar ending just before the trunk) straddle its x.
    const rows = [
      depTask('v0', '2026-04-01', '2026-04-14', { name: 'Source label' }),
      depTask('v1', '2026-04-01', '2026-04-14', { name: 'Middle row one label' }),
      depTask('v2', '2026-04-01', '2026-04-14', { name: 'Middle row two label' }),
      depTask('v3', '2026-04-20', '2026-04-27', { name: 'Target label' }),
    ];
    const names = (runs: Array<{ text: string }>) => runs.map((r) => r.text);

    it('control: with no arrows routed, every label draws', () => {
      const labels = makeCtxSpy();
      withCharWidths(labels.ctx);
      rows.forEach((t, i) => drawTaskBarLabel(labels.ctx, t, i, scales, 0, 4000));
      expect(names(textRuns(labels.calls))).toEqual(rows.map((t) => t.name));
    });

    it('suppresses labels the trunk passes through but keeps the endpoint rows', () => {
      const { geo, runs } = pipeline(rows, [depLink('v0', 'v3')], scales);
      expect(geo.verticals.some((v) => throughBox(v))).toBe(true);
      const drawn = names(runs);
      expect(drawn).not.toContain('Middle row one label');
      expect(drawn).not.toContain('Middle row two label');
      // The source row holds the trunk's own origin; the half-row shrink spares it.
      expect(drawn).toContain('Source label');
      expect(drawn).toContain('Target label');
    });
  });

  it('clears keep-outs on the next frame, so a label returns once the arrow is gone', () => {
    const arrows = makeArrowCtx();
    paintDependencyLayout(arrows.ctx, prepareDependencyLayout(tasks, links, scales), 0, 0);
    paintDependencyLayout(arrows.ctx, prepareDependencyLayout(tasks, [], scales), 0, 0);
    const { ctx, calls } = makeCtxSpy();
    drawTaskBarLabel(ctx, target, 1, scales, 0, flipViewport());
    expect(nameCalls(calls)).toHaveLength(1);
  });

  it('repainting the same row replaces its own history instead of suppressing itself', () => {
    const { ctx, calls } = makeCtxSpy();
    drawTaskBarLabel(ctx, target, 1, scales, 0, 2000);
    drawTaskBarLabel(ctx, target, 1, scales, 0, 2000);
    expect(nameCalls(calls)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Draw-site font selection at 200% text zoom (#2288)
//
// The helper tests above only prove what barChipFont() & co. RETURN. These prove
// each draw site actually assigns them: reverting `ctx.font = barChipFont()` to
// the uncapped font at a call site fails here.
// ---------------------------------------------------------------------------

describe('draw sites use the capped fonts at scale 2 (#2288)', () => {
  const realGetComputedStyle = globalThis.getComputedStyle;
  const scales = buildScaleData('week', '2026-04-01', '2026-05-01');
  const VIEWPORT_W = 800;
  const base = {
    taskNamePlacement: 'next' as const,
    showProgressPills: true,
    showSprintBands: true,
  };

  beforeEach(() => {
    globalThis.getComputedStyle = vi.fn(
      () => ({ fontSize: '32px' }) as unknown as CSSStyleDeclaration,
    );
    refreshFontScale();
  });
  afterEach(() => {
    globalThis.getComputedStyle = vi.fn(
      () => ({ fontSize: '16px' }) as unknown as CSSStyleDeclaration,
    );
    refreshFontScale();
    globalThis.getComputedStyle = realGetComputedStyle;
    setRendererChartOptions(base);
  });

  it('is scale 2 (guards the premise of every test below)', () => {
    expect(getFontScale()).toBe(2);
  });

  it('draws the % chip at 11px and the assignee initials at 14px on a wide bar', () => {
    const { ctx, textFonts } = makeCtxSpy();
    const task = makeBarTask({
      progress: 50,
      assignees: [{ name: 'Jane Doe' }] as unknown as Task['assignees'],
    });
    drawTaskBar(ctx, task, 0, scales, 0, false, VIEWPORT_W);
    const chip = textFonts.find((t) => t.text === '50%');
    const initials = textFonts.find((t) => t.text === 'JD');
    expect(chip?.font).toBe('11px "JetBrains Mono", monospace');
    expect(initials?.font).toBe('14px Inter, system-ui, sans-serif');
  });

  it('draws the near-critical diamond at 14px', () => {
    setRendererChartOptions({ ...base, criticalAtRest: { nearCriticalDays: 5 } });
    const { ctx, textFonts } = makeCtxSpy();
    drawTaskBar(
      ctx,
      makeBarTask({ progress: 40, isCritical: false, totalFloat: 2 }),
      0,
      scales,
      0,
      false,
      VIEWPORT_W,
    );
    const glyph = textFonts.find((t) => t.text === '\u25C6');
    expect(glyph?.font).toBe('14px Inter, system-ui, sans-serif');
  });

  it('draws the cadence-rail label at 14px', () => {
    const { ctx, textFonts } = makeCtxSpy();
    drawCadenceRail(
      ctx,
      [
        {
          startDate: '2026-04-06',
          finishDate: '2026-04-17',
          label: 'Sprint 4',
          sprintIds: ['sp1'],
          active: false,
        },
      ],
      scales,
      0,
      800,
    );
    const label = textFonts.find((t) => t.text === 'Sprint 4');
    expect(label?.font).toBe('14px Inter, system-ui, sans-serif');
  });

  it('draws every timeline header label at the capped 12px, inside the 14px rows', () => {
    const { ctx, textFonts } = makeCtxSpy();
    drawTimelineHeader(ctx, scales, 0, 800);
    expect(textFonts.length).toBeGreaterThan(0);
    for (const t of textFonts) expect(t.font).toBe('12px Inter, system-ui, sans-serif');
    expect(headerFont()).toBe('12px Inter, system-ui, sans-serif');
  });

  it('header font is 11px at scale 1 (byte-identical to the pre-cap draw) and shrinks below it', () => {
    globalThis.getComputedStyle = vi.fn(
      () => ({ fontSize: '16px' }) as unknown as CSSStyleDeclaration,
    );
    refreshFontScale();
    expect(headerFont()).toBe('11px Inter, system-ui, sans-serif');
    globalThis.getComputedStyle = vi.fn(
      () => ({ fontSize: '12px' }) as unknown as CSSStyleDeclaration,
    );
    refreshFontScale();
    expect(headerFont()).toBe('8px Inter, system-ui, sans-serif');
  });
});
