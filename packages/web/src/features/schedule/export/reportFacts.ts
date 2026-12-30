/**
 * The server facts only Layout B prints (issue 1439): schedule performance, open
 * risks, project start and the Monte Carlo sensitivity leader. Every one is read
 * from an endpoint the exporter can already call — nothing is computed here.
 *
 * Each read fails on its own to `null`, which prints as an em-dash. A failed read
 * must never print as "0 open risks".
 */
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';
import { HIGH_SEVERITY_THRESHOLD } from '@/features/risk/riskFilters';
import type { Risk } from '@/api/types';
import type { MonteCarloResult, Task } from '@/types';

export interface ReportFacts {
  /** Server SPI, or null when not served. */
  spi: number | null;
  /** Server P80 slip vs CPM in days, or null. */
  slipDays: number | null;
  p50: string | null;
  p80: string | null;
  /** The project's own start date, or null. */
  projectStart: string | null;
  /** Server `high_risk_count` (open critical/high risks); null when not read. */
  openRiskCount: number | null;
  /** Server overview task counts; null when not read. */
  criticalTaskCount: number | null;
  totalTasks: number | null;
  completeTasks: number | null;
  /** Task ids linked to those risks (the `RISK` chip); null when not read. */
  riskTaskIds: string[] | null;
  /** The server sensitivity ranking's first task, or null. */
  topDriverName: string | null;
}

/** The `/overview/` figures Layout B prints as served. */
interface OverviewFigures {
  spi?: number | null;
  high_risk_count?: number;
  critical_task_count?: number;
  total_tasks?: number;
  complete_tasks?: number;
}

export function toReportFacts(input: {
  overview: OverviewFigures | null;
  project: { start_date?: string | null } | null;
  risks: readonly Pick<Risk, 'status' | 'severity' | 'tasks'>[] | null;
  forecast: MonteCarloResult | null;
  tasks: readonly Task[];
}): ReportFacts {
  const { overview, project, risks, forecast, tasks } = input;
  const high = risks?.filter(
    (r) =>
      (r.status === 'OPEN' || r.status === 'MITIGATING') && r.severity >= HIGH_SEVERITY_THRESHOLD,
  );
  const top = forecast?.sensitivity?.[0];
  return {
    spi: overview?.spi ?? null,
    slipDays: forecast?.deltaVsCpm?.p80 ?? null,
    p50: forecast?.p50 ?? null,
    p80: forecast?.p80 ?? null,
    projectStart: project?.start_date ?? null,
    openRiskCount: overview?.high_risk_count ?? null,
    criticalTaskCount: overview?.critical_task_count ?? null,
    totalTasks: overview?.total_tasks ?? null,
    completeTasks: overview?.complete_tasks ?? null,
    riskTaskIds: high ? high.flatMap((r) => r.tasks) : null,
    topDriverName: top ? (tasks.find((t) => t.id === top.taskId)?.name ?? null) : null,
  };
}

export async function loadReportFacts(
  projectId: string,
  forecast: MonteCarloResult | null,
  tasks: readonly Task[],
): Promise<ReportFacts> {
  const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
  const [overview, project, risks] = await Promise.all([
    orNull(apiClient.get<OverviewFigures>(`/projects/${projectId}/overview/`).then((r) => r.data)),
    orNull(
      apiClient.get<{ start_date?: string | null }>(`/projects/${projectId}/`).then((r) => r.data),
    ),
    orNull(fetchAllPages<Risk>(`/projects/${projectId}/risks/`)),
  ]);
  return toReportFacts({ overview, project, risks, forecast, tasks });
}
