import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Task } from '@/types';
import { AncestorBreadcrumb, ancestorTrail } from './AncestorBreadcrumb';
import { pickPalette } from './engine/GanttRenderer';
import { MINIMAP_WIDTH, paintRowMinimap, RowMinimap } from './RowMinimap';

const ROW_HEIGHT = 28;
const row = (id: string, parentId: string | null, over: Partial<Task> = {}) =>
  ({ id, wbs: '', name: id, parentId, isCritical: false, ...over }) as Task;
// Construction > Marine works > 40 tasks, then one task at the top level.
const ROWS = [
  row('Construction', null, { wbs: '3' }),
  row('Marine works', 'Construction'),
  ...Array.from({ length: 40 }, (_, i) => row(`t${i}`, 'Marine works')),
  row('Closeout', null),
];

const scroller = document.createElement('div');
Object.defineProperties(scroller, {
  clientWidth: { value: 900 },
  clientHeight: { value: 400 },
});
const scrollToRow = (n: number) =>
  act(() => {
    scroller.scrollTop = n * ROW_HEIGHT;
    scroller.dispatchEvent(new Event('scroll'));
  });

beforeEach(() => {
  scroller.scrollTop = 0;
});

describe('AncestorBreadcrumb', () => {
  const mount = (tasks: Task[]) => {
    const onGoTo = vi.fn();
    render(
      <AncestorBreadcrumb
        tasks={tasks}
        engine={null}
        canvasScrollRef={{ current: scroller }}
        onGoTo={onGoTo}
      />,
    );
    return onGoTo;
  };

  it('names the phases above the first row shown, as buttons that go there', async () => {
    const onGoTo = mount(ROWS);
    const trail = screen.getByRole('navigation', { name: 'Phases above the first row shown' });
    expect(trail).toHaveTextContent('');
    scrollToRow(20);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      '3 Construction',
      'Marine works',
    ]);
    expect(screen.getByTestId('schedule-breadcrumb')).toHaveTextContent('20 rows above');
    await userEvent.click(screen.getByRole('button', { name: '3 Construction' }));
    expect(onGoTo).toHaveBeenCalledWith(ROWS[0]);
  });

  it('is absent while every row fits', () => {
    mount(ROWS.slice(0, 3));
    expect(screen.queryByTestId('schedule-breadcrumb')).not.toBeInTheDocument();
  });

  it('stops at a parent that is not listed, and at a loop', () => {
    const byId = new Map([row('a', 'b'), row('b', 'a')].map((t) => [t.id, t]));
    expect(ancestorTrail(byId, byId.get('a')).map((t) => t.id)).toEqual(['a', 'b']);
    expect(ancestorTrail(byId, row('x', 'gone'))).toEqual([]);
  });
});

describe('RowMinimap', () => {
  it.each([
    ['light', false, false],
    ['dark', true, false],
    ['forced colors', false, true],
  ])('tells critical from selected by width, in the %s inks', (_name, dark, forced) => {
    const ink = pickPalette(dark, forced);
    const fills: [string, number[]][] = [];
    const strokes: [string, number[]][] = [];
    const ctx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 0,
      fillRect: (...r: number[]) => void fills.push([ctx.fillStyle, r]),
      strokeRect: (...r: number[]) => void strokes.push([ctx.strokeStyle, r]),
    };
    paintRowMinimap(
      ctx as unknown as CanvasRenderingContext2D,
      100,
      [
        { critical: true, selected: false },
        { critical: false, selected: true },
        { critical: false, selected: false },
        { critical: false, selected: false },
      ],
      { first: 2, last: 3 },
      ink,
    );
    expect(fills).toEqual([
      [ink.surface, [0, 0, MINIMAP_WIDTH, 100]],
      [ink.barCritical, [MINIMAP_WIDTH / 2, 0, MINIMAP_WIDTH / 2, 25]],
      [ink.textSecondary, [0, 25, MINIMAP_WIDTH, 25]],
    ]);
    expect(strokes).toEqual([[ink.textSecondary, [1, 51, MINIMAP_WIDTH - 2, 48]]]);
  });

  it('jumps to where it is pressed, and is absent while every row fits', () => {
    const props = {
      engine: null,
      outline: { rowId: null, selectedIds: null },
      canvasScrollRef: { current: scroller },
    };
    const { rerender } = render(<RowMinimap {...props} tasks={ROWS} />);
    const map = screen.getByTestId('schedule-row-minimap');
    fireEvent.pointerDown(map, { clientY: map.offsetTop + 350, buttons: 1 });
    expect(scroller.scrollTop).toBeGreaterThan(20 * ROW_HEIGHT);
    rerender(<RowMinimap {...props} tasks={ROWS.slice(0, 3)} />);
    expect(screen.queryByTestId('schedule-row-minimap')).not.toBeInTheDocument();
  });
});
