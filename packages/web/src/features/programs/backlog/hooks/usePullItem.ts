/**
 * Optimistic "pull to project" mutation (ADR-0069 pull action, #737).
 *
 * On `pull()` the item flips to PULLED in the cache immediately; the API call
 * then confirms (filling in the real task id) or fails (rolling the cache back
 * to the pre-pull snapshot, surfacing a retryable error). There is no un-pull
 * endpoint, so a committed pull is not reversible from here — the toast is a
 * confirmation, not an undo.
 *
 * `pullFn` is injectable so the optimistic + rollback paths are unit-testable
 * without a server.
 */

import { beginOptimisticWrite, type OptimisticWrite } from '@/lib/optimisticWrites';
import { useCallback } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import type { BacklogItem, MemberProject } from '../types';
import { backlogKeys, patchBacklogCache, readBacklogCache } from './useBacklogItems';

export interface PullArgs {
  item: BacklogItem;
  project: MemberProject;
}

export interface PullResult {
  taskId: string;
}

export interface UsePullItemOptions {
  /** Tests inject a resolving/rejecting fn to exercise success + rollback. */
  pullFn?: (args: PullArgs, programId: string | undefined) => Promise<PullResult>;
}

const defaultPullFn = async (
  { item, project }: PullArgs,
  programId: string | undefined,
): Promise<PullResult> => {
  const res = await apiClient.post<{ task: { id: string } }>(
    `/programs/${programId}/backlog-items/${item.id}/pull/`,
    { project_id: project.id },
  );
  return { taskId: res.data.task.id };
};

interface PullContext {
  write: OptimisticWrite;
}

export interface UsePullItemResult {
  pull: (
    args: PullArgs,
    callbacks?: { onError?: (error: unknown) => void; onSuccess?: (result: PullResult) => void },
  ) => void;
  isPulling: boolean;
}

export function usePullItem(
  programId: string | undefined,
  options: UsePullItemOptions = {},
): UsePullItemResult {
  const queryClient = useQueryClient();
  const pullFn = options.pullFn ?? defaultPullFn;

  const mutation = useMutation<PullResult, unknown, PullArgs, PullContext>({
    mutationFn: (args) => pullFn(args, programId),
    onMutate: async ({ item, project }) => {
      await queryClient.cancelQueries({ queryKey: backlogKeys.items(programId) });
      const at = new Date().toISOString();
      const write = beginOptimisticWrite<BacklogItem>(
        queryClient,
        {
          queryKey: backlogKeys.items(programId),
          rowId: item.id,
          read: () => readBacklogCache(queryClient, programId)?.find((i) => i.id === item.id),
          write: (patch) =>
            patchBacklogCache(queryClient, programId, (items) =>
              items.map((i) => (i.id === item.id ? { ...i, ...patch } : i)),
            ),
        },
        {
          status: 'PULLED',
          updatedAt: at,
          pulledTo: { taskId: 'pending', at, projectId: project.id, projectName: project.name },
        },
      );
      return { write };
    },
    onError: (_error, _vars, context) => context?.write.rollback(),
    onSuccess: (result, { item }, context) => {
      context?.write.commit();
      // A pull creates a task in the target project.
      invalidateGettingStarted(queryClient);
      patchBacklogCache(queryClient, programId, (items) =>
        items.map((i) =>
          i.id === item.id && i.pulledTo
            ? { ...i, pulledTo: { ...i.pulledTo, taskId: result.taskId } }
            : i,
        ),
      );
    },
  });

  const pull: UsePullItemResult['pull'] = useCallback(
    (args, callbacks) => {
      mutation.mutate(args, {
        onError: (error) => callbacks?.onError?.(error),
        onSuccess: (result) => callbacks?.onSuccess?.(result),
      });
    },
    [mutation],
  );

  return { pull, isPulling: mutation.isPending };
}
