import { useChartHeaderHeight } from '@/hooks/useChartHeaderHeight';
import { useEffect, useRef, type RefObject } from 'react';
import type { MonteCarloResult } from '@/types';
import { fmtUtcShort, fmtUtcLong } from '@/lib/formatUtcDate';
import type { GanttScaleData } from './engine';
import { dateToLeft } from './engine';
import { markerDefinitionText } from './TimescaleMarkerLane';

interface Props {
  /** Shell v2: P50 and P95 say which run they come from. */
  shellV2?: boolean;
  result: MonteCarloResult | null;
  scaleData: GanttScaleData | null;
  /** The scrollable canvas container — used to subscribe to scroll events. */
  canvasScrollRef: RefObject<HTMLDivElement | null>;
}

const MARKERS = [
  {
    key: 'p50' as const,
    label: 'P50',
    lineClass: 'bg-semantic-on-track-bg',
    chipClass: 'text-semantic-on-track border-semantic-on-track/40',
  },
  {
    key: 'p80' as const,
    label: 'P80',
    lineClass: 'bg-semantic-at-risk-bg',
    chipClass: 'text-semantic-at-risk border-semantic-at-risk/40',
  },
  {
    key: 'p95' as const,
    label: 'P95',
    lineClass: 'bg-semantic-critical-bg',
    chipClass: 'text-semantic-critical border-semantic-critical/40',
  },
] as const;

/**
 * HTML overlay rendering P50/P80/P95 vertical marker lines on the Gantt canvas.
 *
 * Renders inside the sticky canvas viewport div as absolute-positioned children.
 * Left = dateToLeft(date, scaleData) − scrollLeft.
 * Updated via DOM ref writes on every scroll tick — no React re-render per scroll.
 *
 * Follows the MilestonePulseOverlay positioning pattern (rule 57): canvas-origin
 * coordinates from dateToLeft(), minus scrollLeft for viewport-relative placement.
 */
export function MonteCarloGanttMarkers({
  shellV2 = false,
  result,
  scaleData,
  canvasScrollRef,
}: Props) {
  const markerRefs = useRef<(HTMLDivElement | null)[]>([null, null, null]);
  // Subscribed, not merely read: the cadence rail appears asynchronously when a
  // project's sprints resolve, and a marker line that kept its old `top` would
  // start inside the rail rather than at the first row (web rule 315c).
  const chartHeaderHeight = useChartHeaderHeight();

  useEffect(() => {
    if (!result || !scaleData) return;
    const container = canvasScrollRef.current;
    if (!container) return;

    const updatePositions = () => {
      const scrollLeft = container.scrollLeft;
      const viewportWidth = container.clientWidth;
      MARKERS.forEach(({ key }, i) => {
        const el = markerRefs.current[i];
        if (!el) return;
        try {
          const x = dateToLeft(result[key], scaleData) - scrollLeft;
          el.style.left = `${x}px`;
          // Hide markers far outside the viewport to avoid stale label chips
          el.style.visibility = x < -120 || x > viewportWidth + 4 ? 'hidden' : 'visible';
        } catch {
          el.style.visibility = 'hidden';
        }
      });
    };

    updatePositions();
    container.addEventListener('scroll', updatePositions, { passive: true });
    return () => container.removeEventListener('scroll', updatePositions);
  }, [result, scaleData, canvasScrollRef]);

  if (!result || !scaleData) return null;

  // The run's own server timestamp. Absent on a result that carries none: no date is
  // shown rather than today's.
  const asOf = shellV2 ? result.lastRunAt : undefined;

  return (
    <>
      {shellV2 && (
        <ul className="sr-only" aria-label="Forecast range">
          {MARKERS.filter(({ key }) => key !== 'p80').map(({ key, label }) => (
            <li key={key}>
              {markerDefinitionText(
                `${label} finish`,
                result[key],
                result.definitions?.[key],
                asOf,
              )}
            </li>
          ))}
        </ul>
      )}
      {MARKERS.map(({ key, label, lineClass, chipClass }, i) => {
        const isoDate = result[key];
        return (
          <div
            key={key}
            ref={(el) => {
              markerRefs.current[i] = el;
            }}
            data-testid={`mc-marker-${key}`}
            aria-hidden="true"
            style={{ top: chartHeaderHeight, bottom: 0, position: 'absolute', left: 0, width: 1 }}
            className={`pointer-events-none ${lineClass}`}
            title={
              shellV2
                ? markerDefinitionText(`${label} finish`, isoDate, result.definitions?.[key], asOf)
                : `${label}: ${fmtUtcLong(isoDate)}`
            }
          >
            {/* P80's label lives in the timescale marker lane (#4068) so a percentile
                renders once (ADR-0144, rule 189); only its line is drawn here. */}
            {key !== 'p80' && (
              <span
                className={`absolute top-1 left-1 whitespace-nowrap text-xs font-medium border rounded-chip px-1.5 py-px bg-neutral-surface ${chipClass}`}
              >
                {label}: {fmtUtcShort(isoDate)}
                {asOf && (
                  <span className="block font-normal text-neutral-text-secondary">
                    as of {fmtUtcShort(asOf)}
                  </span>
                )}
              </span>
            )}
          </div>
        );
      })}
    </>
  );
}
