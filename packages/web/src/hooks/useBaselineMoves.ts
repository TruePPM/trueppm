import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api';
import { toApiRelativePath } from '@/api/pagination';
import { refusedPollInterval, useWsConnectionStore } from '@/stores/wsConnectionStore';
import { useAfterRecalculation } from './useAfterRecalculation';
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
 * Pages read before stopping, at up to 1,000 rows each. The server compares the whole plan
 * again for every page. Rows come largest move first, later or earlier, so what is left out
 * is never larger than what is drawn.
 */
export const MAX_MOVE_PAGES = 5;

interface MovesPayload {
  moves: ReadonlyMap<string, BaselineMove>;
  truncated: boolean;
}

async function fetchMoves(
  projectId: string,
  baselineId: string,
  minDays: number,
  signal: AbortSignal,
): Promise<MovesPayload> {
  const moves = new Map<string, BaselineMove>();
  let path: string | null =
    `/projects/${projectId}/baselines/${baselineId}/variance/` +
    `?min_days=${minDays}&causes=false&order=move_size`;
  for (let page = 0; path && page < MAX_MOVE_PAGES; page += 1) {
    const res: { data: ApiBaselineVariance } = await apiClient.get<ApiBaselineVariance>(path, {
      signal,
    });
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
 * are printed as sent, so the chart and the comparison page cannot disagree. It asks for
 * no causes, which the chart does not show and which would cost a CPM pass per page.
 *
 * It re-reads once per burst of recalculations; a caller whose role gets no live socket
 * polls instead. A newer read aborts the one in flight, pages and all. A failed read is not
 * retried on its own: the next recalculation (or poll) reads again, and `refreshFailed` says that the
 * moves still returned are from before it.
 */
export function useBaselineMoves(
  projectId: string | null | undefined,
  baselineId: string | null | undefined,
  minDays: BaselineMoveThreshold,
  enabled: boolean,
): {
  moves: ReadonlyMap<string, BaselineMove> | null;
  truncated: boolean;
  /** Nothing could be read, so there are no moves to draw. */
  isError: boolean;
  /** The latest read failed; `moves` is the last answer that arrived. */
  refreshFailed: boolean;
} {
  const pollInterval = useWsConnectionStore((s) => refusedPollInterval(s.state));
  const queryClient = useQueryClient();
  const active = enabled && !!projectId && !!baselineId;
  const queryKey = ['baselines', projectId, baselineId, 'variance', 'moves', minDays];
  const query = useQuery<MovesPayload, Error>({
    queryKey,
    queryFn: ({ signal }) => fetchMoves(projectId ?? '', baselineId ?? '', minDays, signal),
    enabled: active,
    staleTime: 60_000,
    retry: false,
    refetchInterval: pollInterval,
    // Another threshold keeps the last marks until its own arrive; another baseline does not.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === baselineId ? previous : undefined,
  });
  const { data, isError, refetch } = query;
  // Cancelled first: a refetch joins a first load already in flight, whose pages may be
  // from before the recalculation.
  useAfterRecalculation(() => {
    if (active) void queryClient.cancelQueries({ queryKey }).then(() => refetch());
  });
  return useMemo(
    () => ({
      moves: data?.moves ?? null,
      truncated: data?.truncated ?? false,
      isError: isError && !data,
      refreshFailed: isError && !!data,
    }),
    [data, isError],
  );
}
