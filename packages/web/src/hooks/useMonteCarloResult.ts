import { useQuery } from '@tanstack/react-query';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { fallbackPollInterval, useWsConnectionStore } from '@/stores/wsConnectionStore';
import type {
  AddedTimeFacts,
  CommitmentDeltaReason,
  CommitmentSource,
  ForecastReason,
  MetricDefinitions,
  ForecastStaleness,
  MonteCarloResult,
} from '@/types';
import { mapForecastDiagnostic, type ForecastDiagnosticWire } from '@/lib/forecastFlatMessage';
import {
  mapRiskDrivers,
  type McCriticalityWire,
  type McSensitivityWire,
} from '@/lib/monteCarloDrivers';

export interface UseMonteCarloResultReturn {
  data: MonteCarloResult | undefined;
  isLoading: boolean;
  error: Error | null;
  /**
   * Re-run just this query — wired to the forecast bar's load-error retry.
   * Optional so happy-path mocks/consumers that never retry aren't forced to
   * thread it; the production hook always provides it.
   */
  refetch?: () => void;
}

// Wire shape returned by GET /projects/{pk}/monte-carlo/latest/. Distinct from
// the frontend type — keys use snake_case and `histogram_buckets` carries the
// pre-bucketed distribution under a `date` key per bucket.
interface MonteCarloLatestResponse {
  project_id: string;
  /** Canonical count (#4663); absent only on a pre-#4663 payload. */
  n_simulations?: number;
  /** Deprecated alias of `n_simulations`. */
  runs: number;
  p50: string;
  p80: string;
  p95: string;
  histogram_buckets: { date: string; count: number }[];
  // Runs clamped at the velocity sprint horizon (#2469); absent on the from-history fallback.
  velocity_saturated_runs?: number;
  // Captured at cache-write time on the backend (#335). Optional for
  // resilience against older cached payloads written before the field existed.
  last_run_at?: string;
  // Server-computed CPM finish + per-percentile risk deltas + cumulative
  // S-curve (issue 987). The server owns these derivations so the UI renders them
  // instead of recomputing in the browser. Optional for resilience against
  // older cached payloads written before the fields existed. On the `/latest/`
  // from-history path (cache TTL expired) `confidence_curve` and
  // `histogram_buckets` are empty — only the percentiles, `cpm_finish`, and
  // `delta_vs_cpm` survive.
  cpm_finish?: string | null;
  delta_vs_cpm?: {
    p50: number | null;
    p80: number | null;
    p95: number | null;
  } | null;
  confidence_curve?: { date: string; pct: number }[];
  // Duration-sensitivity tornado (ADR-0140). Optional for resilience against
  // older cached payloads; empty on the from-history path (not persisted).
  sensitivity?: McSensitivityWire[];
  criticality?: McCriticalityWire[];
  // Why the forecast is flat (issue 1340). Optional: absent on legacy cached payloads
  // and on the from-history fallback (the persisted run does not store it).
  forecast_diagnostic?: ForecastDiagnosticWire;
  // "Added time" — the server-owned gap between the CPM finish and the P80 commit,
  // with the state discriminant that says what a `0` means (ADR-0698, #2531). Derived
  // per response rather than cached, so it is present on all three `/latest/` branches
  // and on the live run. Optional: absent on a payload written before #2531.
  risk_premium_state?: 'not_run' | 'unmeasurable' | 'stale' | 'zero' | 'premium' | 'negative';
  risk_premium_days?: number | null;
  risk_premium_ratio?: number | null;
  risk_premium_band?: string | null;
  risk_premium_as_of?: string | null;
  risk_premium_reason?: ForecastReason | null;
  risk_premium_cpm_finish?: string | null;
  risk_premium_p80?: string | null;
  // Whether this run still describes the current plan (#3140). The server states it on
  // every branch and never sends null, so `undefined` here means only one thing: a
  // payload from before this shipped. Optional for that reason alone — it is NOT a
  // signal the client is allowed to interpret as "fine".
  forecast_staleness?: 'current' | 'project_changed' | 'aged' | 'unknown' | 'engine_superseded';
  plan_version?: number | null;
  plan_version_current?: number | null;
  // Commitment + delta + definitions (ADR-1314, #4760). Derived per response on the
  // server; optional only for payloads from before they shipped.
  commitment_date?: string | null;
  commitment_source?: CommitmentSource;
  p80_delta_vs_commitment_days?: number | null;
  p80_delta_vs_commitment_reason?: CommitmentDeltaReason | null;
  definitions?: MetricDefinitions;
}

/**
 * Map the wire discriminant, defaulting an absent key to `'unknown'` — never `'current'`.
 *
 * The direction of this default is the whole fix (#3140). The bar gates the *Rerun
 * action* on this value, so a default of `'current'` would hide the recompute button
 * exactly when the client is least able to justify hiding it, which is the session-counter
 * defect wearing different clothes. `'unknown'` keeps the action reachable and, because
 * the bar renders it without a staleness claim, costs nothing but a button.
 */
function mapStaleness(wire: MonteCarloLatestResponse['forecast_staleness']): ForecastStaleness {
  switch (wire) {
    case 'current':
      return 'current';
    case 'project_changed':
      return 'projectChanged';
    case 'aged':
      return 'aged';
    // A run from a since-corrected engine (#5064). Rendered as `unknown` — the Rerun action
    // stays reachable and the bar makes no plan-drift claim, which would be the wrong one.
    case 'engine_superseded':
    default:
      return 'unknown';
  }
}

/**
 * Lift the eight flat `risk_premium_*` keys off the wire into one object.
 *
 * Kept snake_case and un-mapped on purpose: this is the same slice `GET /overview/`
 * emits, so it feeds `addedTimePresentation` — the *single* derivation — unchanged,
 * and the Overview card and the forecast surfaces cannot drift apart through a
 * mapping layer. Returns `undefined` when the payload carries no state, which
 * `addedTimePresentation` reads as "not run" rather than guessing.
 */
function pickRiskPremium(api: MonteCarloLatestResponse): AddedTimeFacts | undefined {
  if (api.risk_premium_state === undefined) return undefined;
  return {
    risk_premium_state: api.risk_premium_state,
    risk_premium_days: api.risk_premium_days ?? null,
    risk_premium_ratio: api.risk_premium_ratio ?? null,
    risk_premium_band: api.risk_premium_band ?? null,
    risk_premium_as_of: api.risk_premium_as_of ?? null,
    risk_premium_reason: api.risk_premium_reason ?? null,
    risk_premium_cpm_finish: api.risk_premium_cpm_finish ?? null,
    risk_premium_p80: api.risk_premium_p80 ?? null,
  };
}

// issue 1231: the `/latest/` from-history fallback now returns the persisted
// `histogram_buckets`/`confidence_curve`/`sensitivity` (populated, not empty)
// when the run stored a distribution, so the histogram + tornado survive cache
// expiry. No client change is needed — `mapResponse` already maps populated
// arrays the same as the live-cache path (it dedupes/sorts buckets and maps
// sensitivity), so a from-history result yields a real chart instead of the
// empty-state prose. Legacy runs (no persisted distribution) still return empty
// arrays and fall through to the prompt.
function mapResponse(api: MonteCarloLatestResponse): MonteCarloResult {
  // Dedupe and sort histogram buckets by date. The API occasionally returns
  // multiple bucket entries for the same date (a run stored before 0.5, whose short
  // spreads shared labels), and the order is
  // not guaranteed to be ascending. Without this normalization the
  // MonteCarloDetailPanel "Confidence by date" rows show repeated dates and
  // out-of-sequence rows, and React warns about duplicate child keys.
  const merged = new Map<string, number>();
  for (const b of api.histogram_buckets) {
    merged.set(b.date, (merged.get(b.date) ?? 0) + b.count);
  }
  const buckets = Array.from(merged.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([weekStart, count]) => ({ weekStart, count }));
  // Server-owned risk derivations (issue 987). Default defensively so a legacy cached
  // payload that predates these fields still maps to a well-formed result rather
  // than `undefined` deltas: cpmFinish → null, deltas → null, curve → []. An
  // empty curve is also the legitimate from-history state past the cache TTL.
  const deltaVsCpm = {
    p50: api.delta_vs_cpm?.p50 ?? null,
    p80: api.delta_vs_cpm?.p80 ?? null,
    p95: api.delta_vs_cpm?.p95 ?? null,
  };
  return {
    projectId: api.project_id,
    nSimulations: api.n_simulations ?? api.runs,
    runs: api.runs,
    p50: api.p50,
    p80: api.p80,
    p95: api.p95,
    velocitySaturatedRuns: api.velocity_saturated_runs,
    buckets,
    lastRunAt: api.last_run_at,
    cpmFinish: api.cpm_finish ?? null,
    deltaVsCpm,
    confidenceCurve: api.confidence_curve ?? [],
    ...mapRiskDrivers(api),
    forecastDiagnostic: mapForecastDiagnostic(api.forecast_diagnostic),
    riskPremium: pickRiskPremium(api),
    forecastStaleness: mapStaleness(api.forecast_staleness),
    planVersion: api.plan_version ?? null,
    planVersionCurrent: api.plan_version_current ?? null,
    commitmentDate: api.commitment_date ?? null,
    commitmentSource: api.commitment_source,
    p80DeltaVsCommitmentDays: api.p80_delta_vs_commitment_days ?? null,
    p80DeltaVsCommitmentReason: api.p80_delta_vs_commitment_reason ?? null,
    definitions: api.definitions,
  };
}

/**
 * Fetch the latest Monte Carlo simulation result for a project.
 *
 * Calls `GET /projects/{pk}/monte-carlo/latest/`, which returns the cached
 * result of the most recent simulation (24h TTL). A 404 means no simulation
 * has been run since the cache last expired — we surface this as an empty
 * (`data: undefined`) state rather than an error, so callers can render a
 * "not run yet" placeholder without an error toast.
 */
export function useMonteCarloResult(projectId?: string): UseMonteCarloResultReturn {
  // Fallback polling for the staleness verdict (#3140), gated exactly the way
  // `useScheduleTasks` gates its own: while the socket is `live`,
  // `useProjectWebSocket` invalidates `monte-carlo-latest` on every task and
  // dependency event, so the poll only backs off to a 120 s safety net (a live
  // socket can still lose a frame, #2848). While it is down, nothing
  // else tells this query the plan moved — and since the forecast bar gates its
  // Rerun *action* on the verdict, a dead socket would otherwise leave the user
  // without the recompute affordance until they navigated or reloaded. That is the
  // defect #3140 exists to remove, so it must not survive as a transport-dependent
  // special case. A caller the socket refuses (`refused`, #4375) polls on the
  // relaxed read-only interval instead of 30 s.
  const wsState = useWsConnectionStore((s) => s.state);
  const fallbackInterval = fallbackPollInterval(wsState);

  const query = useQuery({
    queryKey: ['monte-carlo-latest', projectId],
    queryFn: async () => {
      try {
        const res = await apiClient.get<MonteCarloLatestResponse>(
          `/projects/${projectId}/monte-carlo/latest/`,
        );
        return mapResponse(res.data);
      } catch (err) {
        if (axios.isAxiosError(err) && err.response?.status === 404) {
          // No simulation run yet — empty state, not an error. Return `null`
          // (React Query v5 disallows `undefined` from queryFn) and map to
          // `undefined` in the public hook return.
          return null;
        }
        throw err;
      }
    },
    enabled: !!projectId,
    refetchInterval: fallbackInterval,
  });

  return {
    data: query.data ?? undefined,
    isLoading: query.isLoading,
    error: query.error,
    refetch: () => void query.refetch(),
  };
}
