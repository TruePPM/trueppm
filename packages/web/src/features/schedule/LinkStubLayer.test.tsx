import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Task, TaskLink } from '@/types';
import { buildScaleDataFromPxPerDay, type GanttEngine } from './engine';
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
const link = (id: string, sourceId: string, targetId: string) =>
  ({ id, sourceId, targetId, type: 'FS', lag: 0 }) as TaskLink;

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
