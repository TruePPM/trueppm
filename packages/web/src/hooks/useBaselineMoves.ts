import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api';
import { toApiRelativePath } from '@/api/pagination';
import type { ApiBaselineVariance } from './useBaselines';

/** The smallest move worth a mark, in working days. */
export type BaselineMoveThreshold = 1 | 3 | 5;
export const BASELINE_MOVE_THRESHOLDS: readonly BaselineMoveThreshold[] = [1, 3, 5];

/** Signed working days a task moved from the baseline; positive is later. */
export interface BaselineMove {
  start: number | null;
  finish: number | null;
}

/**
 * Pages read before stopping. Each page costs the server a CPM pass, and the rows come
 * largest finish slip first, so what is left out is the smallest moves.
 */
export const MAX_MOVE_PAGES = 20;

interface MovesPayload {
  moves: ReadonlyMap<string, BaselineMove>;
  truncated: boolean;
}

async function fetchMoves(
  projectId: string,
  baselineId: string,
  minDays: number,
): Promise<MovesPayload> {
  const moves = new Map<string, BaselineMove>();
  let path: string | null =
    `/projects/${projectId}/baselines/${baselineId}/variance/?min_days=${minDays}`;
  for (let page = 0; path && page < MAX_MOVE_PAGES; page += 1) {
    const res: { data: ApiBaselineVariance } = await apiClient.get<ApiBaselineVariance>(path);
    for (const r of res.data.results ?? []) {
      moves.set(r.task_id, {
        start: r.start_delta_working_days ?? null,
        finish: r.finish_delta_working_days,
      });
    }
    path = res.data.next ? toApiRelativePath(res.data.next) : null;
  }
  return { moves, truncated: path !== null };
}

/**
 * Which tasks moved from a baseline by at least `minDays` working days, and how far.
 *
 * Both answers are the server's (ADR-1485 D10): `min_days` picks the rows and the deltas
 * are printed as sent, so the chart and the comparison page cannot disagree. The project
 * socket refreshes it after each recalculation. A failure is not retried on its own,
 * because every attempt costs a CPM pass.
 */
export function useBaselineMoves(
  projectId: string | null | undefined,
  baselineId: string | null | undefined,
  minDays: BaselineMoveThreshold,
  enabled: boolean,
): { moves: ReadonlyMap<string, BaselineMove> | null; truncated: boolean; isError: boolean } {
  const query = useQuery<MovesPayload, Error>({
    queryKey: ['baselines', projectId, baselineId, 'variance', 'moves', minDays],
    queryFn: () => fetchMoves(projectId ?? '', baselineId ?? '', minDays),
    enabled: enabled && !!projectId && !!baselineId,
    staleTime: 60_000,
    retry: false,
    // Another threshold keeps the last marks until its own arrive; another baseline does not.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === baselineId ? previous : undefined,
  });
  const { data, isError } = query;
  return useMemo(
    () => ({
      moves: data?.moves ?? null,
      truncated: data?.truncated ?? false,
      isError: isError && !data,
    }),
    [data, isError],
  );
}
