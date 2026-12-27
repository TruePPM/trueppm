/**
 * SprintForecastWidget — backlog delivery forecast on the project overview (#487).
 *
 * "When is the backlog done?" answered from a velocity Monte Carlo (the
 * /sprint-forecast/ read): P50/P80 sprint counts + calendar dates. Because the
 * basis is a real simulation (`monte_carlo`), P50/P80 percentile vocabulary is
 * honest here — unlike the milestone velocity *band*, which web-rule 166 keeps
 * to Early/Likely/Late. Renders an explicit team-private wall when the velocity
 * signal is gated (ADR-0104) and a warm-up state until two sprints have closed.
 *
 * Honest, but not always unbiased (#2495, #4954): both samplers clamp each run's
 * horizon, so when the server reports `horizon_saturated` the upper percentiles are
 * lower bounds. The inline caveat renders only then; every ready state still carries
 * a {@link ForecastHorizonHelp} explaining the mechanism.
 */
import { SignalPrivacyNote } from '@/components/SignalPrivacyNote';
import { ForecastHorizonHelp, HorizonCaveat } from '@/features/sprints/ForecastHorizonHelp';
import { formatShortDate } from '@/features/sprints/sprintMath';
import { useSprintForecast } from '@/hooks/useSprints';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { Tooltip } from '@/components/Tooltip';

interface Props {
  projectId: string;
}

export function SprintForecastWidget({ projectId }: Props) {
  const { data, isLoading } = useSprintForecast(projectId);

  if (isLoading || !data) return null;

  return (
    <section aria-label="Backlog forecast" data-testid="sprint-forecast-widget">
      <h2 className="text-sm font-semibold text-neutral-text-secondary uppercase tracking-wide mb-3">
        Backlog forecast
      </h2>
      <div className="rounded-card border border-neutral-border bg-neutral-surface p-4">
        <Body data={data} />
      </div>
    </section>
  );
}

function Body({ data }: { data: NonNullable<ReturnType<typeof useSprintForecast>['data']> }) {
  const itl = useIterationLabel();
  if (data.velocity_suppressed) {
    return <SignalPrivacyNote subject="backlog-forecast" size="sm" testId="forecast-suppressed" />;
  }

  // ADR-0130 D3: a continuous-flow (kanban) team forecasts from weekly throughput,
  // not sprint velocity. Branch on forecast_basis (NOT the legacy `basis`, web-rule
  // 176): the throughput path counts items + dates and has no sprint counts.
  if (data.forecast_basis === 'throughput') {
    return <ThroughputBody data={data} />;
  }

  if (data.status === 'warming_up' || data.p50_date === null || data.p80_date === null) {
    return (
      <p className="text-sm text-neutral-text-secondary" data-testid="forecast-warming-up">
        A backlog forecast appears once at least two {itl.lowerPlural} have closed
        {data.sample_count > 0 ? (
          <>
            {' '}
            (<span className="tppm-mono">{data.sample_count}</span> so far)
          </>
        ) : null}
        .
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1" data-testid="forecast-ready">
      <p className="text-sm text-neutral-text-primary">
        At current velocity,{' '}
        <Tooltip content="Story points of unfinished tasks in sprints that are not completed or canceled. Epics are not counted.">
          <span>
            the remaining sprint work
            {data.remaining_points !== null ? (
              <>
                {' '}
                (<span className="tppm-mono">{data.remaining_points}</span> pts)
              </>
            ) : null}
          </span>
        </Tooltip>{' '}
        is forecast to clear by{' '}
        <span className="tppm-mono font-semibold">{formatShortDate(data.p50_date)}</span>.
      </p>
      {/* #2495: the sampler clamps each run's sprint horizon, so P80 here is a floor
          rather than an unbiased percentile. The claim "Monte Carlo over velocity" is
          true and, on its own, misleadingly confident — the help sits next to it. */}
      <p className="flex flex-wrap items-center gap-x-1 text-xs text-neutral-text-secondary">
        <span>
          P50 ≈ <span className="tppm-mono">{data.p50_sprints}</span>{' '}
          {data.p50_sprints === 1 ? itl.lower : itl.lowerPlural} · P80{' '}
          <span className="tppm-mono">{formatShortDate(data.p80_date)}</span> (
          <span className="tppm-mono">{data.p80_sprints}</span>{' '}
          {data.p80_sprints === 1 ? itl.lower : itl.lowerPlural}) · Monte&nbsp;Carlo over velocity
          <HorizonCaveat saturated={data.horizon_saturated} basis="velocity" />
        </span>
        <ForecastHorizonHelp basis="velocity" saturated={data.horizon_saturated} />
      </p>
    </div>
  );
}

/**
 * Throughput-basis forecast (ADR-0130 D3) — a flow team with no sprint cadence.
 * Counts items, not points; reports dates, not sprint counts. Both bases are real
 * Monte Carlo, so P50/P80/P95 stay honest (web-rule 166); only the vocabulary is
 * flow-native ("throughput", "items") rather than velocity ("velocity", "sprints").
 */
function ThroughputBody({
  data,
}: {
  data: NonNullable<ReturnType<typeof useSprintForecast>['data']>;
}) {
  if (data.status === 'insufficient_flow_history' || data.p50_date === null) {
    return (
      <p className="text-sm text-neutral-text-secondary" data-testid="forecast-insufficient-flow">
        A throughput forecast needs at least 4 weeks of completed-work history
        {data.sample_count > 0 ? (
          <>
            {' '}
            (<span className="tppm-mono">{data.sample_count}</span> so far)
          </>
        ) : null}
        .
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1" data-testid="forecast-ready-throughput">
      <p className="text-sm text-neutral-text-primary">
        At current throughput, the remaining open work
        {data.remaining_count !== null ? (
          <>
            {' '}
            (<span className="tppm-mono">{data.remaining_count}</span> item
            {data.remaining_count === 1 ? '' : 's'})
          </>
        ) : null}{' '}
        is forecast to clear by{' '}
        <span className="tppm-mono font-semibold">{formatShortDate(data.p50_date)}</span>.
      </p>
      {/* #2495: the weekly-throughput sampler clamps each run's horizon identically to
          the velocity one (`max_weeks`), so these upper percentiles are floors too. */}
      <p className="flex flex-wrap items-center gap-x-1 text-xs text-neutral-text-secondary">
        <span>
          P50 <span className="tppm-mono">{formatShortDate(data.p50_date)}</span>
          {data.p80_date ? (
            <>
              {' · P80 '}
              <span className="tppm-mono">{formatShortDate(data.p80_date)}</span>
            </>
          ) : null}
          {data.p95_date ? (
            <>
              {' · P95 '}
              <span className="tppm-mono">{formatShortDate(data.p95_date)}</span>
            </>
          ) : null}{' '}
          · Monte&nbsp;Carlo over weekly throughput
          <HorizonCaveat saturated={data.horizon_saturated} basis="throughput" />
        </span>
        <ForecastHorizonHelp basis="throughput" saturated={data.horizon_saturated} />
      </p>
    </div>
  );
}
