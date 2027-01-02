import type { HeatmapResource } from '@/hooks/useResourceHeatmap';

/** Whether a week is over-allocated: the server's verdict, or `util` from an older server. */
export function isWeekOverallocated(resource: HeatmapResource, week: number): boolean {
  return resource.util_overallocated?.[week] ?? resource.util[week] > 100;
}

export interface CellColor {
  bg: string;
  fg: string;
  border?: string;
}

/**
 * Compute background and foreground colours for a heatmap cell based on
 * utilization percent.  Matches the design spec from issue #217 / ADR-0042.
 *
 *  0%        → surface-sunken, disabled text
 *  1–100%    → green ramp (brand-primary rgba), white text above 65% alpha
 *  101–110%  → red ramp begins, semantic-critical border, primary text
 *  >110%     → deep red, white text, semantic-critical border
 *
 * Over-allocated at 100% or less means work assigned with no capacity: deep red.
 */
export function cellColor(util: number, overallocated = util > 100): CellColor {
  if (overallocated && util <= 100) {
    return cellColor(130);
  }

  if (util === 0) {
    return { bg: 'rgb(var(--neutral-surface-sunken))', fg: 'rgb(var(--neutral-text-disabled))' };
  }

  if (util > 100) {
    const t = Math.min(1, (util - 100) / 30);
    return {
      bg: `rgba(185, 28, 28, ${(0.15 + t * 0.55).toFixed(3)})`,
      fg: util > 110 ? '#fff' : 'rgb(var(--neutral-text-primary))',
      border: '1px solid rgb(var(--semantic-critical))',
    };
  }

  const t = util / 100;
  return {
    bg: `rgba(28, 107, 58, ${(0.1 + t * 0.55).toFixed(3)})`,
    fg: t > 0.65 ? '#fff' : 'rgb(var(--neutral-text-primary))',
  };
}
