import { OverallocBadge } from '@/components/Overalloc';
import { cellColor } from './cellColor';

interface Props {
  util: number;
  /** The server's verdict. True at 0% when work is assigned in a week with no capacity. */
  overallocated: boolean;
  resourceName: string;
  weekLabel: string; // e.g. "2026-W18"
  onClick: () => void;
}

/**
 * A single utilization cell in the team heatmap grid.
 *
 * Color is computed from the utilization percent using the design-spec
 * cellColor() function (issue #217).  Over-allocated cells also render
 * a semantic-critical border.
 *
 * Accessible: aria-label includes resource + week + percent, and says
 * "over-allocated" when it is, so color is never the sole signal (WCAG 1.4.1).
 */
export function HeatmapCell({ util, overallocated, resourceName, weekLabel, onClick }: Props) {
  const weekNum = weekLabel.includes('-W') ? `W${weekLabel.split('-W')[1]}` : weekLabel;
  const { bg, fg, border } = cellColor(util, overallocated);
  const noCapacity = overallocated && util <= 100;

  const loadText = noCapacity ? 'no capacity' : `${util}% utilized`;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${resourceName}, ${weekNum}, ${loadText}${overallocated ? ', over-allocated' : ''}`}
      className={[
        'flex items-center justify-center rounded h-9 text-xs font-medium tppm-mono',
        // 4px vertical / 2px horizontal margin matches the design spec
        // (mockups-pages.jsx ResourcesBody: margin: "4px 2px").
        'mx-0.5 my-1 w-full',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
        'transition-opacity hover:opacity-80 cursor-pointer',
      ].join(' ')}
      // Always render a 1px border (transparent below the overalloc threshold)
      // to reserve the space — keeps cell heights identical between rows that
      // do and don't trip the critical border (design spec consistency).
      style={{ backgroundColor: bg, color: fg, border: border ?? '1px solid transparent' }}
    >
      {overallocated && <OverallocBadge variant="glyph" className="mr-0.5" />}
      {noCapacity && <span aria-hidden="true">–</span>}
      {!noCapacity && util > 0 ? `${util}%` : ''}
    </button>
  );
}
