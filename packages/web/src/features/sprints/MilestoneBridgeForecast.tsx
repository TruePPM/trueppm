import { useProjectForecast, useProjectVelocity } from '@/hooks/useSprints';
import { SignalPrivacyNote } from '@/components/SignalPrivacyNote';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { daysBetween, formatShortDate } from './sprintMath';
import { varianceToneChipClass, type MilestoneVarianceTone } from '@/lib/milestoneVariance';

interface Props {
  projectId: string;
  /** The active/planned sprint's bound milestone (Sprint.target_milestone), if any. */
  targetMilestoneId: string | null;
  /** CPM critical-path flag of the milestone task (#551), from the host card. */
  onCriticalPath: boolean | null;
  /** CPM total float (working days) of the milestone task (#551), from the host card. */
  totalFloatDays: number | null;
}

/**
 * The hybrid-bridge proof card region (#730, ADR-0241) — the on-screen proof of
 * the causal chain "velocity feeds the schedule", mounted inside
 * {@link AdvancingToMilestoneCard} beneath the rollup.
 *
 * Co-locates four reads for the active sprint's bound milestone:
 *   1. Scheduled (CPM) finish — the deterministic date — next to the finish
 *      forecast, so the two are seen side by side.
 *   2. Delta since last close — how the CPM finish moved and after which sprint.
 *   3. "If velocity holds" — the remaining backlog re-paced by the velocity band.
 *   4. The velocity read itself, which keeps percentile vocabulary honest.
 *
 * web-rule 166/223: the CPM date is exact (deterministic, no qualifier); the
 * forecast column renders a band with an on-screen "(velocity estimate)" qualifier
 * unless the snapshot is a real Monte Carlo run (`basis === 'monte_carlo'`), and
 * the delta is derived from `cpm_finish` movement only — never the noisy velocity
 * band. Velocity fields are gated by the ADR-0104 privacy suppression (the
 * component self-resolves it from the project velocity read), so an out-of-audience
 * reader never pulls the band here.
 */
export function MilestoneBridgeForecast({
  projectId,
  targetMilestoneId,
  onCriticalPath,
  totalFloatDays,
}: Props) {
  const itl = useIterationLabel(projectId);
  // Self-resolve the ADR-0104 velocity gate (rather than threading a prop through
  // both AdvancingToMilestoneCard call sites). We wait for the velocity read so we
  // know WHICH half to suppress — but suppression no longer gates the whole card.
  //
  // #2640: it used to. The forecast pull was disabled and the component
  // null-rendered whenever the reader was out of the velocity audience — which is
  // the DEFAULT configuration (velocity is team-private by default), so a PM or
  // PMO reader opening a milestone-bound sprint saw an empty region where the
  // schedule read should be, with nothing to say why. The CPM finish, its
  // critical-path flag and its float are deterministic schedule facts with no
  // team-performance content, and /forecast/ deliberately serves them to a
  // suppressed reader: views.py nulls velocity_low/high, remaining and
  // sprints_to_complete_* but keeps cpm_finish intact. The server drew the line
  // correctly; only the client discarded it.
  const velocity = useProjectVelocity(projectId);
  const velocityLoaded = velocity.data != null;
  const velocitySuppressed = velocity.data?.velocity_suppressed === true;
  const { data: forecast } = useProjectForecast(projectId, { enabled: velocityLoaded });

  // Guard the milestones array explicitly: a page that renders this card without
  // a real /forecast/ mock (e.g. an e2e leaning on a catch-all list route) would
  // otherwise hand us a `{count,results}` shape and crash `.find` into the root
  // error boundary (the #1190 catch-all-object hazard). Null-render instead.
  if (
    !velocityLoaded ||
    targetMilestoneId == null ||
    !forecast ||
    !Array.isArray(forecast.milestones)
  ) {
    return null;
  }

  const milestone = forecast.milestones.find((m) => m.milestone_id === targetMilestoneId);
  // No matching snapshot, or no CPM anchor to read the forecast against.
  if (!milestone?.cpm_finish) return null;

  const { sprints_to_complete_low: stcLow, sprints_to_complete_high: stcHigh } = forecast;
  const remaining = forecast.remaining_committed_points;
  // The projection is velocity-derived, so it stays hidden for a suppressed
  // reader. The server already nulls all three inputs; the explicit check keeps
  // the intent readable here rather than resting on a remote implementation detail.
  // `remaining` is nullable because the ADR-0104 gate nulls it (#2966). The
  // `!velocitySuppressed` check above already covers that case; `?? 0` makes the
  // comparison honest rather than relying on it, since the two guards protect
  // against the same thing from different directions.
  const showProjection =
    !velocitySuppressed && stcLow != null && stcHigh != null && (remaining ?? 0) > 0;

  const prev = milestone.previous;
  // The move is the server's, measured in working time (#4178): a milestone whose
  // shown date hops from the end of a Friday to the start of the next Monday has
  // not moved, and a date diff here would call it "+3d later". An older server
  // that does not send the field falls back to the date diff.
  const serverShift = milestone.cpm_finish_shift_days;
  const signedDays =
    prev?.cpm_finish == null
      ? 0
      : typeof serverShift === 'number'
        ? serverShift
        : daysBetween(prev.cpm_finish, milestone.cpm_finish);
  const showDelta = prev?.cpm_finish != null && signedDays !== 0;

  return (
    <div
      data-testid="milestone-bridge-forecast"
      className="border-t border-neutral-border pt-3 flex flex-col gap-2.5"
    >
      <span
        id="mbf-region-label"
        className="text-xs font-medium uppercase tracking-wide text-neutral-text-secondary"
      >
        Velocity vs schedule
      </span>

      <div
        role="group"
        aria-label="Scheduled finish versus finish forecast"
        className="flex flex-col gap-3 sm:flex-row sm:gap-6"
      >
        <ScheduleColumn
          cpmFinish={milestone.cpm_finish}
          onCriticalPath={onCriticalPath}
          totalFloatDays={totalFloatDays}
        />
        {velocitySuppressed ? (
          <VelocitySuppressedColumn />
        ) : (
          <ForecastColumn p50={milestone.p50} p80={milestone.p80} basis={milestone.basis} />
        )}
      </div>

      {showDelta && (
        <DeltaLine
          prevCpmFinish={prev.cpm_finish!}
          cpmFinish={milestone.cpm_finish}
          signedDays={signedDays}
          previousSprintName={milestone.previous_sprint_name}
        />
      )}

      {/* #2653 scope boundary: no ForecastHorizonHelp here, deliberately. stcLow/
          stcHigh is `_sprints_to_complete` (services.py) — a plain avg±1σ division
          over the rolling velocity window, not the clamped-horizon bootstrap
          sampler behind the useSprintForecast hook that ForecastHorizonHelp
          caveats. Same reasoning as VelocityForecastLine's BacklogForecast branch. */}
      {showProjection && (
        <p className="text-xs text-neutral-text-secondary">
          If velocity holds, ~<span className="tppm-mono">{stcLow}</span>
          {stcLow !== stcHigh && (
            <>
              –<span className="tppm-mono">{stcHigh}</span>
            </>
          )}{' '}
          more {stcHigh === 1 ? itl.lower : itl.lowerPlural} to clear{' '}
          <span className="tppm-mono">{remaining}</span> pts.
        </p>
      )}
    </div>
  );
}

/** Left column — the deterministic CPM finish, with the existing critical/float annotation. */
function ScheduleColumn({
  cpmFinish,
  onCriticalPath,
  totalFloatDays,
}: {
  cpmFinish: string;
  onCriticalPath: boolean | null;
  totalFloatDays: number | null;
}) {
  const annotation =
    onCriticalPath === true
      ? { text: 'critical path', cls: 'text-semantic-critical', aria: 'on the critical path' }
      : totalFloatDays != null
        ? {
            text: null,
            cls: 'text-neutral-text-secondary',
            aria: `${totalFloatDays} days of float remaining`,
          }
        : null;
  const annotationSuffix = annotation ? `, ${annotation.aria}` : '';
  return (
    <div className="flex-1 flex flex-col gap-1">
      <span className="text-xs font-medium uppercase tracking-wide text-neutral-text-secondary">
        Schedule (CPM)
      </span>
      <span
        role="img"
        className="text-sm font-semibold text-neutral-text-primary"
        aria-label={`Scheduled finish ${formatShortDate(cpmFinish)}${annotationSuffix}`}
      >
        <span className="tppm-mono">{formatShortDate(cpmFinish)}</span>
        {annotation && (
          <span aria-hidden="true" className={`text-xs ${annotation.cls}`}>
            {' · '}
            {annotation.text ?? (
              <>
                <span className="tppm-mono">{totalFloatDays}</span>d float
              </>
            )}
          </span>
        )}
      </span>
    </div>
  );
}

/** Right-column heading: true of a velocity band and of a simulated range alike. */
const FORECAST_HEADING = 'Finish forecast';

/**
 * Right column when the reader is outside the velocity audience (#2640, ADR-0104).
 *
 * Absence must read as *policy*, not as a broken page. The card previously
 * collapsed suppressed, unbound, no-forecast and malformed-payload into the same
 * silent `return null`, so a reader could not tell a privacy decision from a bug —
 * and, seeing a blank where a date belonged, would ask the team to open velocity
 * up. Coupling the team's privacy control to the PMO's schedule read is a
 * mechanism for a privacy default to erode org-wide; saying so plainly removes it.
 */
function VelocitySuppressedColumn() {
  return (
    <div className="flex-1 flex flex-col gap-1">
      <span className="text-xs font-medium uppercase tracking-wide text-neutral-text-secondary">
        {FORECAST_HEADING}
      </span>
      <SignalPrivacyNote subject="velocity" testId="milestone-bridge-velocity-suppressed" />
    </div>
  );
}

/**
 * Right column — the finish forecast (web-rule 166/223). A velocity-band snapshot
 * renders an "est. {p50}–{p80}" range with an on-screen "(velocity estimate)"
 * qualifier; only a real Monte Carlo snapshot may wear percentile labels.
 */
function ForecastColumn({
  p50,
  p80,
  basis,
}: {
  p50: string | null;
  p80: string | null;
  basis: string;
}) {
  const simulated = basis === 'monte_carlo';
  const chipCls =
    'tppm-mono inline-flex self-start items-center px-2 py-0.5 rounded border bg-transparent text-xs border-neutral-border text-neutral-text-primary';
  const p80Suffix = p80 ? ` to ${formatShortDate(p80)}` : '';
  return (
    <div className="flex-1 flex flex-col gap-1">
      <span className="text-xs font-medium uppercase tracking-wide text-neutral-text-secondary">
        {FORECAST_HEADING}
      </span>
      {p50 == null ? (
        // rule 119: a configured-but-not-yet-computable read shows a reason, never a blank.
        <span className="text-xs text-neutral-text-secondary">
          Estimate pending — building velocity
        </span>
      ) : simulated ? (
        <>
          <span
            role="img"
            className={chipCls}
            aria-label={`Monte Carlo P80 finish ${formatShortDate(p80 ?? p50)}`}
          >
            P80 <span className="tppm-mono">{formatShortDate(p80 ?? p50)}</span>
          </span>
          {p80 && (
            <span className="text-xs text-neutral-text-secondary">
              P50 <span className="tppm-mono">{formatShortDate(p50)}</span>
            </span>
          )}
        </>
      ) : (
        <>
          <span
            role="img"
            className={chipCls}
            aria-label={`Velocity estimate, likely finish ${formatShortDate(p50)}${p80Suffix}`}
          >
            est. <span className="tppm-mono">{formatShortDate(p50)}</span>
            {p80 && (
              <>
                –<span className="tppm-mono">{formatShortDate(p80)}</span>
              </>
            )}
          </span>
          {/* Visible on-screen (not a title tooltip — web-rules 22a/121/166): the
              honesty qualifier keeps a velocity band from reading as false precision.
              Deliberately NOT accompanied by #2495's ForecastHorizonHelp — see the
              #2495 scope-boundary test in this component's spec. That affordance
              states a *floor* bias, which comes from the clamped sampler behind
              /sprint-forecast/. A velocity_band snapshot is the deterministic,
              unclamped `_velocity_band_percentiles` derivation, so the caveat would
              claim a bias it does not have (#2643). A monte_carlo snapshot is a floor
              only when a run reaches the engine's hard sprint cap; the payload carries
              no flag for that, and the server records the snapshot as LOW confidence. */}
          <span className="text-xs italic text-neutral-text-secondary">(velocity estimate)</span>
        </>
      )}
    </div>
  );
}

/** Delta-since-last-close chip, computed on CPM finish movement only (web-rule 223). */
function DeltaLine({
  prevCpmFinish,
  cpmFinish,
  signedDays,
  previousSprintName,
}: {
  prevCpmFinish: string;
  cpmFinish: string;
  /** >0 = finish moved later (slip); measured in working time (#4178). */
  signedDays: number;
  previousSprintName: string | null;
}) {
  const tone: MilestoneVarianceTone = signedDays > 0 ? 'at-risk' : 'on-track';
  const word = signedDays > 0 ? 'later' : 'earlier';
  const signed = signedDays > 0 ? `+${signedDays}` : `${signedDays}`;
  const since = previousSprintName ?? 'the last forecast';
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        role="img"
        className={`tppm-mono inline-flex items-center px-2 py-0.5 rounded border bg-transparent text-xs ${varianceToneChipClass(tone)}`}
        aria-label={`Scheduled finish moved ${Math.abs(signedDays)} days ${word}, from ${formatShortDate(prevCpmFinish)} to ${formatShortDate(cpmFinish)}, since ${since}`}
      >
        {formatShortDate(prevCpmFinish)}
        <span aria-hidden="true">{' → '}</span>
        {formatShortDate(cpmFinish)}
        {' · '}
        {signed}d {word}
      </span>
      <span className="text-xs text-neutral-text-secondary">· since {since}</span>
    </div>
  );
}
