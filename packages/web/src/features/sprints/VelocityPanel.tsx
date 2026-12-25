import type { ProjectVelocity } from '@/hooks/useSprints';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { VelocityHelp } from './VelocityHelp';
import { SignalPrivacyNote } from '@/components/SignalPrivacyNote';

interface Props {
  velocity: ProjectVelocity;
  /**
   * The project's ACTIVE sprint (issue 1230), used only for the "this sprint
   * N/M" in-flight stat. Distinct from the velocity series, which is closed
   * sprints only — the active sprint is not yet history. Null/absent when there
   * is no active sprint, in which case the stat is suppressed.
   */
  currentSprint?: {
    name: string;
    completed_points: number | null;
    committed_points: number | null;
  } | null;
}

const BAR_W = 32;
const BAR_GAP = 6;
const CHART_H = 80;
// Extra vertical room below the bars for the "excl" sub-label on excluded
// sprints (ADR-0113). The number sits at CHART_H + 12; "excl" at CHART_H + 26.
const LABEL_H = 30;
// The drawing is rendered at its intrinsic pixel size (1 viewBox unit = 1 px),
// never stretched to the card. The viewBox is floored at this many bar slots so
// a team with one closed sprint gets the same drawing scale as one with twenty;
// otherwise `w-full h-auto` upscaled a 44-unit viewBox ~16x and ballooned it.
const MIN_SLOTS = 8;
const CHART_VIEW_H = CHART_H + LABEL_H;

/**
 * Velocity panel — last-N closed sprints as bars, rolling avg ± stdev, and a
 * forecast range chip. Bar colour is a coarse signal: green on completion ≥ 0.85,
 * amber on 0.6–0.85, red below. The footer note references the CPM feed.
 */
export function VelocityPanel({ velocity, currentSprint }: Props) {
  const itl = useIterationLabel();
  // ADR-0104 §2.1: the server nulls the series AND sets `velocity_suppressed`
  // when the reader's tier is below the velocity audience. Read the verdict,
  // never the nulled series — an empty `sprints` reached this component
  // identically for "you may not see this" and "nothing has closed yet", and the
  // neutral branch below states the second as fact (rules 246/300, and 379(e) on
  // why a fallback that makes a positive CLAIM is not a safe default).
  // The suppressed branch says exactly what the Board says (one constant), and
  // it returns before any chip, chart or footer that would describe a series
  // this reader is not entitled to.
  const suppressed = velocity.velocity_suppressed === true;
  const sprints = velocity.sprints;
  const max = Math.max(
    1,
    ...sprints.flatMap((s) => [s.committed_points ?? 0, s.completed_points ?? 0]),
  );
  const stdev = velocity.rolling_stdev_points;
  const avg = velocity.rolling_avg_points;
  const low = velocity.forecast_range_low;
  const high = velocity.forecast_range_high;
  const excludedCount = velocity.excluded_count;
  // Sprints that actually feed the average/band = displayed minus excluded.
  const countedCount = sprints.length - excludedCount;
  const excludedNames = sprints
    .filter((s) => s.exclude_from_velocity)
    .map((s) => s.name)
    .join(', ');
  const chartW = Math.max(sprints.length, MIN_SLOTS) * (BAR_W + BAR_GAP) + BAR_GAP;
  // Rolling-average reference line height. Guarded `avg <= max` so the line
  // always sits inside the plot area (avg is a mean of completed points, so it
  // can never exceed the chart's `max`, but the guard keeps the math safe).
  const avgY = avg !== null && avg <= max ? CHART_H - (avg / max) * CHART_H : null;

  // The gated state branches the BODY, never the shell: a second copy of the
  // <section>/<h2> chrome (and of the hardcoded heading id `aria-labelledby`
  // points at) is the drift this change exists to remove, reintroduced in the
  // same function.
  return (
    <section
      aria-labelledby="velocity-panel-heading"
      className="rounded-card border border-neutral-border bg-neutral-surface p-4 flex flex-col gap-3"
    >
      <div className="flex items-baseline justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1">
          <h2
            id="velocity-panel-heading"
            className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
          >
            Velocity
          </h2>
          <VelocityHelp />
        </div>
        <div className="flex items-baseline gap-2">
          {/* In-flight "this sprint N/M" stat (issue 1230) — the ACTIVE sprint's
              completed-of-committed points, so the panel shows where the team is
              right now alongside its closed-sprint history. Suppressed when there
              is no active sprint or it was never sized in points. */}
          {!suppressed && currentSprint && currentSprint.committed_points != null && (
            <span
              role="img"
              className="tppm-mono text-xs px-2 py-0.5 rounded border border-brand-primary/30 bg-brand-primary/5 text-brand-primary"
              aria-label={`This ${itl.lower}: ${currentSprint.completed_points ?? 0} of ${currentSprint.committed_points} points completed`}
            >
              This {itl.lower} {currentSprint.completed_points ?? 0}/{currentSprint.committed_points}
            </span>
          )}
          {!suppressed && excludedCount > 0 && (
            <span
              role="img"
              className="tppm-mono text-xs px-2 py-0.5 rounded border border-dashed border-neutral-border bg-transparent text-neutral-text-secondary"
              title={`${excludedNames} excluded from this forecast — shown for history but not counted in the velocity average or band.`}
              aria-label={`${excludedCount} ${excludedCount === 1 ? itl.lower : itl.lowerPlural} excluded from this forecast: ${excludedNames}`}
            >
              ⌀ {excludedCount} excluded
            </span>
          )}
          {!suppressed && low !== null && high !== null && (
            <span
              role="img"
              className="tppm-mono text-xs px-2 py-0.5 rounded border border-neutral-border bg-transparent text-neutral-text-secondary"
              aria-label={`Forecast range ${low} to ${high} points`}
            >
              Forecast {low}–{high} pts
            </span>
          )}
        </div>
      </div>

      {suppressed ? (
        <SignalPrivacyNote subject="velocity" testId="velocity-suppressed" />
      ) : (
        <VelocityBody
          itl={itl}
          sprints={sprints}
          avg={avg}
          stdev={stdev}
          countedCount={countedCount}
          max={max}
          chartW={chartW}
          avgY={avgY}
        />
      )}
    </section>
  );
}

interface BodyProps {
  itl: ReturnType<typeof useIterationLabel>;
  sprints: ProjectVelocity['sprints'];
  avg: number | null;
  stdev: number | null;
  countedCount: number;
  max: number;
  chartW: number;
  avgY: number | null;
}

/** The series, the chart and the ADR footer — everything derived from a velocity
 *  band the reader is entitled to. Never rendered in the gated state. */
function VelocityBody({ itl, sprints, avg, stdev, countedCount, max, chartW, avgY }: BodyProps) {
  return (
    <>
      <p className="text-sm font-medium text-neutral-text-primary">
        {avg !== null ? (
          <>
            <span className="tppm-mono">{avg}</span>
            {stdev !== null && (
              <>
                {' '}
                <span className="text-neutral-text-secondary">±</span>{' '}
                <span className="tppm-mono">{stdev}</span>
              </>
            )}
            <span className="text-xs text-neutral-text-secondary">
              {' '}pts
              <span className="ml-1">(last {countedCount})</span>
            </span>
          </>
        ) : (
          <span className="italic text-neutral-text-disabled">
            No closed {itl.lowerPlural} yet
          </span>
        )}
      </p>

      {sprints.length > 0 && (
        <svg
          viewBox={`0 0 ${chartW} ${CHART_VIEW_H}`}
          width={chartW}
          height={CHART_VIEW_H}
          className="max-w-full h-auto"
          role="img"
          aria-label="Velocity bar chart"
          aria-describedby="velocity-band-legend"
        >
          <defs>
            {/* Diagonal hatch marks an excluded sprint without relying on colour
                (WCAG 1.4.1) — survives greyscale and colour-blind palettes. */}
            <pattern
              id="velocity-excluded-hatch"
              width={6}
              height={6}
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width={6} height={6} className="fill-neutral-surface-sunken" />
              <line x1={0} y1={0} x2={0} y2={6} className="stroke-neutral-text-disabled" strokeWidth={1.5} />
            </pattern>
          </defs>
          {sprints.map((s, i) => {
            const completed = s.completed_points ?? 0;
            const committed = s.committed_points ?? 0;
            // null (never committed) and a real 0 (nobody pointed any stories)
            // both leave the ratio undefined — never paint that as a failure.
            const notComputable = committed <= 0;
            const ratio = notComputable ? 0 : completed / committed;
            const excluded = s.exclude_from_velocity;
            // Health band: same thresholds drive the bar fill colour and the
            // non-color <title> signal so screen-reader users get the same
            // classification as sighted users (WCAG 1.4.1). Excluded sprints
            // (ADR-0113) opt out of the health palette entirely — they read as
            // muted + hatched so they cannot be mistaken for a counted bar.
            const { cls, band } = excluded
              ? { cls: '', band: 'excluded from velocity' }
              : notComputable
                ? { cls: 'fill-neutral-text-disabled', band: 'no committed points' }
                : ratio >= 0.85
                ? { cls: 'fill-semantic-on-track', band: 'on track' }
                : ratio >= 0.6
                  ? { cls: 'fill-semantic-at-risk', band: 'at risk' }
                  : { cls: 'fill-semantic-critical', band: 'below target' };
            // Stacked committed-vs-completed bars (issue 1230): the committed
            // envelope is the full-height muted backdrop; the health-colored
            // completed fill sits inside it from the baseline up, so the gap
            // above the fill reads as unfinished commitment at a glance. An
            // excluded sprint renders only the hatched envelope (no health fill).
            const completedH = (completed / max) * CHART_H;
            const committedH = (committed / max) * CHART_H;
            const x = BAR_GAP + i * (BAR_W + BAR_GAP);
            return (
              <g key={s.id}>
                <rect
                  x={x}
                  y={CHART_H - committedH}
                  width={BAR_W}
                  height={committedH}
                  className={excluded ? '' : 'fill-neutral-surface-sunken stroke-neutral-border'}
                  fill={excluded ? 'url(#velocity-excluded-hatch)' : undefined}
                  strokeWidth={excluded ? 0 : 1}
                  rx={2}
                >
                  <title>
                    {excluded
                      ? `${s.name}: ${completed} pts — excluded from velocity`
                      : notComputable
                        ? `${s.name}: ${completed} pts completed — no committed points to compare`
                        : `${s.name}: ${completed}/${committed} pts (${band})`}
                  </title>
                </rect>
                {!excluded && completedH > 0 && (
                  // Health-colored completed fill inside the committed envelope.
                  // The committed rect above owns the accessible <title>; this
                  // fill is decorative to keep one title per bar.
                  <rect
                    x={x}
                    y={CHART_H - completedH}
                    width={BAR_W}
                    height={completedH}
                    className={cls}
                    rx={2}
                    aria-hidden="true"
                  />
                )}
                <text
                  x={x + BAR_W / 2}
                  y={CHART_H + 12}
                  textAnchor="middle"
                  className="tppm-mono text-xs fill-neutral-text-disabled"
                >
                  {completed}
                </text>
                {excluded && (
                  <text
                    x={x + BAR_W / 2}
                    y={CHART_H + 26}
                    textAnchor="middle"
                    className="text-xs fill-neutral-text-disabled italic"
                  >
                    excl
                  </text>
                )}
              </g>
            );
          })}
          {avgY !== null && (
            // Rolling-average trendline drawn ON TOP of the bars. Neutral ink
            // (`neutral-text-primary`, navy) — never a semantic hue — so it stays
            // distinct from the green/amber/red health bars and reverses in dark
            // mode (rules 147/163). Decorative (`aria-hidden`): the numeric value
            // is already in the `{avg} ± {stdev} pts` text and the sr-only legend.
            <g aria-hidden="true" data-testid="velocity-avg-line">
              <line
                x1={0}
                y1={avgY}
                x2={chartW}
                y2={avgY}
                className="stroke-neutral-text-primary"
                strokeWidth={1.5}
                strokeDasharray="4 3"
              />
              <text
                x={chartW - 2}
                y={Math.max(avgY - 3, 9)}
                textAnchor="end"
                className="text-xs fill-neutral-text-secondary"
              >
                avg
              </text>
            </g>
          )}
        </svg>
      )}

      <p id="velocity-band-legend" className="sr-only">
        Each bar stacks completed points inside the committed-points envelope. Bar
        colour indicates {itl.lower} health: on track is 85 percent or more of
        committed points completed, at risk is 60 to 85 percent, below target is
        under 60 percent. A {itl.lower} with no committed points has no health
        band. {itl.plural} marked excluded are held out of the velocity
        average and forecast.
        {avgY !== null && ' A dashed horizontal line marks the rolling average.'}
      </p>

      <p className="text-xs text-neutral-text-secondary italic">
        Velocity feeds CPM duration estimates.
      </p>
    </>
  );
}
