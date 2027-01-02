import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Task, TaskLink } from '@/types';
import {
  buildScaleDataFromPxPerDay,
  dateToLeft,
  dateToRight,
  milestoneX,
  type GanttEngine,
} from './engine';
import { LinkStubLayer } from './LinkStubLayer';
import { planLinkStubs, STUB_LABELED_PX } from './linkStubs';

const task = (id: string, start: string, finish: string, over: Partial<Task> = {}) =>
  ({
    id,
    wbs: id,
    name: `Task ${id}`,
    start,
    finish,
    plannedStart: start,
    isSummary: false,
    isMilestone: false,
    isCritical: false,
    parentId: null,
    ...over,
  }) as Task;
const link = (
  id: string,
  sourceId: string,
  targetId: string,
  type: TaskLink['type'] = 'FS',
): TaskLink => ({ id, sourceId, targetId, type, lag: 0 }) as TaskLink;

// 10 px per day: 200 days between the two bars is 2,000 px.
const scales = buildScaleDataFromPxPerDay(10, '2026-01-01', '2027-06-30');
const NEAR = task('1', '2026-01-05', '2026-01-09');
const FAR = task('2', '2026-07-28', '2026-08-05');
const LINKS = [link('l', '1', '2')];
const all = () => true;

describe('planLinkStubs', () => {
  it('replaces a link that runs for more than two viewports with a stub at each end', () => {
    const plan = planLinkStubs({
      tasks: [NEAR, FAR],
      links: LINKS,
      scales,
      viewportPx: 900,
      drawn: all,
    });
    expect([...plan.linkIds]).toEqual(['l']);
    expect(plan.groups.map((g) => [g.side, g.near.id, g.stubs[0].label])).toEqual([
      ['out', '1', '2 Task 2, Jul 28'],
      ['in', '2', '1 Task 1, Jan 9'],
    ]);
    // The name beside the near bar starts after the stub.
    expect(plan.leadByTask.get('1')).toBeGreaterThan(STUB_LABELED_PX);
    expect(plan.leadByTask.has('2')).toBe(false);
  });

  it('keeps the line at two viewports or less, and for a link the chart leaves out', () => {
    const at = (viewportPx: number, drawn = all as (l: TaskLink) => boolean) =>
      planLinkStubs({ tasks: [NEAR, FAR], links: LINKS, scales, viewportPx, drawn }).groups.length;
    expect(at(1200)).toBe(0);
    expect(at(0)).toBe(0);
    expect(at(900, () => false)).toBe(0);
  });

  it('shows more than six stubs at one end as a count', () => {
    const plan = (n: number) => {
      const far = Array.from({ length: n }, (_, i) => task(`f${i}`, '2026-07-28', '2026-08-05'));
      const links = far.map((t) => link(`l${t.id}`, '1', t.id));
      return planLinkStubs({ tasks: [NEAR, ...far], links, scales, viewportPx: 900, drawn: all })
        .groups[0];
    };
    expect(plan(6).bundled).toBe(false);
    expect(plan(7).bundled).toBe(true);
  });
});

describe('planLinkStubs by link type', () => {
  const plan = (links: TaskLink[], viewportPx = 900, tasks = [NEAR, FAR]) =>
    planLinkStubs({ tasks, links, scales, viewportPx, drawn: all });
  const barOf = (t: Task) => ({
    left: dateToLeft(t.start, scales),
    right: dateToRight(t.finish, scales),
  });

  // The edges `GanttRenderer` draws each type's line between, and the dates at them.
  it.each([
    ['FS', 'finish', 'start', 'Jan 9', 'Jul 28'],
    ['SS', 'start', 'start', 'Jan 5', 'Jul 28'],
    ['FF', 'finish', 'finish', 'Jan 9', 'Aug 5'],
    ['SF', 'start', 'finish', 'Jan 5', 'Aug 5'],
  ] as const)('%s: from the %s to the %s', (type, srcEdge, tgtEdge, srcDate, tgtDate) => {
    const { groups, leadByTask } = plan([link('l', '1', '2', type)]);
    const out = groups.find((g) => g.side === 'out')!;
    const into = groups.find((g) => g.side === 'in')!;
    expect(out.stubs[0].label).toBe(`2 Task 2, ${tgtDate}`);
    expect(into.stubs[0].label).toBe(`1 Task 1, ${srcDate}`);
    expect(out.stubs[0].date).toBe(tgtEdge === 'start' ? FAR.start : FAR.finish);
    for (const [g, edge] of [
      [out, srcEdge],
      [into, tgtEdge],
    ] as const) {
      expect(g.edge).toBe(edge);
      const bar = barOf(g.near);
      // Wholly outside the bar, on the side of the edge the link meets.
      if (edge === 'start') expect(g.left + g.width).toBeLessThanOrEqual(bar.left);
      else expect(g.left).toBeGreaterThanOrEqual(bar.right);
      expect(leadByTask.has(g.near.id)).toBe(edge === 'finish');
    }
  });

  it.each([
    ['earlier, ghost right of the diamond', 'out', '2026-03-06', '1', '2'],
    ['later, ghost left of the diamond', 'in', '2026-03-03', '2', '1'],
  ] as const)('keeps stubs off the baseline diamond of a milestone moved %s', (...row) => {
    const [, side, was, sourceId, targetId] = row;
    const ms = task('1', '2026-03-05', '2026-03-05', { isMilestone: true });
    // Far enough into the chart that neither side runs out of room.
    const far = task('2', '2027-01-04', '2027-01-08');
    const ghost = milestoneX(was, ms.milestoneAtDayEnd, scales);
    const group = (baselineDates: Map<string, { start: string; finish: string }> | null) =>
      planLinkStubs({
        tasks: [ms, far],
        links: [link('l', sourceId, targetId)],
        scales,
        viewportPx: 900,
        drawn: all,
        baselineDates,
      }).groups.find((g) => g.side === side && g.near.id === '1')!;
    const covers = (g: { left: number; width: number }) =>
      g.left < ghost + 9 && g.left + g.width > ghost - 9;

    expect(covers(group(null))).toBe(true);
    expect(covers(group(new Map([['1', { start: was, finish: was }]])))).toBe(false);
  });

  const markedMilestone = (start: string, was: string, moved: boolean) => {
    const ms = task('1', start, start, { isMilestone: true });
    const far = task('2', '2027-01-04', '2027-01-08');
    const ghost = milestoneX(was, ms.milestoneAtDayEnd, scales);
    const stub = planLinkStubs({
      tasks: [ms, far],
      links: [link('l', '2', '1')],
      scales,
      viewportPx: 900,
      drawn: all,
      baselineDates: new Map([['1', { start: was, finish: was }]]),
      baselineMoves: {
        byTask: new Map(moved ? [['1', { start: 3, finish: 3 }]] : []),
        all: false,
      },
    }).groups.find((g) => g.near.id === '1')!;
    return { ghost, stub };
  };

  it('keeps no room for a diamond the chart does not draw', () => {
    const { stub: unmarked } = markedMilestone('2026-03-05', '2026-03-03', false);
    const { ghost, stub: marked } = markedMilestone('2026-03-05', '2026-03-03', true);
    expect(unmarked.left).toBeGreaterThan(marked.left);
    expect(marked.left + marked.width).toBeLessThan(ghost);
  });

  it('shrinks a stub against the diamond near the left end of the chart', () => {
    const { ghost, stub } = markedMilestone('2026-01-13', '2026-01-09', true);
    expect(stub.left + stub.width).toBeLessThan(ghost - 8);
    expect(stub.width).toBeLessThan(STUB_LABELED_PX);
  });

  it('measures the span between the edges the link meets', () => {
    // Two bars 100 days long and 90 apart: 900 px finish to start, 2,900 start to finish.
    const a = task('1', '2026-01-05', '2026-04-14');
    const b = task('2', '2026-07-14', '2026-10-21');
    const drawnAsStub = (type: TaskLink['type']) =>
      plan([link('l', '1', '2', type)], 1200, [a, b]).linkIds.size === 1;
    expect(['FS', 'SS', 'FF', 'SF'].map((t) => drawnAsStub(t as TaskLink['type']))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it('puts stubs into and out of the same edge side by side', () => {
    const far = task('3', '2026-08-01', '2026-08-05');
    const { groups, leadByTask } = plan([link('a', '2', '1', 'FF'), link('b', '1', '3')], 900, [
      NEAR,
      FAR,
      far,
    ]);
    const [into, out] = groups.filter((g) => g.near.id === '1');
    expect([into.side, out.side]).toEqual(['in', 'out']);
    expect(out.left).toBeGreaterThanOrEqual(into.left + into.width);
    // The bar's name starts after both.
    expect(barOf(NEAR).right + leadByTask.get('1')!).toBeGreaterThanOrEqual(out.left + out.width);
  });
});

describe('LinkStubLayer', () => {
  const engine = {
    selectedTaskIds: new Set<string>(),
    on: () => () => undefined,
    setLinkStubs: vi.fn(),
  };
  const scroller = document.createElement('div');
  Object.defineProperties(scroller, {
    clientWidth: { value: 900 },
    clientHeight: { value: 600 },
  });

  beforeEach(() => {
    engine.setLinkStubs.mockClear();
    scroller.scrollTop = 0;
  });

  const mount = (tasks: Task[], links: TaskLink[], onGoTo = vi.fn()) => {
    render(
      <LinkStubLayer
        engine={engine as unknown as GanttEngine}
        outline={{ rowId: null, selectedIds: null }}
        showAll
        onGoTo={onGoTo}
        tasks={tasks}
        links={links}
        scales={scales}
        canvasScrollRef={{ current: scroller }}
      />,
    );
    return onGoTo;
  };

  it('offers a button that names the far task and its date, and goes there', async () => {
    const onGoTo = mount([NEAR, FAR], LINKS);
    await userEvent.click(
      screen.getByRole('button', { name: '2 Task 2, Jul 28: follows Task 1. Go there' }),
    );
    expect(onGoTo).toHaveBeenCalledWith(FAR, '2026-07-28');
    expect(
      screen.getByRole('button', { name: '1 Task 1, Jan 9: leads to Task 2. Go there' }),
    ).toBeInTheDocument();
    expect(engine.setLinkStubs).toHaveBeenLastCalledWith(
      expect.objectContaining({ linkIds: new Set(['l']) }),
    );
  });

  it('is one Tab stop, moved by the arrow keys', async () => {
    mount([NEAR, FAR], LINKS);
    const [first, second] = screen.getAllByRole('button');
    await userEvent.tab();
    expect(first).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(second).toHaveFocus();
    expect([first.tabIndex, second.tabIndex]).toEqual([-1, 0]);
  });

  it('opens a count into its stubs', async () => {
    const far = Array.from({ length: 7 }, (_, i) => task(`f${i}`, '2026-07-28', '2026-08-05'));
    mount(
      [NEAR, ...far],
      far.map((t) => link(`l${t.id}`, '1', t.id)),
    );
    await userEvent.click(
      screen.getByRole('button', { name: '×7 links from Task 1 run off screen. Show each' }),
    );
    expect(screen.getAllByRole('button', { name: /follows Task 1/ })).toHaveLength(7);
    expect(screen.getByRole('button', { name: /^f0 .*follows Task 1/ })).toHaveFocus();
    // Opened, the seven take more room than the count did, and the bar's name makes way.
    const { leadByTask } = engine.setLinkStubs.mock.lastCall![0] as {
      leadByTask: Map<string, number>;
    };
    expect(leadByTask.get('1')).toBeGreaterThanOrEqual(7 * 24);
  });

  it('gives each of several stubs a 44px width under a finger, and the bar name the room', () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q === '(pointer: coarse)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      const far = Array.from({ length: 3 }, (_, i) => task(`f${i}`, '2026-07-28', '2026-08-05'));
      mount(
        [NEAR, ...far],
        far.map((t) => link(`l${t.id}`, '1', t.id)),
      );
      const stubs = screen.getAllByRole('button', { name: /follows Task 1/ });
      expect(stubs.map((b) => b.style.width)).toEqual(['44px', '44px', '44px']);
      const { leadByTask } = engine.setLinkStubs.mock.lastCall![0] as {
        leadByTask: Map<string, number>;
      };
      expect(leadByTask.get('1')).toBeGreaterThanOrEqual(3 * 44);
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it('drops the stubs of rows scrolled under the time header', () => {
    mount([NEAR, FAR], LINKS);
    scroller.scrollTop = 1;
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(screen.queryByRole('button', { name: /follows Task 1/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /leads to Task 2/ })).toBeInTheDocument();
  });
});
