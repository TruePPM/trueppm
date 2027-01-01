import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { useIsDark } from '@/hooks/useIsDark';
import type { Task } from '@/types';
import type { GanttEngine } from './engine';
import { pickPalette } from './engine/GanttRenderer';
import { useRowViewport } from './useRowViewport';
import { useCountedSelection, type OutlineSelection } from './useScheduleDensity';

export const MINIMAP_WIDTH = 16;

type Ink = Pick<ReturnType<typeof pickPalette>, 'surface' | 'barCritical' | 'textSecondary'>;

/**
 * Draw the map: a half-width tick for a critical row, a full-width one for a selected row,
 * and the rows on screen as an outlined box. Width tells the two ticks apart, so the map
 * still reads in forced colors, where the inks can be the same.
 */
export function paintRowMinimap(
  ctx: CanvasRenderingContext2D,
  height: number,
  rows: readonly { critical: boolean; selected: boolean }[],
  view: { first: number; last: number },
  ink: Ink,
): void {
  const y = (row: number) => (row / rows.length) * height;
  ctx.fillStyle = ink.surface;
  ctx.fillRect(0, 0, MINIMAP_WIDTH, height);
  const tick = Math.max(1, height / rows.length);
  ctx.fillStyle = ink.barCritical;
  rows.forEach((r, i) => {
    if (r.critical) ctx.fillRect(MINIMAP_WIDTH / 2, y(i), MINIMAP_WIDTH / 2, tick);
  });
  ctx.fillStyle = ink.textSecondary;
  rows.forEach((r, i) => {
    if (r.selected) ctx.fillRect(0, y(i), MINIMAP_WIDTH, Math.max(2, tick));
  });
  const top = y(view.first);
  ctx.strokeStyle = ink.textSecondary;
  ctx.lineWidth = 2;
  ctx.strokeRect(1, top + 1, MINIMAP_WIDTH - 2, Math.max(4, y(view.last + 1) - top - 2));
}

function useForcedColors(): boolean {
  const [forced, setForced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia?.('(forced-colors: active)');
    if (!query) return undefined;
    setForced(query.matches);
    const onChange = (e: MediaQueryListEvent) => setForced(e.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  return forced;
}

/**
 * A narrow map of every listed row down the chart's right edge, to find the critical and
 * selected ones without scrolling (ADR-1485). Press or drag to jump.
 *
 * Hidden from assistive technology: it repeats what the rows say, and scrolling, the
 * breadcrumb and search all reach the same places.
 */
export function RowMinimap({
  tasks,
  engine,
  outline,
  canvasScrollRef,
}: {
  tasks: readonly Task[];
  engine: GanttEngine | null;
  outline: OutlineSelection;
  canvasScrollRef: RefObject<HTMLDivElement | null>;
}) {
  const view = useRowViewport(canvasScrollRef, engine);
  const selected = useCountedSelection(engine, outline);
  const dark = useIsDark();
  const forced = useForcedColors();
  const canvas = useRef<HTMLCanvasElement>(null);
  const { first, last, height, headerHeight, rowHeight } = view;
  const needed = height > 0 && tasks.length > last - first + 1;

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = MINIMAP_WIDTH * dpr;
    el.height = height * dpr;
    ctx.scale(dpr, dpr);
    paintRowMinimap(
      ctx,
      height,
      tasks.map((t) => ({ critical: t.isCritical, selected: selected.has(t.id) })),
      { first, last },
      pickPalette(dark, forced),
    );
  }, [needed, tasks, selected, first, last, height, dark, forced]);

  if (!needed) return null;

  const jump = (e: PointerEvent<HTMLCanvasElement>) => {
    const scroller = canvasScrollRef.current;
    if (!scroller) return;
    const at = (e.clientY - e.currentTarget.getBoundingClientRect().top) / height;
    scroller.scrollTop = at * tasks.length * rowHeight - height / 2;
  };
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      data-testid="schedule-row-minimap"
      className="pointer-events-auto absolute right-0 z-[6] cursor-pointer touch-none border-l border-neutral-border"
      style={{ top: headerHeight, width: MINIMAP_WIDTH, height }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture?.(e.pointerId);
        jump(e);
      }}
      onPointerMove={(e) => {
        if (e.buttons === 1) jump(e);
      }}
    />
  );
}
