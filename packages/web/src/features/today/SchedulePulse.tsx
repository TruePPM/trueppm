import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { Tooltip } from '@/components/Tooltip';
import { useActiveSprint } from '@/hooks/useSprints';
import { useProject } from '@/hooks/useProject';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { registry } from '@/lib/widget-registry';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';
import { milestoneForecastText } from '@/lib/milestoneForecast';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import type { MilestoneForecast } from '@/types';
import {
  useProjectScheduleSummary,
  type ProjectScheduleSummary,
} from './useProjectScheduleSummary';

type Health = ProjectScheduleSummary['schedule_health'];

// Reuse the project-overview health treatment so Today and Overview never drift.
// Color is never the only signal — every pill carries its text label (WCAG 1.4.1).
const HEALTH_PILL: Record<Health, string> = {
  on_track: 'border-semantic-on-track/40 text-semantic-on-track',
  at_risk: 'border-semantic-at-risk/40 text-semantic-at-risk',
  critical: 'border-semantic-critical/40 text-semantic-critical',
  unknown: 'border-neutral-border text-neutral-text-secondary',
};
// Words come from the one health vocabulary (lib/healthBand, #3502) plus the
// local `unknown` fallback, which is not a band — it means no summary loaded.
const HEALTH_LABEL: Record<Health, string> = {
  ...HEALTH_BAND_LABEL,
  unknown: 'Unknown',
};

const KPI_LABEL = 'text-xs uppercase tracking-[.06em] text-neutral-text-secondary';

// The strip's links are short, so the hit area grows past the text on a touch screen.
const LINK_FOCUS =
  "relative before:absolute before:-inset-x-1 before:-inset-y-1 before:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1";

/**
 * A KPI chip: small label over a value. `critical`/`warn` tint the value. With `to` the
 * whole chip is one link and its value is underlined, so it does not rely on hover.
 */
function KpiChip({
  label,
  value,
  tone = 'neutral',
  to,
  toLabel,
}: {
  label: string;
  value: string;
  tone?: 'neutral' | 'warn' | 'critical';
  to?: string;
  /** What the link opens, for its accessible name. */
  toLabel?: string;
}) {
  const valueTone =
    tone === 'critical'
      ? 'text-semantic-critical'
      : tone === 'warn'
        ? 'text-semantic-at-risk'
        : 'text-neutral-text-primary';
  const body = (
    <>
      <span className={KPI_LABEL}>{label}</span>
      <span
        className={`text-[15px] font-semibold tabular-nums ${valueTone} ${
          to ? 'underline decoration-dotted underline-offset-4 group-hover:decoration-solid' : ''
        }`}
      >
        {value}
      </span>
    </>
  );
  if (!to) return <div className="flex flex-col">{body}</div>;
  return (
    <Link
      to={to}
      aria-label={`${label}: ${value}. View ${toLabel}.`}
      className={`group flex flex-col rounded ${LINK_FOCUS}`}
    >
      {body}
    </Link>
  );
}

/**
 * The next milestone's confidence tier, always beside both of its dates and its age.
 *
 * The tier alone reads as a verdict, so it is never shown without the band. With no band
 * the chip gives the server's reason, because a blank would look like a clean forecast.
 */
function MilestoneConfidenceChip({
  projectId,
  forecast,
}: {
  projectId: string;
  forecast: MilestoneForecast | undefined;
}) {
  const iteration = useIterationLabel(projectId);
  const text = milestoneForecastText(forecast, iteration.lower);
  if (!text) return null;
  let body: ReactNode;
  if (text.computed) {
    body = (
      <span className="text-xs text-neutral-text-secondary">
        <span className="text-[15px] font-semibold text-neutral-text-primary">
          <DefinitionTip term={text.tier} definition={text.definition} />
        </span>{' '}
        {[text.dates, text.asOf].filter(Boolean).join(' · ')}
        {text.stale && <span className="text-semantic-at-risk"> · {text.stale}</span>}
      </span>
    );
  } else {
    body = <span className="text-xs text-neutral-text-secondary">Not computed: {text.reason}</span>;
  }
  return (
    <div className="flex flex-col" data-testid="pulse-milestone-confidence">
      <span className={KPI_LABEL}>Milestone confidence</span>
      {body}
    </div>
  );
}

/**
 * The Unified Today schedule strip (ADR-0180). Read-only, though its figures link to the
 * rows behind them: it surfaces the project's
 * schedule-health signal (from `GET /projects/{id}/overview/`) and the active sprint's
 * live progress derived from the board tasks — the one-way board → schedule rollup link
 * that is the headline of the unified view. Nothing here edits sprint content; the flow
 * is strictly board → strip. The `today_view.gate_status` slot is an OSS extension point
 * (ADR-0029) — Enterprise registers gate-status / change-request cards; OSS renders nothing.
 *
 * The two halves are methodology-aware (ADR-0107, issue 1338): WATERFALL drops the
 * (always-empty) sprint rollup; AGILE drops the CPM/SPI/critical-path cluster — which is
 * off-vocabulary once the Schedule and Calendar views are themselves hidden — and
 * foregrounds the sprint; HYBRID lights up both. The tab itself is never gated.
 */
/**
 * The schedule-health KPI row, or the one error line that replaces it.
 *
 * A failed load shows a single alert rather than four chips reading "—" or
 * "0": zeros here would be indistinguishable from a genuinely clean schedule,
 * which is the reading that matters least to be wrong about.
 */
function ScheduleKpiChips({
  projectId,
  error,
  overview,
  pctComplete,
}: {
  projectId: string;
  error: unknown;
  overview: ProjectScheduleSummary | undefined;
  pctComplete: number | null;
}) {
  if (error) {
    return (
      <span role="alert" className="text-[13px] text-semantic-critical">
        Couldn&apos;t load schedule status.
      </span>
    );
  }
  const base = `/projects/${projectId}`;
  const critical = overview?.critical_task_count ?? 0;
  const late = overview?.tasks_late_count ?? 0;
  // `leaf=1` leaves out phases and subtasks, as both counts do, so the list a figure opens
  // holds exactly the tasks it counted. A zero has nothing to open and stays plain text.
  return (
    <>
      <KpiChip label="Complete" value={pctComplete != null ? `${pctComplete}%` : '—'} />
      <KpiChip
        label="Critical"
        value={String(critical)}
        tone={critical > 0 ? 'warn' : 'neutral'}
        to={critical > 0 ? `${base}/grid?critical=1&leaf=1` : undefined}
        toLabel="critical tasks"
      />
      <KpiChip
        label="Late"
        value={String(late)}
        tone={late > 0 ? 'critical' : 'neutral'}
        to={late > 0 ? `${base}/grid?due=overdue&leaf=1` : undefined}
        toLabel="late tasks"
      />
      {overview?.next_milestone && (
        <>
          <KpiChip
            label="Next milestone"
            value={`${overview.next_milestone.name} · ${overview.next_milestone.percent_complete}%`}
            to={`${base}/tasks/${overview.next_milestone.id}`}
            toLabel="the milestone"
          />
          <MilestoneConfidenceChip
            projectId={projectId}
            forecast={overview.next_milestone.forecast}
          />
        </>
      )}
    </>
  );
}

export function SchedulePulse({ projectId }: { projectId: string }) {
  const { data: overview, isLoading, error } = useProjectScheduleSummary(projectId);
  // Three states, not two (#3517): a failed or in-flight sprints read must not
  // render the "No active sprint" claim — that sentence is a fact about the project.
  const { sprint, isLoading: sprintLoading, error: sprintError } = useActiveSprint(projectId);
  const { tasks } = useScheduleTasks(projectId);

  // Read the server-resolved methodology (ADR-0107), never the raw override. Default to
  // HYBRID (the superset) while the project loads so neither half flashes in then out.
  const { data: project } = useProject(projectId);
  const methodology = project?.effective_methodology ?? 'HYBRID';
  const showScheduleSignals = methodology !== 'AGILE';
  const showSprintRollup = methodology !== 'WATERFALL';

  // Live sprint percent-complete: the sprint serializer's completion_ratio_* is null
  // until close, so derive it from the already-loaded board tasks scoped to the active
  // sprint (board → strip). Task-count basis (committed points are snapshotted at
  // activation and miss mid-sprint scope); good enough for the v1 pulse.
  const sprintTasks = sprint && tasks ? tasks.filter((t) => t.sprintId === sprint.id) : [];
  const sprintDone = sprintTasks.filter((t) => t.status === 'COMPLETE').length;
  const sprintTotal = sprintTasks.length;
  const sprintPct = sprintTotal > 0 ? Math.round((sprintDone / sprintTotal) * 100) : null;

  const gateSlots = registry.get('today_view.gate_status');

  // The skeleton stands in for the schedule cluster only; AGILE doesn't render it, so
  // skip straight to the sprint-foregrounded strip rather than flash an empty skeleton.
  if (showScheduleSignals && isLoading) {
    return (
      <section
        aria-label="Schedule status"
        aria-busy="true"
        className="border-b border-neutral-border bg-neutral-surface-raised px-4 py-3"
      >
        <div role="status" aria-label="Loading schedule status" className="flex gap-6">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              aria-hidden="true"
              className="h-9 w-24 motion-safe:animate-pulse rounded bg-neutral-surface-sunken"
            />
          ))}
        </div>
      </section>
    );
  }

  const health: Health = overview?.schedule_health ?? 'unknown';
  const pctComplete =
    overview && overview.total_tasks > 0
      ? Math.round((overview.complete_tasks / overview.total_tasks) * 100)
      : null;

  return (
    <section
      aria-label="Schedule status"
      className="border-b border-neutral-border bg-neutral-surface-raised px-4 py-3"
      data-testid="schedule-pulse"
    >
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        {showScheduleSignals && (
          <>
            {/* Schedule health band */}
            <Link
              to={`/projects/${projectId}/schedule`}
              aria-label={`Schedule health: ${HEALTH_LABEL[health]}${
                overview?.spi != null ? `, SPI ${overview.spi.toFixed(2)}` : ''
              }. View the schedule.`}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold hover:bg-neutral-surface-sunken ${LINK_FOCUS} ${HEALTH_PILL[health]}`}
              data-testid="pulse-health"
            >
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
              {HEALTH_LABEL[health]}
              {overview?.spi != null && (
                <span className="font-normal text-neutral-text-secondary">
                  · SPI {overview.spi.toFixed(2)}
                </span>
              )}
            </Link>

            <ScheduleKpiChips
              projectId={projectId}
              error={error}
              overview={overview}
              pctComplete={pctComplete}
            />
          </>
        )}

        {/* Enterprise gate / change-request slot (ADR-0029) — empty in OSS. */}
        {gateSlots.map((reg) => {
          const Slot = reg.component;
          return <Slot key={reg.id} />;
        })}

        {/* Sprint rollup chip — the board → schedule link. Right-aligned beside the
            schedule cluster; left-aligned and foregrounded on AGILE where it stands alone. */}
        {showSprintRollup && (
          <div className={showScheduleSignals ? 'ml-auto' : ''} data-testid="pulse-sprint">
            {sprint ? (
              <div className="min-w-[200px] max-w-[280px] rounded-card border border-neutral-border bg-neutral-surface px-3 py-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-[12px] font-semibold text-neutral-text-primary">
                    {sprint.name}
                  </span>
                </div>
                {sprintPct != null ? (
                  /* One progress slot (#3210): the percentage is no longer drawn as a
                     numeral beside the bar; it lives in the accessible name and the
                     tooltip (hover and keyboard focus). */
                  <Tooltip
                    describe={false}
                    content={`${sprintPct}% complete · ${sprintDone} of ${sprintTotal} tasks`}
                  >
                    <div
                      tabIndex={0}
                      className={[
                        'mt-1 h-1.5 w-full overflow-hidden rounded-full bg-neutral-surface-sunken',
                        'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
                        sprintPct === 100
                          ? 'outline outline-1 outline-offset-[1.5px] outline-brand-primary'
                          : '',
                      ].join(' ')}
                      role="progressbar"
                      aria-valuenow={sprintPct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={`Active sprint ${sprint.name}: ${sprintPct}% complete (${sprintDone} of ${sprintTotal} tasks)`}
                    >
                      <div
                        className="h-full rounded-full bg-brand-primary"
                        style={{ width: `${sprintPct}%` }}
                      />
                    </div>
                  </Tooltip>
                ) : (
                  <span className="text-xs text-neutral-text-secondary">
                    No committed tasks yet
                  </span>
                )}
                <span className="mt-0.5 block text-xs text-neutral-text-secondary">
                  ↳ {sprintDone}/{sprintTotal} done · live from the board
                </span>
              </div>
            ) : sprintError ? (
              <span
                className="text-[12px] text-neutral-text-secondary"
                data-testid="pulse-sprint-error"
              >
                Couldn&rsquo;t load sprint
              </span>
            ) : sprintLoading ? (
              <span
                className="text-[12px] text-neutral-text-secondary"
                data-testid="pulse-sprint-loading"
              >
                Loading sprint&hellip;
              </span>
            ) : (
              <span
                className="text-[12px] text-neutral-text-secondary"
                data-testid="pulse-no-sprint"
              >
                No active sprint
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
