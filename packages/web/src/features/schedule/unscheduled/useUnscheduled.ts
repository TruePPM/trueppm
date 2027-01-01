import { useCallback, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { TaskBulkResponse } from '@/hooks/useTaskMutations';
import { refetchAfterRefusal } from '@/lib/optimisticWrites';
import type { CanonicalLinkType } from '../deps/linkTypes';

/** A task the engine can date, and the link that explains the date. */
export interface PlaceableTask {
  id: string;
  /** May be a task of another project, linked by an accepted dependency. */
  predecessor_id: string;
  dep_type: CanonicalLinkType;
  lag: number;
  predecessor_count: number;
  start: string | null;
  finish: string | null;
}

export interface UnscheduledProvenance {
  engine_version: string;
  plan_version: number;
  computed_at: string | null;
  /** A recalculation is outstanding, so the dates are about to be replaced. */
  stale: boolean;
  /** False while the last recalculation failed. */
  computable: boolean;
}

/** `GET /projects/{id}/unscheduled/`: the server's split. The client renders it as sent. */
export interface Unscheduled {
  counts: {
    placeable: number;
    unlinked: number;
    unlinked_with_resources: number;
    backlog: number;
    targeted: number;
  };
  placeable: PlaceableTask[];
  unlinked_ids: string[];
  successor_only_ids: string[];
  targeted: Record<string, string[]>;
  cycle: string[] | null;
  _provenance: UnscheduledProvenance;
}

export interface LinkDryRun {
  starts: { task_id: string; current_start: string | null; start: string; finish: string }[];
  finish_change: {
    current: string | null;
    whatif: string | null;
    delta_working_days: number | null;
  } | null;
  over_allocated: {
    resource: string;
    resource_name: string;
    week: string;
    load_pct: number | null;
  }[];
  over_allocated_count: number;
  reason: string | null;
}

export interface LinkAfter {
  predecessorId: string;
  successorIds: string[];
  type: CanonicalLinkType;
  lag: number;
}

const WAITING_POLL_MS = 5_000;
const SETTLE_MS = 400;

const unscheduledKey = (projectId: string | null) => ['unscheduled', projectId] as const;

/**
 * The server's split of a project's unscheduled work.
 *
 * Follows the task and link caches: whatever refreshed or edited those can have moved a
 * task between buckets, and every live event already lands in them. While a recalculation
 * is outstanding it also polls, so a missed event cannot leave "recomputing…" on screen.
 */
export function useUnscheduled(projectId: string | null) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!projectId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      const [root, project] = event.query.queryKey as unknown[];
      if ((root !== 'tasks' && root !== 'dependencies') || project !== projectId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(
        () => void queryClient.invalidateQueries({ queryKey: unscheduledKey(projectId) }),
        SETTLE_MS,
      );
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [queryClient, projectId]);

  return useQuery({
    queryKey: unscheduledKey(projectId),
    queryFn: async () =>
      (await apiClient.get<Unscheduled>(`/projects/${projectId}/unscheduled/`)).data,
    enabled: !!projectId,
    refetchInterval: (query) => (query.state.data?._provenance?.stale ? WAITING_POLL_MS : false),
  });
}

interface Accepted {
  accepted: { id: string; planned_start: string }[];
  rejected: { id: string; code: string; message: string }[];
}

/** The four bulk acts and the link preview. Each write is one request, so one change. */
export function useUnscheduledWrites(projectId: string | null) {
  const queryClient = useQueryClient();
  const refresh = useCallback(
    (error: Error | null) => {
      // A refusal must not refetch the task list under a drag still waiting for its dates.
      if (error) refetchAfterRefusal(queryClient, ['tasks', projectId]);
      else void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
      for (const root of ['dependencies', 'unscheduled', 'project-resource-pool']) {
        void queryClient.invalidateQueries({ queryKey: [root, projectId] });
      }
    },
    [queryClient, projectId],
  );

  const accept = useMutation({
    mutationFn: async (args: { taskIds: string[]; provenance: UnscheduledProvenance }) =>
      (
        await apiClient.post<Accepted>(`/projects/${projectId}/unscheduled/accept/`, {
          task_ids: args.taskIds,
          plan_version: args.provenance.plan_version,
          computed_at: args.provenance.computed_at,
        })
      ).data,
    onSettled: (_data, error) => refresh(error),
  });
  const bulk = useMutation({
    mutationFn: async (body: Record<string, unknown>) =>
      (await apiClient.post<TaskBulkResponse>(`/projects/${projectId}/tasks/bulk/`, body)).data,
    onSettled: (_data, error) => refresh(error),
  });
  return {
    accept: accept.mutateAsync,
    bulk: bulk.mutateAsync,
    isPending: accept.isPending || bulk.isPending,
  };
}

/** What linking the tasks after `predecessorId` would do. Null args ask nothing. */
export function useLinkDryRun(projectId: string | null, args: LinkAfter | null) {
  return useQuery({
    queryKey: ['link-dry-run', projectId, args],
    queryFn: async ({ signal }) =>
      (
        await apiClient.post<LinkDryRun>(
          `/projects/${projectId}/dependencies/dry-run/`,
          {
            predecessor_id: args?.predecessorId,
            successor_ids: args?.successorIds,
            type: args?.type,
            lag: args?.lag,
          },
          { signal },
        )
      ).data,
    enabled: !!projectId && args !== null,
    // An answer about a plan that has since moved is worse than asking again.
    gcTime: 0,
    retry: false,
  });
}
