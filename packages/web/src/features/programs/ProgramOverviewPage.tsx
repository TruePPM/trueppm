import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { apiClient } from '@/api/client';
import { useProgram } from '@/hooks/useProgram';
import { QueryErrorState } from '@/components/QueryErrorState';
import { PinToggle } from '@/components/PinToggle';
import { isMemberProgram } from '@/lib/projectMembership';
import { outOfDateForecastIds } from './outOfDateForecasts';
import { ProgramIdentitySquare } from './ProgramIdentitySquare';
import { SampleDataBanner } from './SampleDataBanner';
import { useProgramMembers } from './hooks/useProgramMembers';
import { ROLE_ADMIN, ROLE_OWNER } from '@/lib/roles';
import {
  HEALTH_BAND_LABEL,
  type HealthBand as SharedHealthBand,
  type ProgramHealthReason,
} from '@/lib/healthBand';
import { useProgramId } from '@/hooks/useProgramId';
import { fmtUtcLong, fmtUtcMedium } from '@/lib/formatUtcDate';
import { useFeatureFlag } from '@/lib/featureFlags';
import { SHELL_V2_FLAG } from '@/features/shell2/ShellGate';
import { RatesNote } from '@/features/project/cost/RatesNote';
import { ProgramOverview2 } from './ProgramOverview2';

// ---------------------------------------------------------------------------
// API response types (GET /programs/{id}/rollup/ — ADR-0088, #713)
// ---------------------------------------------------------------------------

/**
 * A rollup band is the shared health vocabulary plus `unknown` — a program with
 * no per-project source yet. The three real bands come from `lib/healthBand` so
 * the words here can never drift from the ones the project surfaces print.
 */
export type HealthBand = SharedHealthBand | 'unknown';
type AggregationPolicy = 'worst' | 'average' | 'weighted_by_budget' | 'task_weighted';

/**
 * A built KPI: value present (may be null when there is no data yet). `unit` is
 * `calendar_days` for the day variances, the workspace ISO-4217 code for
 * `cost_variance` (whose value is a decimal string), `ratio` for
 * `budget_utilization` (ADR-1324), and `date` for `p80_completion` (an ISO date).
 * A null value, or `unknown` for a band, carries the server's `reason` (rule 119,
 * ADR-1314); `as_of` / `driver_project_id` / `projects_without_forecast` are
 * `p80_completion` only (#4779).
 */
interface AvailableKpi {
  available: true;
  value: string | number | null;
  unit?: string;
  reason?: string;
  projects_without_budget?: number;
  /** Which projects `projects_without_budget` counts; served only to a cost-gated caller (#4799). */
  projects_without_budget_ids?: string[];
  missing_rate_count?: number;
  projects_without_planned_duration?: number;
  as_of?: string | null;
  driver_project_id?: string | null;
  projects_without_forecast?: number;
  /** Which projects `projects_without_forecast` counts (#4799). */
  projects_without_forecast_ids?: string[];
  /** Forecasts the P80 read that no longer describe their plan; they stay in it (#2408). */
  projects_with_stale_forecast?: number;
  /** Which projects `projects_with_stale_forecast` counts (#2408). */
  projects_with_stale_forecast_ids?: string[];
  /** Forecasts run before a forecast waited for other projects; they can be too early (#5432). */
  projects_ignoring_external_links?: number;
  projects_ignoring_external_links_ids?: string[];
  /** The program P50 / P80 / P95, each the latest of that percentile (#2408). */
  percentiles?: ProgramForecastPercentiles;
  /** `open_risks` only (#4246): of the counted risks, unowned and overdue. */
  unowned_count?: number;
  overdue_count?: number;
}

/**
 * One program percentile (#2408): the latest of it across the projects' newest
 * forecasts, with its own driver and the projects it leaves out. Not a joint
 * probability — the program's own percentile would be this date or later.
 */
export interface ProgramForecastPercentile {
  value: string | null;
  driver_project_id: string | null;
  projects_without: number;
  projects_without_ids: string[];
}

export interface ProgramForecastPercentiles {
  p50: ProgramForecastPercentile;
  p80: ProgramForecastPercentile;
  p95: ProgramForecastPercentile;
}

/**
 * The P50 · P95 range beside the program P80, as one line, and the projects each of
 * the two leaves out beyond the P80's own exclusions (#2408). The server decides
 * every date and every gap; this only words them.
 */
export function percentileRange(
  percentiles: ProgramForecastPercentiles | undefined,
): { range: string; gaps: string[] } | null {
  if (!percentiles) return null;
  const base = percentiles.p80.projects_without;
  const part = (label: string, p: ProgramForecastPercentile) =>
    `${label} ${p.value ? fmtUtcMedium(p.value) : 'not computed'}`;
  const gaps = (['p50', 'p95'] as const)
    .map((q) => {
      const extra = percentiles[q].projects_without - base;
      return extra > 0
        ? `${q.toUpperCase()} leaves out ${extra} more ${extra === 1 ? 'project' : 'projects'}`
        : null;
    })
    .filter((g): g is string => g !== null);
  return { range: `${part('P50', percentiles.p50)} · ${part('P95', percentiles.p95)}`, gaps };
}

/**
 * A KPI with no value: not built yet (none today; `no_montecarlo_store` is the
 * pre-#4779 server's reason for `p80_completion`), missing per-project cost data
 * (`no_budget` / `missing_rates`), every project's leaf work planning no days so no
 * earned value has a basis (`no_planned_duration`, cost variance only, ADR-1447), or
 * hidden from a caller below program Admin (`cost_restricted`, ADR-1324 §4).
 */
interface UnavailableKpi {
  available: false;
  reason:
    | 'no_montecarlo_store'
    | 'no_budget'
    | 'missing_rates'
    | 'no_planned_duration'
    | 'cost_restricted';
  projects_without_budget?: number;
  projects_without_budget_ids?: string[];
  missing_rate_count?: number;
  projects_without_planned_duration?: number;
}

type RollupKpiEntry = AvailableKpi | UnavailableKpi;

/** A project's latest posted status update as a program row shows it (#4799). */
export interface ProgramRollupLatestUpdate {
  id: string;
  seq: number;
  rag: 'green' | 'amber' | 'red';
  computed_health: string;
  first_line: string;
  author_name: string | null;
  posted_at: string;
}

/**
 * One row of the rollup's `projects` (#4799). A project the caller is not a member
 * of has `accessible: false` and nulls everywhere but its id and name.
 */
export interface ProgramRollupRow {
  id: string;
  name: string;
  accessible: boolean;
  schedule_health: HealthBand | null;
  /** SPI proxy the band came from, and what it was measured against (#4311). */
  spi?: number | null;
  spi_basis?: 'baseline' | 'no_baseline' | null;
  p50: string | null;
  p80: string | null;
  forecast_as_of: string | null;
  commitment_date: string | null;
  p80_delta_vs_commitment_days: number | null;
  p80_delta_vs_commitment_reason: 'no_commitment' | 'no_forecast' | null;
  /** Incomplete leaf tasks with 5 or fewer working days of float; null when not a member. */
  at_risk_count: number | null;
  lead_name: string | null;
  latest_update: ProgramRollupLatestUpdate | null;
}

/** The overview's supporting-tile counts, all server facts (#4799). */
export interface ProgramRollupSummary {
  /** Projects the caller is a member of: what every count here is over. */
  projects_in_scope_count: number;
  projects_on_track: number;
  open_risk_count: number;
  cross_project_link_count: number;
  /**
   * Of those links, the ones waiting on a predecessor behind its baseline by the
   * program's slip threshold; `null` when the slip policy is No action (#676).
   * Absent for an agent that may not read Baselines or Dependencies.
   */
  slipping_cross_project_link_count?: number | null;
}

/** The worst-placed project the caller is a member of (#4855). */
export interface ProgramRollupCriticalProject {
  id: string;
  name: string;
  health: SharedHealthBand;
}

/** The soonest milestone due today or later on the caller's projects (#4855). */
export interface ProgramRollupNextMilestone {
  id: string;
  name: string;
  /** The milestone's forecast finish (`early_finish`), an ISO date. */
  date: string;
  project_id: string;
  project_name: string;
}

export interface ProgramRollup {
  aggregation_policy: AggregationPolicy;
  policy_available: boolean;
  /**
   * Why the policy fell back to average. `no_budget`: a project has no budget.
   * `cost_restricted`: the caller may not see every project's budget, so budget
   * weighting is not applied for them (ADR-1324 §7); the copy stays generic.
   */
  policy_unavailable_reason?: 'no_budget' | 'cost_restricted' | null;
  project_count: number;
  /** The SPI schedule-health rollup under the aggregation policy (ADR-0088, ADR-1314). */
  program_health: HealthBand;
  program_health_reason?: 'no_projects' | 'no_planned_work' | null;
  /** The worst health band among the program's projects (ADR-1464), beside `program_health`. */
  health_band?: string;
  health_reason?: ProgramHealthReason | null;
  health_as_of?: string | null;
  derivation?: {
    total: number;
    computable: number;
    reported: number;
    /** Null when nothing is computable, or when the caller may not open it. */
    driver_project: { id: string; name: string } | null;
    driver_restricted: boolean;
  };
  kpis: Record<string, RollupKpiEntry>;
  /** When the server computed the payload; `p80_completion` carries its own. */
  as_of?: string;
  /**
   * One server sentence per figure, keyed by `program_health` and KPI name, plus
   * `p50_completion` / `p95_completion` for the lead figure's range (#2408).
   */
  definitions?: Record<string, string>;
  /** One row per contributing project, sorted by slip (#4799). */
  projects?: ProgramRollupRow[];
  /** The p80_completion figure, served whether or not that KPI is enabled (#4799). */
  forecast?: AvailableKpi;
  /** Counts behind the supporting tiles (#4799). */
  summary?: ProgramRollupSummary;
  /**
   * Served whether or not any KPI is enabled (#4855); `null` when none of the
   * caller's projects has a band. Absent for an agent that may not read Baselines.
   */
  critical_project?: ProgramRollupCriticalProject | null;
  /** Served whether or not any KPI is enabled (#4855); `null` when none is due. */
  next_milestone?: ProgramRollupNextMilestone | null;
}

// ---------------------------------------------------------------------------
// Display metadata
// ---------------------------------------------------------------------------

const KPI_LABELS: Record<string, string> = {
  schedule_health: 'Schedule health',
  milestone_health: 'Milestone health',
  baseline_variance: 'Baseline variance',
  schedule_variance: 'Schedule variance',
  critical_tasks: 'Critical tasks',
  at_risk_tasks: 'At-risk tasks',
  risk_score: 'Risk score',
  cost_variance: 'Cost variance',
  budget_utilization: 'Budget utilization',
  p80_completion: 'P80 completion',
  open_risks: 'Open risks',
};

const HEALTH_KPIS = new Set(['schedule_health', 'milestone_health']);
const VARIANCE_KPIS = new Set(['baseline_variance', 'schedule_variance']);

export const HEALTH_LABEL: Record<HealthBand, string> = {
  ...HEALTH_BAND_LABEL,
  unknown: 'Unknown',
};

// Health band → KpiCard variant. unknown is neutral so a data-less program is
// not painted as a problem (mirrors ProjectOverviewPage).
export const HEALTH_VARIANT: Record<HealthBand, KpiVariant> = {
  on_track: 'on-track',
  at_risk: 'at-risk',
  critical: 'critical',
  not_computable: 'neutral',
  unknown: 'neutral',
};

const POLICY_LABEL: Record<AggregationPolicy, string> = {
  worst: 'Worst-case',
  average: 'Average',
  weighted_by_budget: 'Budget-weighted',
  task_weighted: 'Task-weighted',
};

// Plain-language explanation for a deferred KPI, keyed by its machine reason so
// the PM understands why a KPI they enabled is blank rather than seeing nothing.
const DEFERRED_REASON_LABEL: Record<UnavailableKpi['reason'], string> = {
  no_montecarlo_store: 'Needs a saved Monte Carlo run',
  no_budget: 'Needs a budget on every project',
  missing_rates: 'Needs a rate for everyone on the project',
  no_planned_duration: 'No project is scheduled yet',
  cost_restricted: 'Restricted to managers of every project',
};

// Plain-language copy for the rule-119 `reason` a figure carries when its value is
// null (or a band is `unknown`). Unknown codes fall back to a generic line rather
// than printing the machine string.
const NO_VALUE_REASON_LABEL: Record<string, string> = {
  no_projects: 'No projects in this program',
  no_planned_work: 'No work planned yet',
  no_milestones: 'No milestones yet',
  no_baseline: 'Needs an active baseline',
  no_completed_work: 'No baselined work complete yet',
  no_forecast: 'No project has a forecast yet',
};

export function noValueReason(reason: string | undefined): string | undefined {
  return reason === undefined ? undefined : (NO_VALUE_REASON_LABEL[reason] ?? 'No data yet');
}

/** "2 projects not yet scheduled": projects with no planned duration (ADR-1447). */
function notYetScheduled(n: number): string {
  return `${n} ${n === 1 ? 'project' : 'projects'} not yet scheduled`;
}

/** The reason line, naming how much is missing when the server says (ADR-1324 §3). */
function unavailableSub(entry: UnavailableKpi): string {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  if (entry.reason === 'no_budget' && entry.projects_without_budget) {
    return `${plural(entry.projects_without_budget, 'project has', 'projects have')} no budget`;
  }
  if (entry.reason === 'missing_rates' && entry.missing_rate_count) {
    return `${plural(entry.missing_rate_count, 'person has', 'people have')} no rate`;
  }
  if (entry.reason === 'no_planned_duration' && entry.projects_without_planned_duration) {
    return notYetScheduled(entry.projects_without_planned_duration);
  }
  return DEFERRED_REASON_LABEL[entry.reason] ?? 'Not available';
}

/** A decimal-string amount in an ISO-4217 currency; falls back to the bare number. */
function formatMoney(value: number, currency: string | undefined): string {
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: currency ?? 'USD',
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return value.toFixed(0);
  }
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useProgramRollup(programId: string | undefined) {
  return useQuery<ProgramRollup>({
    queryKey: ['program-rollup', programId],
    queryFn: async () => {
      const res = await apiClient.get<ProgramRollup>(`/programs/${programId}/rollup/`);
      return res.data;
    },
    enabled: !!programId,
  });
}

// ---------------------------------------------------------------------------
// KPI card (mirrors ProjectOverviewPage's KpiCard visual language)
// ---------------------------------------------------------------------------

export type KpiVariant = 'on-track' | 'at-risk' | 'critical' | 'neutral';

interface KpiCardProps {
  label: string;
  value: string;
  sub?: string;
  variant?: KpiVariant;
  /** Deferred KPI — render muted/dashed so it reads as "not yet available". */
  muted?: boolean;
  /** Drill-down route; when set the whole card is an interactive `<Link>`. */
  to?: string;
  /** Destination noun for the interactive card's `aria-label`. */
  toLabel?: string;
}

function KpiCard({
  label,
  value,
  sub,
  variant = 'neutral',
  muted = false,
  to,
  toLabel,
}: KpiCardProps) {
  const valueColor = muted
    ? 'text-neutral-text-disabled'
    : {
        'on-track': 'text-semantic-on-track',
        'at-risk': 'text-semantic-at-risk',
        critical: 'text-semantic-critical',
        neutral: 'text-neutral-text-primary',
      }[variant];

  const border = muted ? 'border-dashed border-neutral-border' : 'border-neutral-border';
  const baseClass = `flex flex-col gap-1 p-4 rounded-card border ${border} bg-neutral-surface-raised min-w-0 overflow-hidden [container-type:inline-size]`;

  const body = (
    <>
      <span className="text-xs font-medium uppercase tracking-wide text-neutral-text-secondary break-words">
        {label}
      </span>
      <span
        className={`font-semibold tppm-mono break-words leading-tight text-[clamp(0.875rem,7cqi,1.5rem)] ${valueColor}`}
      >
        {value}
      </span>
      {/* `-secondary`, not `-disabled` (rule 169, #3477): `sub` is always
          readable copy — a deferred KPI's plain-language reason, or a
          variance card's "vs baseline" — never an inert control, and
          `-disabled` falls below the WCAG AA contrast floor for text. */}
      {sub && (
        <span className="text-xs text-neutral-text-secondary tppm-mono break-words">{sub}</span>
      )}
    </>
  );

  // Interactive drill-down: the whole card is a single <Link> (mirrors
  // ProjectOverviewPage's KpiCard — hover-lift via border+translate, never a
  // shadow, rule 1). The aria-label replaces the inner text so the destination
  // is announced as one action, and `min-h-[44px]` guarantees the rule-5 touch
  // target. A deferred (muted) or real-zero KPI never receives `to`, so a
  // data-less card stays a static read (rule 172).
  if (to) {
    const subSuffix = sub ? `, ${sub}` : '';
    return (
      <Link
        to={to}
        aria-label={`${label}: ${value}${subSuffix}. View ${toLabel ?? 'details'}.`}
        className={`${baseClass} min-h-[44px] transition-[transform,border-color] motion-safe:hover:-translate-y-px hover:border-brand-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1`}
      >
        {body}
      </Link>
    );
  }

  return <div className={baseClass}>{body}</div>;
}

function KpiSkeleton() {
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6 gap-4">
      {Array.from({ length: 6 }).map((_, i) => (
        <div
          key={i}
          className="h-24 rounded-card border border-neutral-border motion-safe:animate-pulse bg-neutral-surface-raised"
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// KPI value formatting
// ---------------------------------------------------------------------------

/** Format a signed day-variance as "+9d" / "−3d" / "—". Late (positive) is bad. */
function formatVariance(value: number | null): { display: string; variant: KpiVariant } {
  if (value === null) return { display: '—', variant: 'neutral' };
  const rounded = Math.round(value);
  if (rounded > 0) return { display: `+${rounded}d`, variant: 'at-risk' };
  if (rounded < 0) return { display: `${rounded}d`, variant: 'on-track' };
  return { display: '0d', variant: 'neutral' };
}

export interface RenderedKpi {
  key: string;
  label: string;
  value: string;
  sub?: string;
  variant: KpiVariant;
  muted: boolean;
}

/** The `open_risks` governance line (#4246): the unowned and overdue counts, both stated. */
export function openRisksSub(entry: RollupKpiEntry): string {
  if (!entry.available) return '';
  if (entry.value === 0) return 'no open or mitigating risks';
  return `${entry.unowned_count ?? 0} unowned · ${entry.overdue_count ?? 0} overdue`;
}

export function renderKpi(key: string, entry: RollupKpiEntry): RenderedKpi {
  const label = KPI_LABELS[key] ?? key;

  if (!entry.available) {
    return {
      key,
      label,
      value: '—',
      sub: unavailableSub(entry),
      variant: 'neutral',
      muted: true,
    };
  }

  if (HEALTH_KPIS.has(key)) {
    const band = (entry.value as HealthBand) ?? 'unknown';
    return {
      key,
      label,
      value: HEALTH_LABEL[band],
      sub: band === 'unknown' ? noValueReason(entry.reason) : undefined,
      variant: HEALTH_VARIANT[band],
      muted: false,
    };
  }

  if (VARIANCE_KPIS.has(key)) {
    const { display, variant } = formatVariance(entry.value as number | null);
    return {
      key,
      label,
      value: display,
      sub: entry.value === null ? noValueReason(entry.reason) : 'vs baseline',
      variant,
      muted: false,
    };
  }

  if (entry.unit === 'date') {
    // An ISO calendar date, formatted UTC-pinned (web-rule 189). Projects with no
    // forecast are left out of the date by the server, and stale forecasts stay in it
    // (#2408), so the card says both. It always ends by saying what the date is: the
    // latest project P80, which is not a joint program forecast.
    const date = typeof entry.value === 'string' ? fmtUtcLong(entry.value) : null;
    const skipped = entry.projects_without_forecast ?? 0;
    const stale = Math.max(
      entry.projects_with_stale_forecast ?? 0,
      outOfDateForecastIds(entry).length,
    );
    // The P50 · P95 range by the same rule (#2408); a server without it falls back
    // to the P80-only wording.
    const range = percentileRange(entry.percentiles);
    const notes = [
      skipped > 0
        ? `excludes ${skipped} ${skipped === 1 ? 'project' : 'projects'} without a forecast`
        : null,
      stale > 0 ? `${stale} ${stale === 1 ? 'forecast' : 'forecasts'} out of date` : null,
      ...(range?.gaps ?? []),
    ].filter((n): n is string => n !== null);
    const caveat = range
      ? 'latest project percentiles, not a joint forecast'
      : 'latest project P80, not a joint forecast';
    return {
      key,
      label,
      value: date ?? '—',
      sub:
        date === null
          ? noValueReason(entry.reason)
          : [range?.range, ...notes, caveat].filter((n): n is string => Boolean(n)).join(' · '),
      variant: 'neutral',
      muted: false,
    };
  }

  if (key === 'cost_variance') {
    // Negative = over budget (EV − AC, ADR-1324). Projects with no planned duration
    // have no earned value; the server leaves them out of the total and counts them
    // (ADR-1447), so the card says what the total does not cover.
    const amount = entry.value === null ? null : Number(entry.value);
    const unscheduled = entry.projects_without_planned_duration ?? 0;
    const direction = amount !== null && amount < 0 ? 'over budget' : 'under budget';
    return {
      key,
      label,
      value: amount === null ? '—' : formatMoney(amount, entry.unit),
      sub:
        amount === null
          ? noValueReason(entry.reason)
          : unscheduled > 0
            ? `${direction} · ${notYetScheduled(unscheduled)}`
            : direction,
      variant: amount !== null && amount < 0 ? 'at-risk' : 'neutral',
      muted: false,
    };
  }

  if (key === 'budget_utilization') {
    const ratio = entry.value as number | null;
    return {
      key,
      label,
      value: ratio === null ? '—' : `${Math.round(ratio * 100)}%`,
      sub: ratio === null ? noValueReason(entry.reason) : 'of budget spent',
      variant: ratio !== null && ratio > 1 ? 'at-risk' : 'neutral',
      muted: false,
    };
  }

  if (key === 'open_risks') {
    const count = entry.value as number;
    return {
      key,
      label,
      value: String(count),
      sub: openRisksSub(entry),
      variant: (entry.unowned_count ?? 0) + (entry.overdue_count ?? 0) > 0 ? 'at-risk' : 'neutral',
      muted: false,
    };
  }

  // Counts / score: a number; > 0 leans at-risk for the task buckets.
  const num = entry.value as number | null;
  const isAttentionKpi = key === 'critical_tasks' || key === 'at_risk_tasks';
  return {
    key,
    label,
    value: num === null ? '—' : String(num),
    sub: num === null ? noValueReason(entry.reason) : undefined,
    variant: isAttentionKpi && (num ?? 0) > 0 ? 'at-risk' : 'neutral',
    muted: false,
  };
}

// ---------------------------------------------------------------------------
// KPI drill-through (issue #2155)
// ---------------------------------------------------------------------------

interface KpiDrillTarget {
  to: string;
  toLabel: string;
}

/**
 * Resolve the drill-through target for an actionable KPI card, or `undefined`
 * for a card that should stay a static read.
 *
 * The program overview mirrored ProjectOverviewPage's KpiCard visuals but not
 * its interactivity — a PM who sees "5 critical tasks" had no path to WHICH
 * project contributes them. This ports the drill-through onto the two task
 * buckets and the two health bands, landing on the annotated projects list.
 *
 * Only actionable cards get a target (rule 172 — a real-zero or benign card
 * stays static): the task counts drill only when > 0, and the health bands only
 * when they are at-risk or critical. `at_risk_tasks` maps 1:1 to the per-project
 * `at_risk_count` annotation (total_float ≤ 5), so it sorts the offending
 * projects first. `critical_tasks` (is_critical, float 0 or less) has no separate
 * per-project annotation, but critical tasks are a strict subset of at-risk
 * (float ≤ 0 ⊂ float ≤ 5), so a project carrying critical tasks always carries at
 * least as many at-risk ones — sorting by `at-risk` therefore surfaces the
 * contributing projects first without fabricating a critical-specific sort.
 * The health bands have no count to sort by, so they land on the plain list.
 */
export function kpiDrillTarget(
  key: string,
  entry: RollupKpiEntry,
  programId: string,
): KpiDrillTarget | undefined {
  if (!entry.available) return undefined;

  const projectsPath = `/programs/${programId}/projects`;

  if (key === 'at_risk_tasks') {
    return typeof entry.value === 'number' && entry.value > 0
      ? { to: `${projectsPath}?sort=at-risk`, toLabel: 'at-risk projects' }
      : undefined;
  }

  if (key === 'critical_tasks') {
    return typeof entry.value === 'number' && entry.value > 0
      ? { to: `${projectsPath}?sort=at-risk`, toLabel: 'contributing projects' }
      : undefined;
  }

  if (HEALTH_KPIS.has(key)) {
    const band = (entry.value as HealthBand) ?? 'unknown';
    return band === 'at_risk' || band === 'critical'
      ? { to: projectsPath, toLabel: 'the projects' }
      : undefined;
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Health hero
// ---------------------------------------------------------------------------

function HealthHero({ rollup }: { rollup: ProgramRollup }) {
  const band = rollup.program_health;
  const badgeClass = {
    on_track: 'border-semantic-on-track/40 text-semantic-on-track',
    at_risk: 'border-semantic-at-risk/40 text-semantic-at-risk',
    critical: 'border-semantic-critical/40 text-semantic-critical',
    not_computable: 'border-neutral-border text-neutral-text-secondary',
    unknown: 'border-neutral-border text-neutral-text-disabled',
  }[band];

  const projects = `${rollup.project_count} project${rollup.project_count === 1 ? '' : 's'}`;
  const subtitle = `${POLICY_LABEL[rollup.aggregation_policy]} across ${projects}`;
  const unknownReason =
    band === 'unknown' ? noValueReason(rollup.program_health_reason ?? undefined) : undefined;

  return (
    <div className="flex flex-col gap-1 pb-2 border-b border-neutral-border">
      <div className="flex items-center gap-3 flex-wrap">
        <span
          role="img"
          className={`bg-transparent border rounded-chip px-2 py-0.5 text-xs font-medium ${badgeClass}`}
          aria-label={`Program health: ${HEALTH_LABEL[band]}`}
        >
          {HEALTH_LABEL[band]}
        </span>
        <span className="text-xs text-neutral-text-secondary">{subtitle}</span>
      </div>
      {/* Rule 169 (#3477): readable prose uses `-secondary`, never `-disabled`. */}
      {unknownReason && <p className="text-xs text-neutral-text-secondary">{unknownReason}</p>}
      {!rollup.policy_available && (
        <p className="text-xs text-neutral-text-secondary">
          {rollup.policy_unavailable_reason === 'no_budget'
            ? 'Budget weighting needs a budget on every project — showing the average instead.'
            : 'Budget weighting is unavailable — showing the average instead.'}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Restricted cost
// ---------------------------------------------------------------------------

/** True when a cost KPI is on screen with a value, i.e. a figure priced at rates (#5592). */
export function hasRatePricedKpi(rollup: Pick<ProgramRollup, 'kpis'>): boolean {
  return ['cost_variance', 'budget_utilization'].some((key) => {
    const entry = rollup.kpis?.[key];
    return entry?.available === true && entry.value !== null;
  });
}

/** True when the server withheld a cost figure, or cost weighting, from this caller. */
export function isCostRestricted(
  rollup: Pick<ProgramRollup, 'kpis' | 'policy_unavailable_reason'>,
): boolean {
  return (
    rollup.policy_unavailable_reason === 'cost_restricted' ||
    Object.values(rollup.kpis ?? {}).some((k) => !k.available && k.reason === 'cost_restricted')
  );
}

/**
 * Why cost is restricted and who can grant access (ADR-1324 §4). The text is the
 * same for every restricted caller: it never says which role or project is missing,
 * and carries no figure. Only a Project Admin can change a project's members.
 */
export function CostAccessNote({ className }: { className: string }) {
  return (
    <p className={className} data-testid="program-cost-access">
      Program cost is shown only to a Program Manager or Program Admin who is also a Project Manager
      or Project Admin on every project in this program, because a rolled-up figure reveals how the
      project budgets compare. To get access, ask the Project Admin of each project to make you a
      Project Manager on it. If you are not yet a Program Manager, ask a Program Admin for that
      role.
    </p>
  );
}

// ---------------------------------------------------------------------------
// Computed facts (no-KPI state, #4506 / #4855)
// ---------------------------------------------------------------------------

/**
 * The facts the server computes for every program whatever its KPI config:
 * the lowest-health project and the next milestone, both over the projects the
 * caller is a member of. Laid out only; nothing is derived here (ADR-0599). A
 * `null` value is stated, not hidden (rule 119); an absent key (withheld from an
 * agent) drops its row.
 */
function ComputedFacts({ rollup }: { rollup: ProgramRollup }) {
  const linkClass = `text-brand-primary underline-offset-2 hover:underline
    focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
    focus-visible:outline-none rounded-control`;
  const critical = rollup.critical_project;
  const milestone = rollup.next_milestone;
  if (critical === undefined && milestone === undefined) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {critical !== undefined && (
        <>
          <dt className="text-neutral-text-secondary" title={rollup.definitions?.critical_project}>
            Lowest health
          </dt>
          <dd className="text-neutral-text-primary">
            {critical ? (
              <>
                <Link to={`/projects/${critical.id}/overview`} className={linkClass}>
                  {critical.name}
                </Link>
                <span className="text-neutral-text-secondary">
                  {' '}
                  · {HEALTH_LABEL[critical.health]}
                </span>
              </>
            ) : (
              <span className="text-neutral-text-secondary">
                No health band yet on your projects
              </span>
            )}
          </dd>
        </>
      )}
      {milestone !== undefined && (
        <>
          <dt className="text-neutral-text-secondary" title={rollup.definitions?.next_milestone}>
            Next milestone
          </dt>
          <dd className="text-neutral-text-primary">
            {milestone ? (
              <>
                {milestone.name}
                <span className="text-neutral-text-secondary">
                  {' '}
                  · {fmtUtcMedium(milestone.date)} ·{' '}
                </span>
                <Link to={`/projects/${milestone.project_id}`} className={linkClass}>
                  {milestone.project_name}
                </Link>
              </>
            ) : (
              <span className="text-neutral-text-secondary">None due on your projects</span>
            )}
          </dd>
        </>
      )}
    </dl>
  );
}

/**
 * How many cross-project links wait on a slipping task: the signal the Warn and Block slip
 * policies promise on this page. Absent at zero and when the policy is No action (`null`).
 */
function SlippingLinksLine({ rollup }: { rollup: ProgramRollup }) {
  const count = rollup.summary?.slipping_cross_project_link_count;
  if (!count) return null;
  return (
    <p
      className="text-sm text-neutral-text-primary"
      title={rollup.definitions?.slipping_cross_project_link_count}
    >
      {count} cross-project {count === 1 ? 'link waits' : 'links wait'} on a slipping task
    </p>
  );
}

// ---------------------------------------------------------------------------
// ProgramOverviewPage
// ---------------------------------------------------------------------------

/**
 * Landing page for a program (/programs/:programId). Renders the computed
 * rollup of the enabled KPIs (ADR-0088, #713): a program health hero plus a
 * KPI strip. A KPI that is hidden from the caller or lacks per-project data
 * (the cost KPIs), or has no value yet, appears with the server's reason rather
 * than hidden, so a PM sees why a toggled KPI is blank (rule 119, ADR-1314).
 */
export function ProgramOverviewPage() {
  const programId = useProgramId();
  const v2 = useFeatureFlag(SHELL_V2_FLAG);
  if (v2 && programId) return <ProgramOverview2 programId={programId} />;
  return <ProgramOverviewV1 programId={programId} />;
}

function ProgramOverviewV1({ programId }: { programId: string | undefined }) {
  const { data: rollup, isLoading, error, refetch } = useProgramRollup(programId);
  const { data: program } = useProgram(programId);

  const kpiEntries = rollup ? Object.entries(rollup.kpis) : [];
  // Only program admins can change the rollup config, so only they get the link.
  const canConfigure = (program?.my_role ?? 0) >= ROLE_ADMIN;
  // Non-owners cannot shift/remove a sample, so the banner names who can.
  const sampleNeedsOwner = !!program?.is_sample && program.my_role !== ROLE_OWNER;
  const { data: sampleMembers } = useProgramMembers(sampleNeedsOwner ? programId : undefined);
  const ownerNames = (sampleMembers ?? [])
    .filter((m) => m.role === ROLE_OWNER)
    .map((m) => m.user_detail.username);

  return (
    <div className="flex flex-col gap-6 p-6 overflow-y-auto h-full bg-app-canvas">
      {program?.is_sample && programId && (
        <SampleDataBanner
          programId={programId}
          canRemove={program.my_role === ROLE_OWNER}
          sampleDaysStale={program.sample_days_stale}
          ownerNames={ownerNames}
        />
      )}
      {/* Identity header (#963): the lg tile is the ONLY accent on this page —
          the KPI cards and health hero keep the semantic palette. The program
          name (not the decorative square) is the heading the screen reader announces. */}
      {program && (
        <header className="flex items-center gap-3">
          <ProgramIdentitySquare program={program} size="lg" showLabel className="h-10 w-10" />
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-2xl font-bold tracking-[-0.01em] text-neutral-text-primary">
              {program.name}
            </h1>
            {program.code && (
              <span className="tppm-mono shrink-0 rounded-chip bg-neutral-surface-sunken px-1.5 py-0.5 text-xs text-neutral-text-secondary">
                {program.code}
              </span>
            )}
            {/* Beside the identity, not in an action cluster: pinning is about
                *this* program rather than an operation on it, and the header has
                no hover row to reveal from — hence the always-visible preset. */}
            {isMemberProgram(program) && (
              <PinToggle
                kind="program"
                id={program.id}
                name={program.name}
                pinned={program.is_pinned}
                size="lg"
                reveal="always"
              />
            )}
          </div>
        </header>
      )}

      {error && (
        <QueryErrorState
          variant="inline"
          message="Couldn't load the program rollup."
          onRetry={() => void refetch()}
        />
      )}

      {!error && (isLoading || !rollup) ? <KpiSkeleton /> : null}

      {!error && rollup && (
        <>
          <HealthHero rollup={rollup} />
          <SlippingLinksLine rollup={rollup} />

          {rollup.project_count === 0 ? (
            <div
              className="flex flex-col items-start gap-2 px-4 py-6 rounded-card border border-neutral-border bg-neutral-surface-raised"
              role="status"
            >
              <p className="text-sm text-neutral-text-primary">No projects in this program yet.</p>
              <p className="text-xs text-neutral-text-secondary">
                Add projects to the program to see a rolled-up health summary.
              </p>
              <Link
                to={`/programs/${programId}/projects`}
                className="text-xs text-brand-primary underline-offset-2 hover:underline
                  focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                  focus-visible:outline-none rounded-control"
              >
                Manage projects
              </Link>
            </div>
          ) : kpiEntries.length === 0 ? (
            <div
              className="flex flex-col items-start gap-2 px-4 py-6 rounded-card border border-neutral-border bg-neutral-surface-raised"
              role="status"
            >
              <ComputedFacts rollup={rollup} />
              <p className="text-xs text-neutral-text-secondary">
                No KPIs are enabled for this rollup.
              </p>
              {canConfigure && (
                <Link
                  to={`/programs/${programId}/settings/rollup`}
                  className="text-xs text-brand-primary underline-offset-2 hover:underline
                  focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                  focus-visible:outline-none rounded-control"
                >
                  Configure rollup
                </Link>
              )}
            </div>
          ) : (
            <section aria-label="Program KPIs">
              <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6 gap-4">
                {kpiEntries.map(([key, entry]) => {
                  const k = renderKpi(key, entry);
                  const drill = programId ? kpiDrillTarget(key, entry, programId) : undefined;
                  return (
                    <KpiCard
                      key={k.key}
                      label={k.label}
                      value={k.value}
                      sub={k.sub}
                      variant={k.variant}
                      muted={k.muted}
                      to={drill?.to}
                      toLabel={drill?.toLabel}
                    />
                  );
                })}
              </div>
            </section>
          )}

          {rollup.project_count > 0 && hasRatePricedKpi(rollup) && (
            <RatesNote className="text-xs text-neutral-text-secondary" />
          )}

          {rollup.project_count > 0 && isCostRestricted(rollup) && (
            <CostAccessNote className="text-xs text-neutral-text-secondary max-w-prose" />
          )}

          {rollup.project_count > 0 && kpiEntries.length > 0 && (
            <div className="flex flex-col gap-1 border-t border-neutral-border pt-3">
              <Link
                to={`/programs/${programId}/settings/rollup`}
                className="self-start text-xs text-brand-primary underline-offset-2 hover:underline
                  focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                  focus-visible:outline-none rounded-control"
              >
                Configure rollup
              </Link>
            </div>
          )}
        </>
      )}
    </div>
  );
}
