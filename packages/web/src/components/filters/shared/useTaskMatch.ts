import { useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { TaskMatchIds } from '@/api/types';
import type { SharedFilterKey } from './sharedFilters';

/**
 * - `idle`: nothing is filtering; no request is made.
 * - `first-load`: a filter came in with the page and has no answer yet. Draw skeletons.
 * - `filtering`: the filter changed. `ids` is still the previous result.
 * - `ready`: `ids` answers the current filter.
 * - `error`: the read failed or the browser is offline. `ids` is the last result shown.
 */
export type TaskMatchStatus = 'idle' | 'first-load' | 'filtering' | 'ready' | 'error';

export interface TaskMatch {
  status: TaskMatchStatus;
  /** Matching task ids, or null when every row should show. */
  ids: ReadonlySet<string> | null;
  retry: () => void;
}

/**
 * Which tasks match the shared filters, as the server judges it (ADR-1697).
 *
 * No view evaluates a filter itself: "today" and the blocked flag are server facts the
 * browser can get wrong. `params` comes from `appliedFilterParams`; empty means idle.
 */
export function useTaskMatch(
  projectId: string | null,
  params: Partial<Record<SharedFilterKey, string>>,
): TaskMatch {
  const queryClient = useQueryClient();
  const signature = new URLSearchParams(params).toString();
  const active = projectId !== null && signature !== '';

  const { data, isError, fetchStatus, refetch } = useQuery({
    queryKey: ['task-match', projectId, signature],
    queryFn: async () => {
      const res = await apiClient.get<TaskMatchIds>('/tasks/', {
        params: { project: projectId, ids_only: 1, ...params },
      });
      return res.data;
    },
    enabled: active,
  });

  // Every write path and every `task_*` broadcast either invalidates the project's task
  // rows or splices them, so the rows' cache entry is the one signal that covers all of
  // them, including any added later. A poll that returned identical rows is ignored.
  useEffect(() => {
    if (!active) return undefined;
    const cache = queryClient.getQueryCache();
    let rows: unknown = cache.find({ queryKey: ['tasks', projectId], exact: true })?.state.data;
    return cache.subscribe((event) => {
      if (event.type !== 'updated') return;
      const key = event.query.queryKey as readonly unknown[];
      if (key.length !== 2 || key[0] !== 'tasks' || key[1] !== projectId) return;
      const current: unknown = event.query.state.data;
      const changed = event.action.type === 'success' && current !== rows;
      rows = current;
      if (changed || event.action.type === 'invalidate') {
        void queryClient.invalidateQueries({ queryKey: ['task-match', projectId] });
      }
    });
  }, [active, projectId, queryClient]);

  const answer = useMemo(() => (data ? new Set(data.ids) : null), [data]);

  // What is on screen while the next answer is pending: null is "unfiltered".
  const shown = useRef<{ projectId: string | null; ids: ReadonlySet<string> | null } | null>(null);
  useEffect(() => {
    if (!active) shown.current = { projectId, ids: null };
    else if (answer) shown.current = { projectId, ids: answer };
  }, [active, answer, projectId]);

  const retry = () => void refetch();
  if (!active) return { status: 'idle', ids: null, retry };
  if (answer) return { status: 'ready', ids: answer, retry };
  const previous = shown.current?.projectId === projectId ? shown.current : null;
  if (isError || fetchStatus === 'paused') {
    return { status: 'error', ids: previous?.ids ?? null, retry };
  }
  if (!previous) return { status: 'first-load', ids: null, retry };
  return { status: 'filtering', ids: previous.ids, retry };
}
