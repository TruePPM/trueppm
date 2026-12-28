/**
 * The "Steering snapshot" export preset (ADR-1485 child 11, #2417).
 *
 * Everything here is saved server data: the variance read (dates, working-day
 * deltas and each row's `cause` sentence), the delivery forecast, and the last
 * simulation. The client selects and orders rows and labels the server's values.
 * It never writes a sentence about why a date moved (web-rule 446).
 */
import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api';
import { toApiRelativePath } from '@/api/pagination';
import type { PaginatedResponse } from '@/api/types';
import type {
  ApiBaseline,
  ApiBaselineVariance,
  ApiBaselineVarianceRow,
} from '@/hooks/useBaselines';
import { getPendingWriteCount } from '@/hooks/useSyncStatus';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import { isQueued, useOutboxStore } from '@/lib/pwa/outbox';
import type { MonteCarloResult, Task } from '@/types';

/** Slips named on page 1; the rest go to the appendix. */
const STEERING_TOP_SLIPS = 5;
/** Slips per appendix page. A row can wrap to three lines, so this stays low. */
export const STEERING_APPENDIX_ROWS = 10;
/** Upper bound on variance pages (50 rows each); each one costs a server CPM pass. */
const MAX_VARIANCE_PAGES = 20;

interface SteeringVelocityForecast {
  p50: string | null;
  p80: string | null;
  p95: string | null;
  /** The server's flag that P80/P95 are lower bounds, not estimates (#2469). */
  horizonSaturated: boolean;
}

export interface SteeringSnapshot {
  headlineKind: 'cpm_monte_carlo' | 'team_velocity';
  velocity: SteeringVelocityForecast | null;
  /** Null when the project has no active baseline. */
  variance: ApiBaselineVariance | null;
  /** Every row that finishes later, in the server's largest-slip-first order. */
  slipped: ApiBaselineVarianceRow[];
  /** True when the page cap stopped the read before the last slipped row. */
  truncated: boolean;
  unsavedCount: number;
}

export interface SteeringSlip {
  id: string;
  name: string;
  days: number;
  critical: boolean;
  cause: string | null;
}

/** What the print surface draws. A null section is omitted, never printed empty. */
export interface SteeringModel {
  forecastSentence: string | null;
  baselineName: string | null;
  deltaSentence: string | null;
  percentiles: string | null;
  top: SteeringSlip[];
  appendix: SteeringSlip[];
  truncated: boolean;
  causesUnavailable: boolean;
  unsavedCount: number;
}

function countUnsavedChanges(queryClient: QueryClient): number {
  return (
    getPendingWriteCount(queryClient) + useOutboxStore.getState().entries.filter(isQueued).length
  );
}

async function readVariance(
  projectId: string,
  baselineId: string,
): Promise<Pick<SteeringSnapshot, 'variance' | 'slipped' | 'truncated'>> {
  let path: string | null = `/projects/${projectId}/baselines/${baselineId}/variance/`;
  let variance: ApiBaselineVariance | null = null;
  const slipped: ApiBaselineVarianceRow[] = [];
  let causesUnavailable = false;
  for (let page = 0; path && page < MAX_VARIANCE_PAGES; page += 1) {
    const res: { data: ApiBaselineVariance } = await apiClient.get<ApiBaselineVariance>(path);
    variance ??= res.data;
    causesUnavailable ||= res.data.causes_unavailable === true;
    const rows = res.data.results ?? [];
    slipped.push(...rows.filter((r) => (r.finish_delta_working_days ?? 0) > 0));
    // Rows arrive largest finish slip first, so the first non-slip ends the slips.
    const done = rows.some((r) => (r.finish_delta_working_days ?? 0) <= 0);
    path = !done && res.data.next ? toApiRelativePath(res.data.next) : null;
  }
  return {
    variance: variance && { ...variance, causes_unavailable: causesUnavailable },
    slipped,
    truncated: path !== null,
  };
}

/**
 * The baselines list is paged, oldest first, so the active one is often not on
 * page 1. Stopping there would silently drop the whole variance section.
 */
async function findActiveBaseline(projectId: string): Promise<ApiBaseline | undefined> {
  let path: string | null = `/projects/${projectId}/baselines/`;
  while (path) {
    const res: { data: PaginatedResponse<ApiBaseline> } =
      await apiClient.get<PaginatedResponse<ApiBaseline>>(path);
    const active = res.data.results.find((b) => b.is_active);
    if (active) return active;
    path = res.data.next ? toApiRelativePath(res.data.next) : null;
  }
  return undefined;
}

/**
 * Read everything the preset prints. Rejects on any failed read, so the export
 * fails visibly instead of omitting a section the project does have.
 */
export async function loadSteeringSnapshot(
  queryClient: QueryClient,
  projectId: string,
): Promise<SteeringSnapshot> {
  const unsavedCount = countUnsavedChanges(queryClient);
  // Replace any optimistic edits in the chart's cache with what the server holds.
  // The last simulation is re-read too: a failed or pending read would otherwise
  // look like "never run" and drop the forecast sentence without a word.
  await Promise.all(
    ['tasks', 'dependencies', 'monte-carlo-latest'].map((key) =>
      queryClient.refetchQueries({ queryKey: [key, projectId] }, { throwOnError: true }),
    ),
  );
  const [active, forecast] = await Promise.all([
    findActiveBaseline(projectId),
    apiClient.get<{ headline_forecast_kind?: SteeringSnapshot['headlineKind'] }>(
      `/projects/${projectId}/forecast/`,
    ),
  ]);
  const headlineKind = forecast.data.headline_forecast_kind ?? 'cpm_monte_carlo';
  let velocity: SteeringVelocityForecast | null = null;
  if (headlineKind === 'team_velocity') {
    const res = await apiClient.get<{
      p50_date?: string | null;
      p80_date?: string | null;
      p95_date?: string | null;
      horizon_saturated?: boolean | null;
    }>(`/projects/${projectId}/sprint-forecast/`);
    velocity = {
      p50: res.data.p50_date ?? null,
      p80: res.data.p80_date ?? null,
      p95: res.data.p95_date ?? null,
      horizonSaturated: res.data.horizon_saturated === true,
    };
  }
  const drift = active
    ? await readVariance(projectId, active.id)
    : { variance: null, slipped: [], truncated: false };
  // Query observers are notified on a later tick; let the chart re-render first.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { headlineKind, velocity, unsavedCount, ...drift };
}

function workingDays(n: number): string {
  return `${n} working ${n === 1 ? 'day' : 'days'}`;
}

function deltaSentence(variance: ApiBaselineVariance): string | null {
  const { current_finish, baseline_finish, delta_working_days } = variance.summary.project_finish;
  if (delta_working_days === null || !current_finish) return null;
  const now = fmtUtcMedium(current_finish);
  const against = `baseline “${variance.baseline_name}”`;
  if (delta_working_days === 0) return `Scheduled finish ${now}, the same as ${against}.`;
  const direction = delta_working_days > 0 ? 'later' : 'earlier';
  return `Scheduled finish ${now}, ${workingDays(Math.abs(delta_working_days))} ${direction} than ${against} (${fmtUtcMedium(baseline_finish)}).`;
}

/** The server's staleness verdict (#3140) in words for the printed page. */
const PRINT_STALENESS: Partial<Record<MonteCarloResult['forecastStaleness'], string>> = {
  aged: 'this forecast is more than a week old',
  projectChanged: 'run before the latest schedule changes',
};

/** Choose and order what the preset prints from the server's reads. */
export function buildSteeringModel(
  snapshot: SteeringSnapshot,
  tasks: readonly Task[],
  forecast: MonteCarloResult | null,
): SteeringModel {
  const team = snapshot.headlineKind === 'team_velocity';
  const dates = team
    ? snapshot.velocity
    : forecast && { p50: forecast.p50, p80: forecast.p80, p95: forecast.p95 };
  const kind = team ? 'Team velocity forecast' : 'Schedule forecast';
  // Saturated runs make P80 and P95 lower bounds, whichever forecast is headlined.
  const saturated = team
    ? snapshot.velocity?.horizonSaturated === true
    : (forecast?.velocitySaturatedRuns ?? 0) > 0;
  const orLater = saturated ? ' or later' : '';
  // Print wording: the sheet is read by a client, who cannot act on an app instruction.
  const caveat = !team && forecast ? PRINT_STALENESS[forecast.forecastStaleness] : undefined;
  const forecastSentence = dates?.p80
    ? `${kind} · 80% likely to finish by ${fmtUtcMedium(dates.p80)}${orLater}${
        caveat ? ` (${caveat})` : ''
      }`
    : null;
  const percentiles =
    dates?.p50 && dates.p80 && dates.p95
      ? `P50 ${fmtUtcMedium(dates.p50)} · P80 ${fmtUtcMedium(dates.p80)}${orLater} · P95 ${fmtUtcMedium(dates.p95)}${orLater}`
      : null;

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const slips: SteeringSlip[] = snapshot.slipped
    // A summary task repeats its children's slip; the server's rollup drops it too.
    .filter((row) => byId.get(row.task_id)?.isSummary !== true)
    .map((row) => ({
      id: row.task_id,
      name: row.task_name,
      days: row.finish_delta_working_days as number,
      critical: byId.get(row.task_id)?.isCritical === true,
      cause: row.cause,
    }))
    // Stable: within each group the server's largest-first order is kept.
    .sort((a, b) => Number(b.critical) - Number(a.critical));

  // A baseline captured before the first calculation has no real dates to compare.
  const variance = snapshot.variance?.has_cpm_dates ? snapshot.variance : null;
  return {
    forecastSentence,
    percentiles,
    baselineName: snapshot.variance?.baseline_name ?? null,
    deltaSentence: variance ? deltaSentence(variance) : null,
    top: variance ? slips.slice(0, STEERING_TOP_SLIPS) : [],
    appendix: variance ? slips.slice(STEERING_TOP_SLIPS) : [],
    truncated: variance !== null && snapshot.truncated,
    causesUnavailable: variance !== null && snapshot.variance?.causes_unavailable === true,
    unsavedCount: snapshot.unsavedCount,
  };
}
