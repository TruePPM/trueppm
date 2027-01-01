import { describe, it, expect, vi } from 'vitest';
import {
  BASELINE_MARK_MIN_DAYS,
  baselineSlipDays,
  drawBaselineMilestoneGhost,
  drawBaselineSummarySlip,
  drawBaselineTaskSlipLabel,
  drawBaselineTaskWhisker,
  baselineMarkDays,
  formatSlipLabel,
  hasBaselineSlipMarks,
  pickPalette,
  resetLabelPlacement,
  setRendererColorMode,
} from './GanttRenderer';
import { buildScaleData, dateToRight, isoDayDelta, milestoneX } from './GanttScaleData';
import type { Task } from '@/types';

const scales = buildScaleData('week', '2026-04-01', '2026-06-01');

const summary = (finish: string) =>
  ({ id: 's', start: '2026-04-06', finish, isSummary: true, isMilestone: false }) as Task;
const milestone = (start: string) =>
  ({
    id: 'm',
    start,
    finish: start,
    isSummary: false,
    isMilestone: true,
    plannedStart: start,
  }) as Task;

function fakeCtx() {
  const calls: string[] = [];
  const rec = (n: string) => vi.fn(() => void calls.push(n));
  const ctx = {
    calls,
    save: rec('save'),
    restore: rec('restore'),
    beginPath: rec('beginPath'),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    rect: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    stroke: rec('stroke'),
    fill: rec('fill'),
    strokeText: rec('strokeText'),
    fillText: vi.fn(),
    measureText: () => ({ width: 10 }),
  };
  return ctx as unknown as CanvasRenderingContext2D & typeof ctx;
}

describe('isoDayDelta / formatSlipLabel (#5065)', () => {
  it('is signed whole calendar days', () => {
    expect(isoDayDelta('2026-04-06', '2026-04-11')).toBe(5);
    expect(isoDayDelta('2026-04-11', '2026-04-06')).toBe(-5);
    expect(formatSlipLabel(5)).toBe('+5d');
    expect(formatSlipLabel(-3)).toBe('−3d');
  });
});

describe('baselineSlipDays (#5065)', () => {
  it('is null when nothing moved by the threshold, for tasks and without a baseline', () => {
    const b = { start: '2026-04-06', finish: '2026-04-10' };
    expect(baselineSlipDays(summary('2026-04-10'), b)).toBeNull();
    expect(baselineSlipDays(summary('2026-04-15'), undefined)).toBeNull();
    expect(baselineSlipDays({ ...summary('2026-04-15'), isSummary: false } as Task, b)).toBeNull();
    expect(BASELINE_MARK_MIN_DAYS).toBe(1);
  });

  it('reads summary slip off the finish and milestone slip off the date', () => {
    const b = { start: '2026-04-06', finish: '2026-04-10' };
    expect(baselineSlipDays(summary('2026-04-15'), b)).toBe(5);
    expect(baselineSlipDays(summary('2026-04-08'), b)).toBe(-2);
    expect(
      baselineSlipDays(milestone('2026-04-13'), { start: '2026-04-10', finish: '2026-04-10' }),
    ).toBe(3);
  });

  it('honors a larger threshold', () => {
    const b = { start: '2026-04-06', finish: '2026-04-10' };
    expect(baselineSlipDays(summary('2026-04-12'), b, 3)).toBeNull();
    expect(baselineSlipDays(summary('2026-04-13'), b, 3)).toBe(3);
  });
});

describe('drawBaselineSummarySlip (#5065)', () => {
  it('draws a whisker from baseline finish to live finish and a signed label, no outline', () => {
    const ctx = fakeCtx();
    const b = { start: '2026-04-06', finish: '2026-04-10' };
    drawBaselineSummarySlip(ctx, summary('2026-04-15'), b, 0, scales, 20);
    const baseX = dateToRight('2026-04-10', scales) - 20;
    expect(ctx.lineTo).toHaveBeenCalledWith(baseX, expect.any(Number));
    expect(ctx.fillText).toHaveBeenCalledWith('+5d', expect.any(Number), expect.any(Number));
    expect(ctx.fill).not.toHaveBeenCalled();
  });

  it('starts the label past the link stubs at the end of the bar (#5134)', () => {
    const labelX = (baseline: string, lead: number) => {
      const ctx = fakeCtx();
      const b = { start: '2026-04-06', finish: baseline };
      drawBaselineSummarySlip(ctx, summary('2026-04-15'), b, 0, scales, 0, 5, lead);
      return (ctx.fillText as ReturnType<typeof vi.fn>).mock.calls[0][1] as number;
    };
    const live = dateToRight('2026-04-15', scales);
    expect(labelX('2026-04-10', 180)).toBe(live + 180 + 4);
    // A baseline end beyond the stubs still places the label itself.
    expect(labelX('2026-05-29', 20)).toBe(dateToRight('2026-05-29', scales) + 10);
  });

  it('draws nothing for an on-plan summary', () => {
    const ctx = fakeCtx();
    drawBaselineSummarySlip(
      ctx,
      summary('2026-04-10'),
      { start: '2026-04-06', finish: '2026-04-10' },
      0,
      scales,
      0,
    );
    expect(ctx.save).not.toHaveBeenCalled();
    expect(ctx.fillText).not.toHaveBeenCalled();
  });
});

describe('drawBaselineMilestoneGhost (#5065)', () => {
  const b = { start: '2026-04-10', finish: '2026-04-10' };

  it('draws a hollow diamond at the baseline date joined by a whisker to the live diamond', () => {
    const ctx = fakeCtx();
    drawBaselineMilestoneGhost(ctx, milestone('2026-04-15'), b, 2, scales, 0);
    expect(ctx.translate).toHaveBeenCalledWith(
      milestoneX('2026-04-10', undefined, scales),
      expect.any(Number),
    );
    expect(ctx.rect).toHaveBeenCalledTimes(1);
    expect(ctx.stroke).toHaveBeenCalledTimes(2); // whisker + hollow diamond
    expect(ctx.fill).not.toHaveBeenCalled();
  });

  it('draws nothing when the milestone did not move', () => {
    const ctx = fakeCtx();
    drawBaselineMilestoneGhost(ctx, milestone('2026-04-10'), b, 2, scales, 0);
    expect(ctx.save).not.toHaveBeenCalled();
  });
});

describe('hasBaselineSlipMarks (#5065)', () => {
  const dates = new Map([
    ['s', { start: '2026-04-06', finish: '2026-04-10' }],
    ['m', { start: '2026-04-10', finish: '2026-04-10' }],
  ]);
  it('does not count a slipped milestone that is uncommitted (it draws nothing)', () => {
    const uncommitted = { ...milestone('2026-04-15'), plannedStart: null, sprintId: null } as Task;
    expect(hasBaselineSlipMarks([uncommitted], dates)).toBe(false);
    const ctx = fakeCtx();
    drawBaselineMilestoneGhost(ctx, uncommitted, dates.get('m')!, 0, scales, 0);
    expect(ctx.save).not.toHaveBeenCalled();
  });

  it('is true only while some summary/milestone moved', () => {
    expect(hasBaselineSlipMarks([summary('2026-04-15')], dates)).toBe(true);
    expect(hasBaselineSlipMarks([summary('2026-04-10'), milestone('2026-04-10')], dates)).toBe(
      false,
    );
    expect(hasBaselineSlipMarks([summary('2026-04-15')], null)).toBe(false);
  });
});

describe('task slip marks from the server moves (ADR-1485)', () => {
  const task = (finish: string) =>
    ({ id: 't', start: '2026-04-06', finish, isSummary: false, isMilestone: false }) as Task;
  const b = { start: '2026-04-06', finish: '2026-04-10' };
  const moves = (finish: number | null) => ({
    byTask: new Map([['t', { start: 2, finish }]]),
    all: false,
  });

  it('prints the days the server sent, for any row it lists', () => {
    // 2026-04-10 to 04-15 is 5 calendar days and 3 working days: the 3 is the server's.
    expect(baselineMarkDays(task('2026-04-15'), b, moves(3))).toBe(3);
    expect(baselineMarkDays(summary('2026-04-15'), b, moves(3))).toBeNull(); // not listed
    expect(baselineMarkDays(task('2026-04-10'), b, moves(0))).toBeNull(); // only its start moved
    expect(baselineMarkDays(task('2026-04-15'), undefined, moves(3))).toBeNull();
    expect(baselineMarkDays(task('2026-04-15'), b, null)).toBeNull(); // no moves: no task marks
    const uncommitted = { ...milestone('2026-04-15'), id: 't', plannedStart: undefined } as Task;
    expect(baselineMarkDays(uncommitted, b, moves(3))).toBeNull();
    expect(hasBaselineSlipMarks([task('2026-04-15')], new Map([['t', b]]), moves(3))).toBe(true);
  });

  it('draws a whisker from the baseline finish to a later finish, and none for an early one', () => {
    const late = fakeCtx();
    drawBaselineTaskWhisker(late, task('2026-04-15'), b, 0, scales, 20, 3);
    expect(vi.mocked(late.moveTo).mock.calls[0][0]).toBe(dateToRight('2026-04-10', scales) - 20);
    expect(vi.mocked(late.lineTo).mock.calls[0][0]).toBe(dateToRight('2026-04-15', scales) - 20);
    const early = fakeCtx();
    drawBaselineTaskWhisker(early, task('2026-04-08'), b, 0, scales, 20, -2);
    expect(early.stroke).not.toHaveBeenCalled();
  });

  it.each([
    ['light', false, false],
    ['dark', true, false],
    ['forced colors', false, true],
  ])('labels late "+3d" and early "−2d early" in plain ink (%s)', (_name, dark, forced) => {
    setRendererColorMode(dark, forced);
    resetLabelPlacement();
    const ctx = fakeCtx();
    const lead = drawBaselineTaskSlipLabel(ctx, task('2026-04-15'), 0, scales, 0, 3);
    expect(lead).toBeGreaterThan(10);
    expect(vi.mocked(ctx.fillText).mock.calls[0][0]).toBe('+3d');
    expect(ctx.fillStyle).toBe(pickPalette(dark, forced).textSecondary);
    drawBaselineTaskSlipLabel(ctx, task('2026-04-08'), 1, scales, 0, -2);
    expect(vi.mocked(ctx.fillText).mock.calls[1][0]).toBe('−2d early');
    expect(ctx.fillStyle).toBe(pickPalette(dark, forced).textSecondary);
    drawBaselineTaskWhisker(ctx, task('2026-04-15'), b, 0, scales, 0, 3);
    expect(ctx.strokeStyle).toBe(pickPalette(dark, forced).ghostBorder);
    setRendererColorMode(false);
  });
});
