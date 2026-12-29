import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { knownHealthBand, type HealthBand } from '@/lib/healthBand';
import type { HealthBandSource, HealthDerivation } from '@/types';

/**
 * Derived health band for a project in the "my projects" summary (ADR-0401).
 *
 * Re-exported from the one health vocabulary (`lib/healthBand`) rather than
 * redeclared, so a surface that widens the band set cannot leave this hook
 * describing a narrower one.
 */
export type { HealthBand };

/** One active sprint, as the server states it. No velocity, points or completion. */
export interface RunningSprint {
  id: string;
  name: string;
  /** Empty when the team has set none. */
  goal: string;
  finishDate: string;
  /** Days on the project's own clock, 0 on the last day; null once that day has passed. */
  daysLeft: number | null;
  /** Past its finish date and nobody has closed it. */
  endedNotClosed: boolean;
  /** Accepted additions only; `pendingAdditions` are not in the sprint yet. */
  addedAfterStart: number;
  pendingAdditions: number;
}

export interface ProjectSprintState {
  /** What this project calls a sprint, resolved by the server. */
  iterationLabel: string;
  /** Empty when none is running. Normally one; the server lists every active one. */
  activeSprints: RunningSprint[];
}

export interface ProjectHealthRow {
  id: string;
  name: string;
  healthBand: HealthBand;
  /**
   * Which of the server's two branches produced `healthBand` (#3525). Needed
   * wherever the band is shown BESIDE the counts: a reported band is not
   * explained by them, so a drill-through built from the counts alone reads
   * "0 critical tasks" under a red dot.
   */
  healthBandSource: HealthBandSource;
  /** What the engine band stands on (ADR-1464). */
  derivation?: HealthDerivation;
  /** When the report was filed or last confirmed; null when undated or absent. */
  healthReportedAt?: string | null;
  /** Whether the caller may file or confirm this project's report. */
  canReportHealth?: boolean;
  atRiskCount: number;
  criticalCount: number;
  /**
   * Set only when the read asked for it. `null` is a project that runs no sprints;
   * `undefined` is "not asked for", which must never be shown as "none running".
   */
  sprintState?: ProjectSprintState | null;
}

export interface UseProjectsHealthSummaryResult {
  data: ProjectHealthRow[] | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

interface ApiRow {
  id: string;
  name: string;
  health_band: string;
  derivation?: HealthDerivation;
  health_reported_at?: string | null;
  can_report_health?: boolean;
  health_band_source: HealthBandSource;
  at_risk_count: number;
  critical_count: number;
  sprint_state?: {
    iteration_label: string;
    active_sprints: {
      id: string;
      name: string;
      goal: string;
      finish_date: string;
      days_left: number | null;
      ended_not_closed: boolean;
      added_after_start: number;
      pending_additions: number;
    }[];
  } | null;
}

function toSprintState(raw: ApiRow['sprint_state']): ProjectSprintState | null | undefined {
  if (!raw) return raw;
  return {
    iterationLabel: raw.iteration_label,
    activeSprints: raw.active_sprints.map((s) => ({
      id: s.id,
      name: s.name,
      goal: s.goal,
      finishDate: s.finish_date,
      daysLeft: s.days_left,
      endedNotClosed: s.ended_not_closed,
      addedAfterStart: s.added_after_start,
      pendingAdditions: s.pending_additions,
    })),
  };
}

/**
 * GET /api/v1/projects/health-summary/ — a compact "my projects" health triage
 * for the My Work page (ADR-0401/#1941).
 *
 * One row per project the caller is a member of (archived excluded), each with a
 * derived health band plus the same at-risk / critical task counts the
 * single-project status-summary uses. Scoped server-side to the caller's own
 * projects — never a cross-program or portfolio rollup.
 *
 * `sprintState` also asks for each project's running sprint (the delivery home). It is
 * a separate cache entry under the same key prefix, so everything that invalidates
 * health still reaches it and the pages that show no sprint do not pay for it. Sprint
 * and scope writes invalidate neither, so that entry is re-read on every mount: coming
 * back from the Board must not show the sprint as it was before the visit.
 */
export function useProjectsHealthSummary({
  sprintState = false,
}: { sprintState?: boolean } = {}): UseProjectsHealthSummaryResult {
  const query = useQuery({
    queryKey: sprintState ? ['projectsHealthSummary', 'sprintState'] : ['projectsHealthSummary'],
    queryFn: async () => {
      const res = await (sprintState
        ? apiClient.get<ApiRow[]>('/projects/health-summary/', {
            params: { include_sprint_state: true },
          })
        : apiClient.get<ApiRow[]>('/projects/health-summary/'));
      // The endpoint returns a bare array; guard the shape so a paginated
      // ``{count,results}`` (e.g. an E2E catch-all route) degrades to "no projects"
      // rather than throwing and flashing a false error card on My Work.
      const rows = Array.isArray(res.data) ? res.data : [];
      return rows.map(
        (r): ProjectHealthRow => ({
          id: r.id,
          name: r.name,
          healthBand: knownHealthBand(r.health_band),
          derivation: r.derivation,
          healthReportedAt: r.health_reported_at,
          canReportHealth: r.can_report_health,
          healthBandSource: r.health_band_source,
          atRiskCount: r.at_risk_count,
          criticalCount: r.critical_count,
          sprintState: toSprintState(r.sprint_state),
        }),
      );
    },
    staleTime: 60_000,
    refetchOnMount: sprintState ? 'always' : true,
    refetchOnWindowFocus: false,
  });

  return {
    data: query.data,
    isLoading: query.isLoading,
    // Suppress transient errors during the 401→token-refresh→retry cycle, matching
    // useProjects: the interceptor retries transparently while isFetching is true.
    error: query.isError && !query.isFetching ? query.error : null,
    refetch: () => void query.refetch(),
  };
}
