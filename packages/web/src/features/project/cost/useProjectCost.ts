import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { MetricDefinitions } from '@/types';

/** `{available, value | reason}` for one cost figure (ADR-1324 §3). */
export interface CostFigure {
  available: boolean;
  value?: string | null;
  reason?: string;
}

/** A cost percentile from the latest costed Monte Carlo run. */
export interface McCostFigure {
  available: boolean;
  value?: string;
  reason?: string;
  as_of: string | null;
  n_simulations: number | null;
  /** The run no longer matches today's cost, or a newer run recorded none. */
  stale: boolean;
}

export interface CostByRole {
  /** Empty for people with no role set. */
  job_role: string;
  people_count: number;
  hours: string;
  unpriced_hours: string;
  cost: string;
}

/**
 * The slice of `GET /projects/:id/cost/` the web reads. Every amount and hour count is a
 * decimal string the server computed; a surface formats it and never adds two of them.
 */
export interface ProjectCost {
  currency: string;
  as_of: string;
  budget: string | null;
  /** Labor only. */
  actual: string;
  /** Labor plus expenses to date. */
  actual_cost: string;
  expenses_to_date: string;
  cost_computable: boolean;
  missing_rate_count: number;
  cost_people_count: number;
  logged_hours: string;
  priced_hours: string;
  cost_variance: CostFigure;
  p50_cost: McCostFigure;
  p80_cost: McCostFigure;
  /** Positive means past budget. */
  p80_cost_vs_budget: CostFigure;
  by_role: CostByRole[];
  definitions: MetricDefinitions;
}

/**
 * One project's cost facts. Pass `null` for anyone below project Admin: the endpoint
 * refuses them, and asking would put a 403 on every page load for most of a team.
 */
export function useProjectCost(projectId: string | null) {
  return useQuery<ProjectCost>({
    queryKey: ['project-cost', projectId],
    enabled: projectId !== null,
    queryFn: async () => (await apiClient.get<ProjectCost>(`/projects/${projectId}/cost/`)).data,
  });
}
