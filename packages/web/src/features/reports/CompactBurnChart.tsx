import { AreaChart, Area, Line, ResponsiveContainer } from 'recharts';
import { CHART_INITIAL_DIMENSION } from '@/lib/chartInitialDimension';
import type { ApiSprint } from '@/types';
import type { BurnMetric } from './hooks/useBurnChart';
import { CHART_COLORS, compactBurnCaption, type NormPoint } from './burnChartData';

interface CompactBurnChartProps {
  sprint: ApiSprint | undefined;
  metric: BurnMetric;
  points: NormPoint[] | null;
  isLoading: boolean;
  isError: boolean;
  sprintHasNoRealData: boolean;
  iterationLabel: string;
}

export function CompactBurnChart({
  sprint,
  metric,
  points,
  isLoading,
  isError,
  sprintHasNoRealData,
  iterationLabel,
}: CompactBurnChartProps) {
  const {
    lead: captionLead,
    num: captionNum,
    trail: captionTrail,
  } = compactBurnCaption({ sprint, metric, points, sprintHasNoRealData });

  return (
    <div
      role="group"
      className="flex flex-col items-end gap-1"
      aria-label={`${iterationLabel} burndown`}
    >
      <div className="w-[220px] h-[64px]">
        {isLoading ? (
          <div
            className="h-full w-full rounded bg-neutral-surface-sunken motion-safe:animate-pulse"
            aria-hidden="true"
          />
        ) : isError ? (
          <div className="flex h-full w-full items-center justify-center text-xs text-neutral-text-secondary">
            Chart unavailable
          </div>
        ) : points && points.length > 0 ? (
          // The caption below is the accessible read; the SVG is decorative (issue 2175).
          // `accessibilityLayer={false}` (#3482): Recharts' own focusable
          // keyboard overlay would otherwise sit inside this `aria-hidden`
          // wrapper — see BurnChartCanvas's docstring for the full rationale.
          <div aria-hidden="true" className="h-full w-full">
            <ResponsiveContainer
              width="100%"
              height="100%"
              initialDimension={CHART_INITIAL_DIMENSION}
            >
              <AreaChart
                data={points}
                margin={{ top: 4, right: 4, left: 4, bottom: 0 }}
                accessibilityLayer={false}
              >
                <Area
                  type="monotone"
                  dataKey="remaining"
                  stroke={CHART_COLORS.actual}
                  fill={CHART_COLORS.actual}
                  fillOpacity={0.1}
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                  name="Remaining"
                />
                <Line
                  type="linear"
                  dataKey="ideal"
                  stroke={CHART_COLORS.ideal}
                  strokeDasharray="4 3"
                  strokeWidth={1}
                  dot={false}
                  isAnimationActive={false}
                  name="Ideal"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <div className="flex h-full w-full items-center justify-center text-xs text-neutral-text-secondary">
            No data yet
          </div>
        )}
      </div>
      <p className="text-xs text-neutral-text-secondary">
        {captionLead}
        {captionNum && <span className="tppm-mono text-neutral-text-primary">{captionNum}</span>}
        {captionTrail}
      </p>
    </div>
  );
}
