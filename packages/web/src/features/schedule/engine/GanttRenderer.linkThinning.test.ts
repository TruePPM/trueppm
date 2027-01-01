import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task, TaskLink } from '@/types';
import {
  getLastPendingPathCount,
  getRendererChartOptions,
  paintDependencyLayout,
  pickPalette,
  prepareDependencyLayout,
  setRendererColorMode,
  setRendererChartOptions,
} from './GanttRenderer';
import { buildScaleData } from './GanttScaleData';
import { isStubSpan } from './ganttLayers';

const scales = buildScaleData('week', '2026-04-01', '2026-08-01');
const SOURCES = 7;
const row = (id: string, start: string, finish: string, isCritical = false) =>
  ({ id, start, finish, plannedStart: start, isCritical, parentId: null }) as Task;
const plan = (critical = false) => [
  ...Array.from({ length: SOURCES }, (_, i) =>
    row(`s${i}`, '2026-04-06', '2026-04-10', critical && i === 0),
  ),
  row('merge', '2026-05-04', '2026-05-08', critical),
];
const LINKS = Array.from(
  { length: SOURCES },
  (_, i) => ({ id: `l${i}`, sourceId: `s${i}`, targetId: 'merge', type: 'FS', lag: 0 }) as TaskLink,
);
const NONE: ReadonlySet<string> = new Set();

function fakeCtx() {
  const fillText = vi.fn();
  const ctx = new Proxy({} as Record<string, unknown>, {
    get(target, key: string) {
      if (key === 'canvas') return { width: 2000, height: 900 };
      if (key === 'fillText') return fillText;
      if (key === 'measureText') return () => ({ width: 10 });
      return (target[key] ??= vi.fn());
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, fillText };
}

function paint(
  tasks: Task[],
  links: TaskLink[],
  thinning: { stubbed?: string[]; split?: string[] } | null,
) {
  const { ctx, fillText } = fakeCtx();
  paintDependencyLayout(
    ctx,
    prepareDependencyLayout(tasks, links, scales),
    0,
    0,
    NONE,
    null,
    undefined,
    null,
    thinning && { stubbed: new Set(thinning.stubbed), split: new Set(thinning.split) },
  );
  return {
    ctx,
    lines: getLastPendingPathCount(),
    badges: fillText.mock.calls.map((c) => c[0] as string),
  };
}

describe('link thinning on shell v2 (ADR-1485)', () => {
  beforeEach(() => setRendererColorMode(false));

  it('bundles more than six lines into one task, and prints how many', () => {
    expect(paint(plan(), LINKS, {})).toMatchObject({ lines: 1, badges: ['×7'] });
    // Six lines are drawn one by one (and the trunk they share).
    expect(paint(plan(), LINKS.slice(0, 6), {})).toMatchObject({ lines: 7, badges: [] });
    expect(paint(plan(), LINKS, null)).toMatchObject({ lines: 8, badges: [] });
  });

  it('splits the bundle while its task is selected', () => {
    expect(paint(plan(), LINKS, { split: ['merge'] })).toMatchObject({ lines: 8, badges: [] });
  });

  it('never bundles a critical line', () => {
    const before = getRendererChartOptions();
    setRendererChartOptions({
      taskNamePlacement: 'hidden',
      showProgressPills: true,
      showSprintBands: true,
      criticalAtRest: { nearCriticalDays: null },
    });
    // One critical line leaves six to bundle, which is not more than six.
    const crossing = paint(plan(true), LINKS, {});
    setRendererChartOptions(before);
    expect(crossing).toMatchObject({ lines: 8, badges: [] });
  });

  it.each([
    ['dark', true, false],
    ['forced colors', false, true],
  ])('prints the count in the %s text ink', (_name, dark, forced) => {
    setRendererColorMode(dark, forced);
    const { ctx, badges } = paint(plan(), LINKS, {});
    expect(badges).toEqual(['×7']);
    expect(ctx.fillStyle).toBe(pickPalette(dark, forced).textSecondary);
  });

  it('draws no line for a link shown as stubs', () => {
    expect(paint(plan(), LINKS.slice(0, 2), { stubbed: ['l0'] }).lines).toBe(1);
    expect(paint(plan(), LINKS.slice(0, 1), { stubbed: ['l0'] }).lines).toBe(0);
  });

  it('stubs a link only past two chart widths, in either direction', () => {
    expect(isStubSpan(2000, 1000)).toBe(false);
    expect(isStubSpan(2001, 1000)).toBe(true);
    expect(isStubSpan(-2001, 1000)).toBe(true);
    expect(isStubSpan(5000, 0)).toBe(false);
  });
});
