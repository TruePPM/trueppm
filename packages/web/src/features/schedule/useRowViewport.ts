import { useEffect, useState, type RefObject } from 'react';
import { useChartHeaderHeight } from '@/hooks/useChartHeaderHeight';
import { useRowHeight } from '@/hooks/useRowHeight';

export interface RowViewport {
  width: number;
  /** Height of the rows' area, below the time header. */
  height: number;
  /** First and last row indexes at least wholly below the header. `last` may be cut off. */
  first: number;
  last: number;
  rowHeight: number;
  headerHeight: number;
}

/**
 * The chart's width and the rows it shows, without a render per scroll frame: the state
 * changes only when a row enters or leaves.
 *
 * @param mounted - Anything that changes once the scroller exists (the engine, usually),
 *   for a caller that renders before it.
 */
export function useRowViewport(
  ref: RefObject<HTMLDivElement | null>,
  mounted?: unknown,
): RowViewport {
  const rowHeight = useRowHeight();
  const headerHeight = useChartHeaderHeight();
  const [seen, setSeen] = useState({ width: 0, height: 0, first: 0, last: -1 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const read = () => {
      const height = Math.max(0, el.clientHeight - headerHeight);
      const next = {
        width: el.clientWidth,
        height,
        first: Math.ceil(el.scrollTop / rowHeight),
        last: Math.ceil((el.scrollTop + height) / rowHeight) - 1,
      };
      setSeen((v) =>
        v.width === next.width &&
        v.height === next.height &&
        v.first === next.first &&
        v.last === next.last
          ? v
          : next,
      );
    };
    read();
    el.addEventListener('scroll', read, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', read);
      observer?.disconnect();
    };
  }, [ref, rowHeight, headerHeight, mounted]);
  return { ...seen, rowHeight, headerHeight };
}
